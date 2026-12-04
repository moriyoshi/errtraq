import { describe, expect, it } from "vitest";
import { MysqlTokenError } from "./mysql-auth.js";
import { mysqlPoolConfig } from "./mysql-dialect.js";
import { rdsIamPoolConfig } from "./mysql-rds.js";

const CA = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----";
const HOST = "db.example.rds.amazonaws.com";
const respond = async (config: ReturnType<typeof rdsIamPoolConfig>) => {
  const plugin = config.authPlugins?.mysql_clear_password;
  if (!plugin) throw new Error("Expected the clear-password plugin");
  const data = await plugin({ connection: {} as never, command: "" as never })(
    Buffer.alloc(0),
  );
  if (!Buffer.isBuffer(data)) throw new Error("Expected a buffer");
  return data;
};

describe("RDS IAM connections for MySQL", () => {
  it("verifies TLS, never carries a password, and signs the token as the clear-password answer", async () => {
    const environment: Record<string, string> = {
      AWS_ACCESS_KEY_ID: "FIRSTKEY",
      AWS_SECRET_ACCESS_KEY: "firstsecret",
      AWS_SESSION_TOKEN: "firsttoken",
    };
    let now = new Date("2024-01-02T03:04:05Z");
    const config = rdsIamPoolConfig({
      host: HOST,
      port: 3306,
      database: "db",
      user: "alice",
      region: "us-east-1",
      ca: CA,
      environment,
      now: () => now,
    });
    expect(config).toMatchObject({
      host: HOST,
      port: 3306,
      database: "db",
      user: "alice",
      ssl: { ca: CA, rejectUnauthorized: true, verifyIdentity: true },
    });
    // The token is the only credential: no stored password, no driver-side clear-text switch,
    // and nothing for the driver to hash instead.
    expect(config).not.toHaveProperty("password");
    expect(config).not.toHaveProperty("password1");
    expect(config).not.toHaveProperty("passwordSha1");
    expect(config).not.toHaveProperty("enableCleartextPlugin");
    expect(Object.keys(config.authPlugins ?? {})).toEqual([
      "mysql_clear_password",
    ]);

    const first = await respond(config);
    // mysql_clear_password: the token and a terminating NUL, nothing else.
    expect(first.at(-1)).toBe(0);
    const token = first.subarray(0, -1).toString("utf8");
    expect(token.startsWith(`${HOST}:3306/?`)).toBe(true);
    const url = new URL(`https://${token}`);
    expect(url.searchParams.get("Action")).toBe("connect");
    expect(url.searchParams.get("DBUser")).toBe("alice");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20240102T030405Z");
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("firsttoken");

    // A new connection signs again with the credentials and the clock of that moment.
    now = new Date("2024-01-02T03:20:06Z");
    Object.assign(environment, {
      AWS_ACCESS_KEY_ID: "SECONDKEY",
      AWS_SECRET_ACCESS_KEY: "secondsecret",
      AWS_SESSION_TOKEN: "secondtoken",
    });
    const next = new URL(
      `https://${(await respond(config)).subarray(0, -1).toString("utf8")}`,
    );
    expect(next.searchParams.get("X-Amz-Date")).toBe("20240102T032006Z");
    expect(next.searchParams.get("X-Amz-Credential")).toContain("SECONDKEY/");
    expect(next.searchParams.get("X-Amz-Security-Token")).toBe("secondtoken");
  });

  it("keeps the TLS and plugin settings through the shared pool configuration", () => {
    const pool = mysqlPoolConfig(
      rdsIamPoolConfig({
        host: HOST,
        port: 3306,
        database: "db",
        user: "alice",
        region: "us-east-1",
        ca: CA,
        environment: {},
      }),
    );
    expect(pool.ssl).toMatchObject({
      rejectUnauthorized: true,
      verifyIdentity: true,
    });
    expect(pool.authPlugins).toHaveProperty("mysql_clear_password");
    expect(pool).not.toHaveProperty("password");
    expect(pool).not.toHaveProperty("uri");
    expect(pool.connectionLimit).toBe(4);
  });

  it("fails with a fixed error when no token can be minted, instead of sending an empty password", async () => {
    const config = rdsIamPoolConfig({
      host: HOST,
      port: 3306,
      database: "db",
      user: "alice",
      region: "us-east-1",
      ca: CA,
      environment: { AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "" },
    });
    const error = await respond(config).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MysqlTokenError);
    expect((error as Error).message).toBe(
      "Unable to obtain an RDS IAM login token",
    );
  });

  it("rejects a missing CA instead of disabling verification", () => {
    expect(() =>
      rdsIamPoolConfig({
        host: "db.example",
        port: 3306,
        database: "db",
        user: "u",
        region: "us-east-1",
        ca: "",
        environment: {},
      }),
    ).toThrow("Invalid RDS CA bundle");
  });
});
