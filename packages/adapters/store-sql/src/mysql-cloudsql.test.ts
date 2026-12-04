import { describe, expect, it } from "vitest";
import {
  cloudSqlMysqlEnvBindings,
  cloudSqlMysqlIamPoolConfig,
  cloudSqlMysqlIamSchema,
  cloudSqlMysqlIamUserName,
  cloudSqlMysqlInfra,
  cloudSqlMysqlTransport,
  parseMysqlGrantRoles,
  parseMysqlGrantUsers,
} from "./mysql-cloudsql.js";

const ICN = "project:us-central1:instance";
const CA = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----";

describe("Cloud SQL for MySQL IAM user name", () => {
  it("is the service account email truncated at the @", () => {
    expect(
      cloudSqlMysqlIamUserName("app-store@project.iam.gserviceaccount.com"),
    ).toBe("app-store");
    // A user-managed account in another project truncates the same way.
    expect(
      cloudSqlMysqlIamUserName("errtraq-api@p2.iam.gserviceaccount.com"),
    ).toBe("errtraq-api");
  });
  it("rejects what is not a service account email or does not fit a MySQL user name", () => {
    for (const bad of [
      "person@example.com",
      "app@project.iam",
      "",
      "x@y.gserviceaccount.com.evil.test",
      // 33 characters before the @: MySQL user names stop at 32.
      `${"a".repeat(33)}@p.iam.gserviceaccount.com`,
    ])
      expect(() => cloudSqlMysqlIamUserName(bad)).toThrow();
  });
});

describe("Cloud SQL for MySQL transport", () => {
  it("is the mounted socket file itself, without TLS", () => {
    expect(
      cloudSqlMysqlTransport({
        instanceConnectionName: ICN,
        connection: { kind: "unix-socket" },
      }),
    ).toEqual({ socketPath: `/cloudsql/${ICN}` });
    expect(
      cloudSqlMysqlTransport({
        instanceConnectionName: ICN,
        connection: { kind: "unix-socket", socketDir: "/run/sql/" },
      }),
    ).toEqual({ socketPath: `/run/sql/${ICN}` });
    expect(() =>
      cloudSqlMysqlTransport({
        instanceConnectionName: ICN,
        connection: { kind: "unix-socket", socketDir: `/${"d".repeat(100)}` },
      }),
    ).toThrow("108 character limit");
  });
  it("verifies the chain and the host name over TCP, and refuses an unusable CA or host", () => {
    expect(
      cloudSqlMysqlTransport({
        instanceConnectionName: ICN,
        connection: {
          kind: "tcp",
          host: "abc.region.sql.goog",
          serverCa: CA,
        },
      }),
    ).toEqual({
      host: "abc.region.sql.goog",
      port: 3306,
      ssl: { ca: CA, rejectUnauthorized: true, verifyIdentity: true },
    });
    expect(() =>
      cloudSqlMysqlTransport({
        instanceConnectionName: ICN,
        connection: { kind: "tcp", host: "h.example", serverCa: "" },
      }),
    ).toThrow("Invalid Cloud SQL server CA");
    expect(() =>
      cloudSqlMysqlTransport({
        instanceConnectionName: ICN,
        connection: { kind: "tcp", host: "10.0.0.5", serverCa: CA },
      }),
    ).toThrow("Invalid Cloud SQL host name");
    expect(() =>
      cloudSqlMysqlTransport({
        instanceConnectionName: "bad",
        connection: { kind: "unix-socket" },
      }),
    ).toThrow("Invalid Cloud SQL instance connection name");
  });
});

describe("Cloud SQL for MySQL pool configuration", () => {
  it("logs in with the token as the clear-password answer and carries no password", async () => {
    const config = cloudSqlMysqlIamPoolConfig({
      instanceConnectionName: ICN,
      database: "db",
      user: "errtraq-api",
      accessToken: async () => "ya29.fresh",
      connection: { kind: "unix-socket" },
    });
    expect(config).toMatchObject({
      socketPath: `/cloudsql/${ICN}`,
      database: "db",
      user: "errtraq-api",
    });
    for (const key of [
      "password",
      "password1",
      "passwordSha1",
      "uri",
      "enableCleartextPlugin",
    ])
      expect(config).not.toHaveProperty(key);
    expect(Object.keys(config.authPlugins ?? {})).toEqual([
      "mysql_clear_password",
    ]);
    const plugin = config.authPlugins?.mysql_clear_password;
    expect(
      await plugin?.({ connection: {} as never, command: "" as never })(
        Buffer.alloc(0),
      ),
    ).toEqual(Buffer.from("ya29.fresh\0"));
  });
  it("fails when the token source fails or yields nothing", async () => {
    for (const accessToken of [
      async () => {
        throw new Error("metadata unreachable");
      },
      async () => "",
    ]) {
      const plugin = cloudSqlMysqlIamPoolConfig({
        instanceConnectionName: ICN,
        database: "db",
        user: "u",
        accessToken,
        connection: { kind: "unix-socket" },
      }).authPlugins?.mysql_clear_password;
      await expect(
        Promise.resolve(
          plugin?.({ connection: {} as never, command: "" as never })(
            Buffer.alloc(0),
          ),
        ),
      ).rejects.toThrow("Unable to obtain a Cloud SQL login token");
    }
  });
});

describe("Cloud SQL for MySQL selection", () => {
  const base = {
    mode: "cloudsql-iam" as const,
    instanceConnectionName: ICN,
    region: "us-central1",
    database: "errtraq",
  };
  it("defaults to the Cloud Run socket and takes no shared user", () => {
    const config = cloudSqlMysqlIamSchema.parse(base);
    expect(config.connection).toEqual({
      kind: "unix-socket",
      socketDir: "/cloudsql",
    });
    expect(
      cloudSqlMysqlIamSchema.safeParse({
        ...base,
        serviceAccountEmail: "a@p.iam.gserviceaccount.com",
      }).success,
    ).toBe(false);
  });
  it("refuses a TCP host that is an IP address, and an over-long database name", () => {
    expect(
      cloudSqlMysqlIamSchema.safeParse({
        ...base,
        connection: { kind: "tcp", host: "10.1.2.3", serverCa: CA },
      }).success,
    ).toBe(false);
    expect(
      cloudSqlMysqlIamSchema.safeParse({
        ...base,
        connection: { kind: "tcp", host: "x.sql.goog", serverCa: CA },
      }).success,
    ).toBe(true);
    expect(
      cloudSqlMysqlIamSchema.safeParse({ ...base, database: "d".repeat(65) })
        .success,
    ).toBe(false);
  });
  it("delivers the instance, database and either the socket directory or the TCP settings", () => {
    const env = (config: Parameters<typeof cloudSqlMysqlEnvBindings>[0]) =>
      Object.fromEntries(
        cloudSqlMysqlEnvBindings(config).map((b) => [b.name, b.value]),
      );
    expect(env(cloudSqlMysqlIamSchema.parse(base))).toEqual({
      ERRTRAQ_MYSQL_INSTANCE: ICN,
      ERRTRAQ_MYSQL_DATABASE: "errtraq",
      ERRTRAQ_MYSQL_SOCKET_DIR: "/cloudsql",
    });
    expect(
      env(
        cloudSqlMysqlIamSchema.parse({
          ...base,
          connection: { kind: "tcp", host: "x.sql.goog", serverCa: CA },
        }),
      ),
    ).toEqual({
      ERRTRAQ_MYSQL_INSTANCE: ICN,
      ERRTRAQ_MYSQL_DATABASE: "errtraq",
      ERRTRAQ_MYSQL_HOST: "x.sql.goog",
      ERRTRAQ_MYSQL_PORT: "3306",
      ERRTRAQ_MYSQL_SERVER_CA: CA,
    });
  });
  it("uses the shared IAM module with engine mysql and the same grant for every capability", () => {
    const config = cloudSqlMysqlIamSchema.parse(base);
    const infra = cloudSqlMysqlInfra(config, []);
    expect(infra.module).toMatchObject({
      provider: "google",
      component: "cloudsql-iam-access",
    });
    expect(
      infra.inputs(config as never, { functions: [], triggers: [] }),
    ).toEqual({
      instance_connection_name: ICN,
      region: "us-central1",
      transport: "unix-socket",
      engine: "mysql",
    });
    expect(infra.capabilities["project-read"]).toEqual(infra.capabilities.read);
    expect(infra.capabilities).not.toHaveProperty("admin");
  });
});

describe("grant lists from the platform", () => {
  it("accepts MySQL user names and refuses Postgres-shaped ones", () => {
    expect(
      parseMysqlGrantUsers("errtraq-api,errtraq-ingest,errtraq-api"),
    ).toEqual(["errtraq-api", "errtraq-ingest"]);
    expect(parseMysqlGrantUsers(undefined)).toEqual([]);
    expect(() => parseMysqlGrantUsers("errtraq-api@project.iam")).toThrow(
      "Invalid Cloud SQL IAM user list",
    );
    expect(() => parseMysqlGrantUsers("a'b")).toThrow();
    const roles = parseMysqlGrantRoles(
      "errtraq-api=api+cron,errtraq-boot=bootstrap",
    );
    expect(roles.get("errtraq-api")).toEqual(["api", "cron"]);
    expect(roles.get("errtraq-boot")).toEqual([]);
    expect(() => parseMysqlGrantRoles("a'b=api")).toThrow();
  });
});
