import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "./postgres.js";
import { rdsIamPoolConfig } from "./postgres-dialect.js";

describe("RDS IAM connections", () => {
  it("verifies TLS and signs each new connection with current credentials and time", async () => {
    const environment: Record<string, string> = {
      AWS_ACCESS_KEY_ID: "FIRSTKEY",
      AWS_SECRET_ACCESS_KEY: "firstsecret",
      AWS_SESSION_TOKEN: "firsttoken",
    };
    let now = new Date("2024-01-02T03:04:05Z");
    const config = rdsIamPoolConfig({
      host: "db.example.rds.amazonaws.com",
      port: 5432,
      database: "db",
      user: "alice",
      region: "us-east-1",
      ca: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----",
      environment,
      now: () => now,
    });
    expect(config.ssl).toMatchObject({
      rejectUnauthorized: true,
      servername: "db.example.rds.amazonaws.com",
      ca: expect.stringContaining("BEGIN CERTIFICATE"),
    });
    if (typeof config.password !== "function")
      throw new Error("Expected password callback");
    const first = new URL(`https://${await config.password()}`);
    expect(first.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(first.searchParams.get("X-Amz-Date")).toBe("20240102T030405Z");
    expect(first.searchParams.get("X-Amz-Security-Token")).toBe("firsttoken");
    now = new Date("2024-01-02T03:20:06Z");
    Object.assign(environment, {
      AWS_ACCESS_KEY_ID: "SECONDKEY",
      AWS_SECRET_ACCESS_KEY: "secondsecret",
      AWS_SESSION_TOKEN: "secondtoken",
    });
    const next = new URL(`https://${await config.password()}`);
    expect(next.searchParams.get("X-Amz-Date")).toBe("20240102T032006Z");
    expect(next.searchParams.get("X-Amz-Credential")).toContain("SECONDKEY/");
    expect(next.searchParams.get("X-Amz-Security-Token")).toBe("secondtoken");
    expect(next.searchParams.get("X-Amz-Signature")).not.toBe(
      first.searchParams.get("X-Amz-Signature"),
    );
  });
  it("fails clearly when the configured RDS CA file cannot be read", async () => {
    await expect(
      create({
        config: { mode: "iam" },
        bindings: {
          ERRTRAQ_POSTGRES_HOST: "db.example",
          ERRTRAQ_POSTGRES_PORT: "5432",
          ERRTRAQ_POSTGRES_DATABASE: "db",
          ERRTRAQ_POSTGRES_USER: "app",
          ERRTRAQ_POSTGRES_REGION: "us-east-1",
          ERRTRAQ_POSTGRES_CA_PATH: ".agents-workspace/tmp/missing-rds-ca.pem",
        },
        dependencies: {},
      }),
    ).rejects.toThrow("Cannot read RDS CA bundle");
  });
  it("rejects a missing CA instead of disabling verification", () => {
    expect(() =>
      rdsIamPoolConfig({
        host: "db.example",
        port: 5432,
        database: "db",
        user: "u",
        region: "us-east-1",
        ca: "",
        environment: {},
      }),
    ).toThrow("Invalid RDS CA bundle");
  });
});

it("keeps the original empty-config password construction working", async () => {
  const store = await create({
    config: {},
    bindings: { ERRTRAQ_POSTGRES_SECRET: "db-secret" },
    dependencies: {},
    secretSource: {
      read: async () => "postgresql://user:password@localhost/db",
    },
  });
  await store.close();
});

describe("RDS IAM per-role users at runtime", () => {
  const common = {
    ERRTRAQ_POSTGRES_HOST: "db.example",
    ERRTRAQ_POSTGRES_PORT: "5432",
    ERRTRAQ_POSTGRES_DATABASE: "db",
    ERRTRAQ_POSTGRES_REGION: "us-east-1",
    ERRTRAQ_POSTGRES_CA_PATH: "package.json",
  };
  const seen: { provisioned: unknown[]; users: string[] } = {
    provisioned: [],
    users: [],
  };
  async function mocked() {
    seen.provisioned = [];
    seen.users = [];
    vi.doMock("./postgres-admin.js", async (original) => ({
      ...(await original<typeof import("./postgres-admin.js")>()),
      provisionIamUser: async (options: unknown) => {
        seen.provisioned.push(options);
      },
    }));
    vi.doMock("./postgres-dialect.js", async (original) => {
      const real = await original<typeof import("./postgres-dialect.js")>();
      return {
        ...real,
        rdsIamPoolConfig: (options: { user: string }) => {
          seen.users.push(options.user);
          return real.rdsIamPoolConfig({
            ...options,
            ca: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----",
          } as never);
        },
      };
    });
    vi.resetModules();
    return (await import("./postgres.js")).create;
  }
  afterEach(() => {
    vi.doUnmock("./postgres-admin.js");
    vi.doUnmock("./postgres-dialect.js");
    vi.resetModules();
  });
  it("connects a single-role function as its own database user", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "iam" },
      bindings: { ...common, ERRTRAQ_POSTGRES_USER_INGEST: "errtraq_ingest" },
      dependencies: {},
    });
    await store.close();
    expect(seen.users).toEqual(["errtraq_ingest"]);
    expect(seen.provisioned).toEqual([]);
  });
  it("gives the bootstrap function the owner, and has it create the role users", async () => {
    const create = await mocked();
    const store = await create({
      config: { mode: "iam" },
      bindings: {
        ...common,
        ERRTRAQ_POSTGRES_USER: "app_owner",
        ERRTRAQ_POSTGRES_USER_INGEST: "errtraq_ingest",
        ERRTRAQ_POSTGRES_USER_API: "errtraq_api",
        ERRTRAQ_POSTGRES_ADMIN_SECRET: "admin",
      },
      dependencies: {},
      secretSource: {
        read: async () => JSON.stringify({ username: "a", password: "b" }),
      },
      archive: true,
    });
    // The migration needs a server; only the administrator's step is observed here.
    await store.migrate().catch(() => undefined);
    await store.close();
    expect(seen.users).toEqual(["app_owner"]);
    expect(seen.provisioned[0]).toMatchObject({
      user: "app_owner",
      members: ["errtraq_ingest", "errtraq_api"],
    });
  });
  it("needs a user: neither the owner nor exactly one role user is a refusal, and a role user may not be the owner", async () => {
    const create = await mocked();
    await expect(
      create({ config: { mode: "iam" }, bindings: common, dependencies: {} }),
    ).rejects.toThrow("ERRTRAQ_POSTGRES_USER");
    await expect(
      create({
        config: { mode: "iam" },
        bindings: {
          ...common,
          ERRTRAQ_POSTGRES_USER_INGEST: "a",
          ERRTRAQ_POSTGRES_USER_API: "b",
        },
        dependencies: {},
      }),
    ).rejects.toThrow("ERRTRAQ_POSTGRES_USER");
    await expect(
      create({
        config: { mode: "iam" },
        bindings: {
          ...common,
          ERRTRAQ_POSTGRES_USER: "same",
          ERRTRAQ_POSTGRES_USER_INGEST: "same",
        },
        dependencies: {},
      }),
    ).rejects.toThrow("schema owner");
  });
});
