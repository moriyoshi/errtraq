import { describe, expect, it } from "vitest";
import {
  createIamUserStep,
  ensureMysqlIamUsers,
  ensureMysqlMemberGrants,
  MysqlProvisionError,
  type MysqlQueryable,
  parseMysqlAdminSecret,
  provisionMysqlIamUser,
  runGrantSteps,
  SCHEMA_TABLES,
} from "./mysql-admin.js";

function recorder(
  options: {
    plugins?: Record<string, string>;
    tables?: string[];
    fail?: (sql: string) => unknown;
  } = {},
) {
  const log: string[] = [];
  const client: MysqlQueryable = {
    query: async (sql, values) => {
      log.push(sql);
      const failure = options.fail?.(sql);
      if (failure) throw failure;
      if (sql.startsWith("select plugin")) {
        const plugin = options.plugins?.[String(values?.[0])];
        return { rows: plugin ? [{ plugin }] : [] };
      }
      if (sql === SCHEMA_TABLES)
        return { rows: (options.tables ?? []).map((name) => ({ name })) };
      return { rows: [] };
    },
  };
  return { client, log };
}

describe("MySQL administrator secret", () => {
  it("parses username and password and refuses anything else", () => {
    expect(
      parseMysqlAdminSecret(JSON.stringify({ username: "a", password: "b" })),
    ).toEqual({ username: "a", password: "b" });
    for (const bad of ["x", "[]", "{}", '{"username":"a"}', '{"password":1}'])
      expect(() => parseMysqlAdminSecret(bad)).toThrow(
        "Invalid MySQL administrator secret",
      );
  });
});

describe("RDS IAM users", () => {
  it("creates a missing user with the AWS plugin over TLS and gives the owner the database", async () => {
    const { client, log } = recorder();
    await ensureMysqlIamUsers(client, "owner", ["ingest", "api"], "errtraq");
    expect(log.filter((sql) => sql.startsWith("create"))).toEqual([
      "create user if not exists 'owner'@'%' identified with AWSAuthenticationPlugin as 'RDS' require ssl",
      "create user if not exists 'ingest'@'%' identified with AWSAuthenticationPlugin as 'RDS' require ssl",
      "create user if not exists 'api'@'%' identified with AWSAuthenticationPlugin as 'RDS' require ssl",
    ]);
    expect(log.at(-1)).toBe(
      "grant all privileges on `errtraq`.* to 'owner'@'%' with grant option",
    );
    // No role user gets anything yet: the matrix comes after the migrations.
    expect(log.filter((sql) => sql.startsWith("grant"))).toHaveLength(1);
  });

  it("leaves an existing AWS-plugin user alone and refuses one that logs in some other way", async () => {
    const ok = recorder({ plugins: { owner: "AWSAuthenticationPlugin" } });
    await ensureMysqlIamUsers(ok.client, "owner", [], "d");
    expect(ok.log.some((sql) => sql.startsWith("create"))).toBe(false);
    const bad = recorder({
      plugins: {
        owner: "AWSAuthenticationPlugin",
        ingest: "caching_sha2_password",
      },
    });
    await expect(
      ensureMysqlIamUsers(bad.client, "owner", ["ingest"], "d"),
    ).rejects.toMatchObject({ code: "WRONG_PLUGIN" });
    expect(bad.log.some((sql) => sql.startsWith("grant"))).toBe(false);
  });

  it("refuses an unsafe user name", async () => {
    await expect(
      ensureMysqlIamUsers(recorder().client, "a'b", [], "d"),
    ).rejects.toMatchObject({ code: "INVALID_USER" });
  });
});

describe("Cloud SQL IAM users", () => {
  it("requires every user to exist (Terraform creates them), creates nothing, and grants the owner", async () => {
    const { client, log } = recorder({
      plugins: { owner: "mysql_iam", other: "mysql_iam" },
    });
    await ensureMysqlIamUsers(client, "owner", ["other"], "d", "cloudsql");
    expect(log.some((sql) => sql.startsWith("create"))).toBe(false);
    await expect(
      ensureMysqlIamUsers(
        recorder({ plugins: { owner: "x" } }).client,
        "owner",
        ["missing"],
        "d",
        "cloudsql",
      ),
    ).rejects.toMatchObject({ code: "USER_MISSING" });
  });
});

describe("grants after the migrations", () => {
  it("brings each member to its matrix and ignores a grant that is not there to revoke", async () => {
    const { client, log } = recorder({
      tables: ["keys", "events"],
      fail: (sql) =>
        sql.startsWith("revoke all privileges on `d`.`keys`")
          ? Object.assign(new Error("no grant"), { errno: 1147 })
          : undefined,
    });
    await ensureMysqlMemberGrants(
      client,
      [
        { user: "ing", roles: ["ingest"] },
        { user: "boot", roles: ["bootstrap"] },
      ],
      "d",
      { archive: false },
    );
    expect(log).toContain("grant select on `d`.`keys` to 'ing'@'%'");
    // A user that hosts no role with a matrix keeps its login and nothing else.
    expect(log.filter((sql) => sql.includes("'boot'@'%'"))).toEqual([
      "revoke all privileges on `d`.`events` from 'boot'@'%'",
      "revoke all privileges on `d`.`keys` from 'boot'@'%'",
      "revoke all privileges on `d`.* from 'boot'@'%'",
    ]);
  });

  it("does not hide other errors", async () => {
    await expect(
      runGrantSteps(
        recorder({
          fail: () => Object.assign(new Error("denied"), { errno: 1044 }),
        }).client,
        [{ sql: "x", tolerate: [1147] }],
      ),
    ).rejects.toThrow("denied");
    await expect(
      runGrantSteps(recorder({ fail: () => new Error("no errno") }).client, [
        { sql: "x", tolerate: [1147] },
      ]),
    ).rejects.toThrow("no errno");
  });

  it("does nothing without members", async () => {
    const { client, log } = recorder();
    await ensureMysqlMemberGrants(client, [], "d", { archive: false });
    expect(log).toEqual([]);
  });
});

describe("provisioning connection", () => {
  const admin = { username: "root", password: "pw" };
  it("refuses a TCP connection without verified TLS", async () => {
    await expect(
      provisionMysqlIamUser({
        host: "db.example",
        port: 3306,
        database: "d",
        user: "o",
        admin,
      }),
    ).rejects.toMatchObject({ code: "NO_TRANSPORT_SECURITY" });
  });

  it("connects as the administrator, never sends the IAM user's name as the login, and closes", async () => {
    const seen: unknown[] = [];
    let ended = false;
    const { client, log } = recorder({
      plugins: { o: "AWSAuthenticationPlugin" },
    });
    await provisionMysqlIamUser({
      host: "db.example",
      port: 3306,
      database: "d",
      user: "o",
      ssl: { ca: "CA", rejectUnauthorized: true, verifyIdentity: true },
      admin,
      connect: async (config) => {
        seen.push(config);
        return Object.assign(client, {
          end: async () => {
            ended = true;
          },
        });
      },
    });
    expect(seen[0]).toMatchObject({
      host: "db.example",
      user: "root",
      password: "pw",
      multipleStatements: false,
      ssl: { rejectUnauthorized: true, verifyIdentity: true },
    });
    expect(log.at(-1)).toContain("grant all privileges on `d`.*");
    expect(ended).toBe(true);
  });

  it("uses a socket without TLS, and reports only a fixed message and a safe code on failure", async () => {
    let ended = false;
    const error = await provisionMysqlIamUser({
      socketPath: "/cloudsql/p:r:i",
      database: "d",
      user: "o",
      flavor: "cloudsql",
      admin,
      connect: async (config) => {
        expect(config).toMatchObject({ socketPath: "/cloudsql/p:r:i" });
        expect(config).not.toHaveProperty("ssl");
        return {
          query: async () => {
            throw Object.assign(
              new Error("Access denied for user 'root'@'10.0.0.1' (pw)"),
              { code: "ER_ACCESS_DENIED_ERROR" },
            );
          },
          end: async () => {
            ended = true;
          },
        };
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MysqlProvisionError);
    expect((error as MysqlProvisionError).message).toBe(
      "Unable to provision the MySQL IAM user",
    );
    expect((error as MysqlProvisionError).code).toBe("ER_ACCESS_DENIED_ERROR");
    expect(String(error)).not.toContain("10.0.0.1");
    expect(ended).toBe(true);
  });

  it("exposes the statement that creates an IAM user", () => {
    expect(createIamUserStep("a").sql).toContain("AWSAuthenticationPlugin");
  });
});
