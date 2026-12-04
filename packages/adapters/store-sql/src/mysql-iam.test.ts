import type mysql from "mysql2";
import { afterEach, describe, expect, it, vi } from "vitest";

const CA_FILE = "package.json";
type Create = typeof import("./mysql.js").create;

const seen: {
  pools: mysql.PoolOptions[];
  provisioned: Record<string, unknown>[];
} = { pools: [], provisioned: [] };

/** `create` with the driver and the administrator's connection replaced by recorders. */
async function mocked(): Promise<Create> {
  seen.pools = [];
  seen.provisioned = [];
  vi.doMock("./mysql-admin.js", async (original) => ({
    ...(await original<typeof import("./mysql-admin.js")>()),
    provisionMysqlIamUser: async (options: Record<string, unknown>) => {
      seen.provisioned.push(options);
    },
  }));
  vi.doMock("./mysql-dialect.js", async (original) => {
    const real = await original<typeof import("./mysql-dialect.js")>();
    return {
      ...real,
      mysqlDialect: (connection: mysql.PoolOptions, ...rest: unknown[]) => {
        seen.pools.push(connection);
        return (real.mysqlDialect as (...args: unknown[]) => unknown)(
          connection,
          ...rest,
        );
      },
    };
  });
  vi.doMock("node:fs/promises", async (original) => {
    const real = await original<typeof import("node:fs/promises")>();
    return {
      ...real,
      readFile: async (path: string, ...rest: unknown[]) =>
        path === CA_FILE
          ? "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----"
          : (real.readFile as (...args: unknown[]) => unknown)(path, ...rest),
    };
  });
  vi.resetModules();
  return (await import("./mysql.js")).create as Create;
}
afterEach(() => {
  vi.doUnmock("./mysql-admin.js");
  vi.doUnmock("./mysql-dialect.js");
  vi.doUnmock("node:fs/promises");
  vi.resetModules();
});

describe("RDS IAM at runtime", () => {
  const common = {
    ERRTRAQ_MYSQL_HOST: "db.example.rds.amazonaws.com",
    ERRTRAQ_MYSQL_PORT: "3306",
    ERRTRAQ_MYSQL_DATABASE: "db",
    ERRTRAQ_MYSQL_REGION: "us-east-1",
    ERRTRAQ_MYSQL_CA_PATH: CA_FILE,
  };
  const environment = {
    AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "secret",
  };
  it("connects over verified TLS with the token plugin and no password", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "iam" },
      bindings: { ...common, ERRTRAQ_MYSQL_USER: "app_owner" },
      dependencies: {},
      environment,
    });
    await store.close();
    const pool = seen.pools[0];
    expect(pool).toMatchObject({
      host: "db.example.rds.amazonaws.com",
      port: 3306,
      database: "db",
      user: "app_owner",
      ssl: { rejectUnauthorized: true, verifyIdentity: true },
    });
    expect(pool).not.toHaveProperty("password");
    expect(Object.keys(pool?.authPlugins ?? {})).toEqual([
      "mysql_clear_password",
    ]);
    expect(seen.provisioned).toEqual([]);
  });
  it("signs with the credentials the environment holds when the connection is made", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "iam" },
      bindings: { ...common, ERRTRAQ_MYSQL_USER: "app_owner" },
      dependencies: {},
      environment,
    });
    await store.close();
    const answer = await seen.pools[0]?.authPlugins?.mysql_clear_password?.({
      connection: {} as never,
      command: "" as never,
    })(Buffer.alloc(0));
    expect(String(answer)).toContain("X-Amz-Credential=AKIDEXAMPLE");
    expect(String(answer)).toContain("DBUser=app_owner");
  });
  it("connects a single-role function as its own database user", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "iam" },
      bindings: { ...common, ERRTRAQ_MYSQL_USER_INGEST: "errtraq_ingest" },
      dependencies: {},
      environment,
    });
    await store.close();
    expect(seen.pools[0]).toMatchObject({ user: "errtraq_ingest" });
    expect(seen.provisioned).toEqual([]);
  });
  it("gives the bootstrap function the owner and has it provision the role users", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "iam" },
      bindings: {
        ...common,
        ERRTRAQ_MYSQL_USER: "app_owner",
        ERRTRAQ_MYSQL_USER_INGEST: "errtraq_ingest",
        ERRTRAQ_MYSQL_USER_API: "errtraq_api",
        ERRTRAQ_MYSQL_ADMIN_SECRET: "admin",
      },
      dependencies: {},
      environment,
      secretSource: {
        read: async () => JSON.stringify({ username: "a", password: "b" }),
      },
      archive: true,
    });
    // The migration needs a server; only the administrator's step is observed here.
    await store.migrate().catch(() => undefined);
    await store.close();
    expect(seen.pools[0]).toMatchObject({ user: "app_owner" });
    expect(seen.provisioned[0]).toMatchObject({
      user: "app_owner",
      members: ["errtraq_ingest", "errtraq_api"],
      flavor: "rds",
      database: "db",
      ssl: { rejectUnauthorized: true, verifyIdentity: true },
      admin: { username: "a", password: "b" },
    });
  });
  it("needs a user, refuses a role user that is the owner, and a missing CA, port or administrator source", async () => {
    const create = await mocked();
    const run = (bindings: Record<string, string>, extra = {}) =>
      create({
        config: { mode: "iam" },
        bindings,
        dependencies: {},
        environment,
        ...extra,
      });
    await expect(run(common)).rejects.toThrow("ERRTRAQ_MYSQL_USER");
    await expect(
      run({
        ...common,
        ERRTRAQ_MYSQL_USER_INGEST: "a",
        ERRTRAQ_MYSQL_USER_API: "b",
      }),
    ).rejects.toThrow("ERRTRAQ_MYSQL_USER");
    await expect(
      run({
        ...common,
        ERRTRAQ_MYSQL_USER: "same",
        ERRTRAQ_MYSQL_USER_INGEST: "same",
      }),
    ).rejects.toThrow("schema owner");
    await expect(
      run({
        ...common,
        ERRTRAQ_MYSQL_USER: "o",
        ERRTRAQ_MYSQL_CA_PATH: ".agents-workspace/tmp/missing-rds-ca.pem",
      }),
    ).rejects.toThrow("Cannot read RDS CA bundle");
    await expect(
      run({ ...common, ERRTRAQ_MYSQL_USER: "o", ERRTRAQ_MYSQL_PORT: "0" }),
    ).rejects.toThrow("Invalid MySQL port");
    await expect(
      run({ ...common, ERRTRAQ_MYSQL_USER: "o", ERRTRAQ_MYSQL_REGION: "" }),
    ).rejects.toThrow("ERRTRAQ_MYSQL_REGION");
    await expect(
      run({
        ...common,
        ERRTRAQ_MYSQL_USER: "o",
        ERRTRAQ_MYSQL_ADMIN_SECRET: "admin",
      }),
    ).rejects.toThrow("secret source");
  });
  it("does not fall back to a stored password when the IAM bindings are missing", async () => {
    const create = await mocked();
    // The secret binding of the password mode is ignored in IAM mode, and absent in any case.
    await expect(
      create({
        config: { mode: "iam" },
        bindings: { ERRTRAQ_MYSQL_SECRET: "db-secret" },
        dependencies: {},
        secretSource: { read: async () => "mysql://u:p@h/db" },
      }),
    ).rejects.toThrow("Missing MySQL binding");
    expect(seen.pools).toEqual([]);
  });
});

describe("Cloud SQL IAM at runtime", () => {
  const ICN = "project:europe-west1:db";
  const common = {
    ERRTRAQ_MYSQL_INSTANCE: ICN,
    ERRTRAQ_MYSQL_DATABASE: "db",
    ERRTRAQ_MYSQL_SOCKET_DIR: "/cloudsql",
  };
  it("logs in over the socket as the user derived from the function's own identity, with the token as the answer", async () => {
    const create = await mocked();
    const tokens: string[] = [];
    const store = await create({
      config: { mode: "cloudsql-iam" },
      bindings: {
        ...common,
        accessToken: async () => {
          tokens.push("t");
          return "ya29.x";
        },
        serviceAccountEmail: async () =>
          "errtraq-api@project.iam.gserviceaccount.com",
      },
      dependencies: {},
    });
    await store.close();
    const pool = seen.pools[0];
    expect(pool).toMatchObject({
      socketPath: `/cloudsql/${ICN}`,
      user: "errtraq-api",
      database: "db",
    });
    expect(pool).not.toHaveProperty("password");
    expect(pool).not.toHaveProperty("ssl");
    const answer = await pool?.authPlugins?.mysql_clear_password?.({
      connection: {} as never,
      command: "" as never,
    })(Buffer.alloc(0));
    expect(answer).toEqual(Buffer.from("ya29.x\0"));
    expect(tokens).toEqual(["t"]);
  });
  it("prefers a delivered user name, and refuses to run without a token source or an identity", async () => {
    const create = await mocked();
    const token = async () => "t";
    const store = await create({
      config: { mode: "cloudsql-iam" },
      bindings: { ...common, ERRTRAQ_MYSQL_USER: "named", accessToken: token },
      dependencies: {},
    });
    await store.close();
    expect(seen.pools[0]).toMatchObject({ user: "named" });
    await expect(
      create({
        config: { mode: "cloudsql-iam" },
        bindings: { ...common, ERRTRAQ_MYSQL_USER: "named" },
        dependencies: {},
        secretSource: { read: async () => "mysql://u:p@h/db" },
      }),
    ).rejects.toThrow("access token source");
    await expect(
      create({
        config: { mode: "cloudsql-iam" },
        bindings: { ...common, accessToken: token },
        dependencies: {},
      }),
    ).rejects.toThrow("ERRTRAQ_MYSQL_USER");
    await expect(
      create({
        config: { mode: "cloudsql-iam" },
        bindings: {
          ...common,
          accessToken: token,
          serviceAccountEmail: async () => "person@example.com",
        },
        dependencies: {},
      }),
    ).rejects.toThrow("Cannot derive the Cloud SQL IAM user");
    expect(seen.pools).toHaveLength(1);
  });
  it("is read from the bootstrap role's bindings and provisions every other user", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "cloudsql-iam" },
      bindings: {
        ...common,
        ERRTRAQ_MYSQL_USER: "errtraq-boot",
        ERRTRAQ_MYSQL_GRANT_USERS: "errtraq-boot,errtraq-api,errtraq-cron",
        ERRTRAQ_MYSQL_GRANT_ROLES:
          "errtraq-boot=bootstrap,errtraq-api=api,errtraq-cron=cron",
        ERRTRAQ_MYSQL_ADMIN_SECRET: "x",
        accessToken: async () => "tok",
      },
      dependencies: {},
      secretSource: {
        read: async () => JSON.stringify({ username: "root", password: "b" }),
      },
    });
    await store.migrate().catch(() => undefined);
    await store.close();
    expect(seen.provisioned[0]).toMatchObject({
      user: "errtraq-boot",
      members: ["errtraq-api", "errtraq-cron"],
      flavor: "cloudsql",
      socketPath: `/cloudsql/${ICN}`,
      database: "db",
      admin: { username: "root", password: "b" },
    });
    expect(seen.provisioned[0]).not.toHaveProperty("ssl");
  });
  it("verifies TLS to a DNS-named instance and never connects over TCP without a CA", async () => {
    const create = await mocked();
    const CA =
      "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----";
    const store = await create({
      config: { mode: "cloudsql-iam" },
      bindings: {
        ERRTRAQ_MYSQL_INSTANCE: ICN,
        ERRTRAQ_MYSQL_DATABASE: "db",
        ERRTRAQ_MYSQL_USER: "u",
        ERRTRAQ_MYSQL_HOST: "abc.europe-west1.sql.goog",
        ERRTRAQ_MYSQL_SERVER_CA: CA,
        accessToken: async () => "t",
      },
      dependencies: {},
    });
    await store.close();
    expect(seen.pools[0]).toMatchObject({
      host: "abc.europe-west1.sql.goog",
      port: 3306,
      ssl: { ca: CA, rejectUnauthorized: true, verifyIdentity: true },
    });
    await expect(
      create({
        config: { mode: "cloudsql-iam" },
        bindings: {
          ERRTRAQ_MYSQL_INSTANCE: ICN,
          ERRTRAQ_MYSQL_DATABASE: "db",
          ERRTRAQ_MYSQL_USER: "u",
          ERRTRAQ_MYSQL_HOST: "abc.sql.goog",
          accessToken: async () => "t",
        },
        dependencies: {},
      }),
    ).rejects.toThrow("ERRTRAQ_MYSQL_SERVER_CA");
  });
});

describe("authentication modes", () => {
  it("keeps the secret mode and rejects an unknown one", async () => {
    const create = await mocked();
    const store = await create({
      config: {},
      bindings: { ERRTRAQ_MYSQL_SECRET: "db-secret" },
      dependencies: {},
      secretSource: { read: async () => "mysql://user:password@localhost/db" },
    });
    await store.close();
    expect(seen.pools[0]).toBe("mysql://user:password@localhost/db");
    await expect(
      create({ config: { mode: "password" }, bindings: {}, dependencies: {} }),
    ).rejects.toThrow("Invalid MySQL authentication mode");
  });
});
