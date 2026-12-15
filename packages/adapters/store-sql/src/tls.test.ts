import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStack, variable } from "@moriyoshi/errtraq-core";
import type pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import cloudflare from "../../../../stacks/cloudflare-archive.js";
import { d1Store } from "./d1-stack.js";
import { libsql } from "./libsql-stack.js";
import { create as createMysql } from "./mysql.js";
import { mysql } from "./mysql-stack.js";
import { create as createPostgres } from "./postgres.js";
import { postgres } from "./postgres-stack.js";
import { sqlTlsOptions, sqlTlsSchema } from "./tls.js";

const dialects = vi.hoisted(() => ({ postgres: [] as unknown[] }));
vi.mock("./postgres-dialect.js", async (original) => {
  const actual = await original<typeof import("./postgres-dialect.js")>();
  return {
    ...actual,
    postgresDialect: (...args: Parameters<typeof actual.postgresDialect>) => {
      dialects.postgres.push(args[0]);
      return actual.postgresDialect(...args);
    },
  };
});

const base = join(import.meta.dirname, "../../../../.agents-workspace/tmp");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(join(base, "sql-tls-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const caPath = file("ca.pem", "CA-1");
const certPath = file("tls.crt", "CERT-1");
const keyPath = file("tls.key", "KEY-1");

describe("tls schema", () => {
  it.each([{ caPath }, { certPath, keyPath }, { caPath, certPath, keyPath }])(
    "accepts %j",
    (tls) => {
      expect(sqlTlsSchema.safeParse(tls).success).toBe(true);
    },
  );
  it.each([
    {},
    { certPath },
    { keyPath },
    { caPath, certPath },
    { caPath: "" },
    { caPath, caPem: "x" },
  ])("refuses %j", (tls) => {
    expect(sqlTlsSchema.safeParse(tls).success).toBe(false);
  });
  it("reads the files again for each access and survives a failed re-read", () => {
    const rotating = file("rot.pem", "ONE");
    const options = sqlTlsOptions({ caPath: rotating });
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.ca).toBe("ONE");
    writeFileSync(rotating, "TWO");
    expect(options.ca).toBe("TWO");
    rmSync(rotating);
    expect(options.ca).toBe("TWO");
  });
  it("fails at once on an unreadable file", () => {
    expect(() => sqlTlsOptions({ caPath: join(dir, "missing.pem") })).toThrow(
      /Cannot read the TLS ca file/,
    );
  });
});

describe("selections", () => {
  const tls = { caPath, certPath, keyPath };
  it("carries tls in the runtime config of secret mode", () => {
    for (const select of [postgres, mysql]) {
      const selection = select({
        mode: "secret",
        secret: variable("s"),
        tls,
      });
      expect(selection.config).toEqual({ mode: "secret", tls });
      expect(
        selection.manifest.configSchema.safeParse(selection.config).success,
      ).toBe(true);
      expect(select(variable("s")).config).toEqual({ mode: "secret" });
    }
  });
  it("refuses invalid tls", () => {
    for (const select of [postgres, mysql])
      expect(() =>
        select({ mode: "secret", secret: variable("s"), tls: { certPath } }),
      ).toThrow(/certPath and keyPath go together/);
  });
  it("refuses tls beside the IAM modes, D1, libSQL and Hyperdrive", () => {
    const iam = {
      host: "db.example.com",
      database: "errtraq",
      user: "app",
      region: "us-east-1",
      resourceId: "db-ABC",
      tls,
    };
    expect(() => postgres({ mode: "iam", ...iam } as never)).toThrow(
      /tls .* is not supported/,
    );
    expect(() => mysql({ mode: "iam", ...iam } as never)).toThrow(
      /tls .* is not supported/,
    );
    expect(() => postgres({ mode: "cloudsql-iam", tls } as never)).toThrow(
      /tls .* is not supported/,
    );
    expect(() => mysql({ mode: "cloudsql-iam", tls } as never)).toThrow(
      /tls .* is not supported/,
    );
    expect(() => mysql({ mode: "hyperdrive", tls } as never)).toThrow(
      /Cloudflare Workers/,
    );
    expect(() => d1Store({ accountId: "0".repeat(32), tls } as never)).toThrow(
      /with D1/,
    );
    expect(() =>
      libsql({ url: "https://db.example.com", tls } as never),
    ).toThrow(/libSQL/);
  });
  it("is refused on a Workers platform at stack validation", () => {
    for (const select of [postgres, mysql]) {
      const stack = {
        ...Object.fromEntries(Object.entries(cloudflare)),
        store: select({ mode: "secret", secret: variable("s"), tls }),
      };
      expect(validateStack(stack)).toContainEqual({
        path: "store",
        message: expect.stringMatching(/does not support runtime workers/),
      });
    }
  });
});

describe("drivers receive the file contents", () => {
  const context = (config: unknown, url: string) =>
    ({
      config,
      bindings: { ERRTRAQ_POSTGRES_SECRET: "id", ERRTRAQ_MYSQL_SECRET: "id" },
      secretSource: { read: async () => url },
    }) as never;
  const tls = { caPath, certPath, keyPath };

  it("hands pg ssl with ca, cert and key and keeps verification on", async () => {
    const store = await createPostgres(
      context(
        { mode: "secret", tls },
        "postgresql://u:p@db.example.com/app?sslmode=require",
      ),
    );
    const options = dialects.postgres.at(-1) as pg.PoolConfig;
    expect(options.connectionString).not.toContain("sslmode");
    const ssl = options.ssl as { key?: string };
    expect(ssl).toMatchObject({
      ca: "CA-1",
      cert: "CERT-1",
      rejectUnauthorized: true,
    });
    expect(ssl.key).toBe("KEY-1");
    await store.close();
  });
  it("refuses a connection string that disables or redirects TLS beside tls", async () => {
    await expect(
      createPostgres(
        context(
          { mode: "secret", tls },
          "postgresql://u:p@db.example.com/app?sslmode=disable",
        ),
      ),
    ).rejects.toThrow(/sslmode together with tls/);
    await expect(
      createPostgres(
        context(
          { mode: "secret", tls },
          "postgresql://u:p@db.example.com/app?sslrootcert=/x",
        ),
      ),
    ).rejects.toThrow(/sslrootcert together with tls/);
  });
  it("leaves the connection string alone without tls", async () => {
    const url = "postgresql://u:p@db.example.com/app?sslmode=require";
    const store = await createPostgres(context({ mode: "secret" }, url));
    expect(dialects.postgres.at(-1)).toBe(url);
    await store.close();
  });
  it("hands mysql2 ssl with ca, cert and key", async () => {
    const mysql2 = await import("mysql2");
    const spy = vi.spyOn(mysql2.default, "createPool");
    const store = await createMysql(
      context({ mode: "secret", tls }, "mysql://u:p@db.example.com/app"),
    );
    const options = spy.mock.calls.at(-1)?.[0] as { ssl: object; uri: string };
    expect(options.uri).toBe("mysql://u:p@db.example.com/app");
    expect({ ...options.ssl }).toMatchObject({
      ca: "CA-1",
      cert: "CERT-1",
      key: "KEY-1",
      rejectUnauthorized: true,
    });
    await store.close();
    spy.mockRestore();
  });
  it("refuses a mysql URI that sets ssl beside tls", async () => {
    await expect(
      createMysql(
        context(
          { mode: "secret", tls },
          "mysql://u:p@db.example.com/app?ssl=%7B%7D",
        ),
      ),
    ).rejects.toThrow(/ssl together with tls/);
  });
});
