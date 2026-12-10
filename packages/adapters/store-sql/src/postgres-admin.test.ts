import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_OWNED_OBJECTS,
  adminOwnedGrants,
  ensureIamUser,
  ensureRoleUsers,
  PostgresProvisionError,
  PUBLIC_CREATE_OPEN,
  parseAdminSecret,
  parseRoleConnectionString,
  privilegeStatements,
  provisionIamUser,
  quoteIdentifier,
  quoteLiteral,
  SCHEMA_TABLES,
} from "./postgres-admin.js";

const SHAPE = { archive: false, release: false } as const;

function client(
  exists: boolean,
  failCreate?: { code: string },
  owned: { name: string; kind: string }[] = [],
) {
  const statements: { text: string; values?: unknown[] }[] = [];
  return {
    statements,
    async query(text: string, values?: unknown[]) {
      statements.push({ text, values });
      if (text.startsWith("select 1 from pg_roles"))
        return { rows: exists ? [{}] : [] };
      if (text === ADMIN_OWNED_OBJECTS) return { rows: owned };
      if (text.startsWith("create role") && failCreate)
        throw Object.assign(new Error("duplicate"), failCreate);
      return { rows: [] };
    },
  };
}

describe("Postgres IAM user provisioning", () => {
  it("quotes identifiers by doubling quotes", () => {
    expect(quoteIdentifier("app_user")).toBe('"app_user"');
    expect(quoteIdentifier('a"; drop table x; --')).toBe(
      '"a""; drop table x; --"',
    );
    expect(() => quoteIdentifier("")).toThrow();
    expect(() => quoteIdentifier("a\0b")).toThrow();
  });
  it("grants the IAM login, connect, schema and table privileges", () => {
    expect(privilegeStatements("app_user", "errtraq")).toEqual([
      'grant rds_iam to "app_user"',
      'grant connect on database "errtraq" to "app_user"',
      'grant usage, create on schema public to "app_user"',
    ]);
  });
  it("grants only on the tables and sequences the administrator owns, never schema-wide", async () => {
    // The runtime user owns what it migrated; a non-superuser administrator cannot grant on
    // those (SQLSTATE 42501), so only the administrator's own objects are granted, one by one.
    const c = client(true, undefined, [
      { name: "legacy", kind: "r" },
      { name: "legacy_id_seq", kind: "S" },
    ]);
    await ensureIamUser(c, "app_user", "errtraq", "cloudsql");
    const texts = c.statements.map((s) => s.text);
    expect(texts).not.toContainEqual(expect.stringContaining("on all tables"));
    expect(texts).not.toContainEqual(
      expect.stringContaining("on all sequences"),
    );
    expect(texts.slice(-2)).toEqual([
      'grant all on table public."legacy" to "app_user"',
      'grant all on sequence public."legacy_id_seq" to "app_user"',
    ]);
    expect(
      adminOwnedGrants("u", [{ name: 'x"; drop table y; --', kind: "p" }]),
    ).toEqual(['grant all on table public."x""; drop table y; --" to "u"']);
  });
  it("creates a missing role once, binds the name as a value, and grants", async () => {
    const c = client(false);
    await ensureIamUser(c, "app_user", "errtraq");
    expect(c.statements[0]).toEqual({
      text: "select 1 from pg_roles where rolname = $1",
      values: ["app_user"],
    });
    expect(c.statements[1]?.text).toBe('create role "app_user" login');
    expect(c.statements.slice(2, -1).map((s) => s.text)).toEqual(
      privilegeStatements("app_user", "errtraq"),
    );
    expect(c.statements.at(-1)?.text).toBe(ADMIN_OWNED_OBJECTS);
  });
  it("is idempotent: an existing role is not recreated, a lost race is tolerated", async () => {
    const existing = client(true);
    await ensureIamUser(existing, "app_user", "errtraq");
    expect(existing.statements.some((s) => s.text.startsWith("create"))).toBe(
      false,
    );
    const raced = client(false, { code: "42710" });
    await ensureIamUser(raced, "app_user", "errtraq");
    expect(raced.statements.at(-1)?.text).toBe(ADMIN_OWNED_OBJECTS);
    await expect(
      ensureIamUser(client(false, { code: "42501" }), "app_user", "errtraq"),
    ).rejects.toMatchObject({ code: "42501" });
  });
  it("never interpolates a hostile user name as SQL", async () => {
    const c = client(false);
    await ensureIamUser(c, 'x" login superuser; --', "db");
    for (const { text } of c.statements.slice(1, -1))
      expect(text).toContain('"x"" login superuser; --"');
    // The ownership query takes no user input at all.
    expect(c.statements.at(-1)?.text).toBe(ADMIN_OWNED_OBJECTS);
  });
  it("parses the RDS-managed secret and rejects anything else without echoing it", () => {
    expect(parseAdminSecret('{"username":"postgres","password":"pw"}')).toEqual(
      { username: "postgres", password: "pw" },
    );
    for (const bad of ["not json", "[]", '{"username":"x"}', '{"password":1}'])
      expect(() => parseAdminSecret(bad)).toThrow(
        "Invalid PostgreSQL administrator secret",
      );
  });
  it("connects over verified TLS as the administrator and always disconnects", async () => {
    const c = client(false);
    const end = vi.fn(async () => {});
    let seen: unknown;
    await provisionIamUser({
      host: "db.example.rds.amazonaws.com",
      port: 5432,
      database: "errtraq",
      user: "app_user",
      ca: "-----BEGIN CERTIFICATE-----",
      admin: { username: "postgres", password: "pw" },
      connect: async (config) => {
        seen = config;
        return Object.assign(c, { end });
      },
    });
    expect(seen).toMatchObject({
      host: "db.example.rds.amazonaws.com",
      user: "postgres",
      password: "pw",
      database: "errtraq",
      ssl: {
        rejectUnauthorized: true,
        servername: "db.example.rds.amazonaws.com",
      },
    });
    expect(end).toHaveBeenCalledOnce();
  });
  it("sends no statement_timeout startup option and bounds statements after connect", async () => {
    const run = async (viaProxy: boolean) => {
      const queries: string[] = [];
      let seen: Record<string, unknown> = {};
      await provisionIamUser({
        host: "h",
        port: 5432,
        database: "errtraq",
        user: "app_user",
        ca: "ca",
        admin: { username: "postgres", password: "pw" },
        viaProxy,
        connect: async (config) => {
          seen = config as Record<string, unknown>;
          return {
            async query(text: string) {
              queries.push(text);
              return { rows: [{ exists: false }], rowCount: 0 };
            },
            async end() {},
          };
        },
      }).catch(() => undefined);
      return { seen, queries };
    };
    const direct = await run(false);
    expect(direct.seen).not.toHaveProperty("statement_timeout");
    expect(direct.seen).toMatchObject({ query_timeout: 30000 });
    expect(direct.queries[0]).toBe("SET statement_timeout = 30000");
    const proxied = await run(true);
    expect(proxied.seen).not.toHaveProperty("statement_timeout");
    expect(proxied.seen).toMatchObject({ query_timeout: 30000 });
    expect(proxied.queries.some((q) => /statement_timeout/.test(q))).toBe(
      false,
    );
  });
  it("reports failures by fixed message and code only", async () => {
    const end = vi.fn(async () => {});
    const failing = {
      async query() {
        throw Object.assign(
          new Error(
            'password authentication failed for user "postgres" pw=hunter2',
          ),
          { code: "28P01" },
        );
      },
      end,
    };
    const error = await provisionIamUser({
      host: "db.example.rds.amazonaws.com",
      port: 5432,
      database: "errtraq",
      user: "app_user",
      ca: "ca",
      admin: { username: "postgres", password: "hunter2" },
      connect: async () => failing,
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(PostgresProvisionError);
    expect(error).toMatchObject({ code: "28P01" });
    expect(String((error as Error).message)).not.toContain("hunter2");
    expect(JSON.stringify(error)).not.toContain("hunter2");
    expect(end).toHaveBeenCalledOnce();
  });
});

describe("Postgres adapter administrator wiring", () => {
  let directory: string | undefined;
  afterEach(async () => {
    vi.doUnmock("./postgres-admin.js");
    vi.resetModules();
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });
  async function context(withAdmin: boolean) {
    directory = await mkdtemp(join(tmpdir(), "errtraq-pg-ca-"));
    const path = join(directory, "ca.pem");
    await writeFile(
      path,
      "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n",
    );
    return {
      config: { mode: "iam" },
      bindings: {
        ERRTRAQ_POSTGRES_HOST: "127.0.0.1",
        ERRTRAQ_POSTGRES_PORT: "1",
        ERRTRAQ_POSTGRES_DATABASE: "errtraq",
        ERRTRAQ_POSTGRES_USER: "app_user",
        ERRTRAQ_POSTGRES_REGION: "us-east-1",
        ERRTRAQ_POSTGRES_CA_PATH: path,
        ...(withAdmin ? { ERRTRAQ_POSTGRES_ADMIN_SECRET: "arn:admin" } : {}),
      },
      dependencies: {},
      environment: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
      secretSource: {
        read: async () => '{"username":"postgres","password":"pw"}',
      },
    };
  }
  it("provisions the user before migrating only when the admin secret was delivered", async () => {
    const calls: unknown[] = [];
    vi.resetModules();
    vi.doMock("./postgres-admin.js", async (original) => ({
      ...(await original<typeof import("./postgres-admin.js")>()),
      provisionIamUser: async (options: unknown) => {
        calls.push(options);
      },
    }));
    const { create } = await import("./postgres.js");
    const withAdmin = await create(await context(true));
    // Nothing listens on port 1, so the migration itself fails after provisioning.
    await expect(withAdmin.migrate()).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      host: "127.0.0.1",
      user: "app_user",
      database: "errtraq",
      admin: { username: "postgres", password: "pw" },
    });
    await withAdmin.close();
    const runtime = await create(await context(false));
    await expect(runtime.migrate()).rejects.toThrow();
    expect(calls).toHaveLength(1);
    await runtime.close();
  });
});

describe("per-role user provisioning", () => {
  const ingest = parseRoleConnectionString(
    "ingest",
    "postgres://errtraq_ingest:p%40ss'w%5Cd@db:5432/errtraq",
  );
  function roleClient(
    existing?: Record<string, boolean>,
    createCode?: string,
    publicCreateOpen = false,
  ) {
    const statements: { text: string; values?: unknown[] }[] = [];
    return {
      statements,
      async query(text: string, values?: unknown[]) {
        statements.push({ text, values });
        if (text === PUBLIC_CREATE_OPEN)
          return { rows: [{ open: publicCreateOpen }] };
        if (text === SCHEMA_TABLES)
          return { rows: [{ name: "keys" }, { name: "events" }] };
        if (text.startsWith("select rolsuper"))
          return { rows: existing ? [existing] : [] };
        if (text.startsWith("create role") && createCode)
          throw Object.assign(new Error("driver text with a secret"), {
            code: createCode,
          });
        return { rows: [] };
      },
    };
  }
  const plain = {
    rolsuper: false,
    rolcreaterole: false,
    rolcreatedb: false,
    rolbypassrls: false,
    rolcanlogin: true,
  };
  it("takes the login and password from the connection string, decoded", () => {
    expect(ingest).toEqual({
      role: "ingest",
      user: "errtraq_ingest",
      password: "p@ss'w\\d",
    });
    for (const bad of [
      "not a url",
      "mysql://u:p@h/d",
      "postgres://h/d",
      "postgres://u@h/d",
      "postgres://pg_x:p@h/d",
      "postgres://a%22b:p@h/d",
    ])
      expect(() => parseRoleConnectionString("ingest", bad)).toThrow(
        /invalid-connection-string/,
      );
  });
  it("quotes a password literal, using an escape string when it holds a backslash", () => {
    expect(quoteLiteral("plain")).toBe("'plain'");
    expect(quoteLiteral("it's")).toBe("'it''s'");
    expect(quoteLiteral("a\\b'c")).toBe("E'a\\\\b''c'");
  });
  it("creates a missing user without privileges, then grants exactly the matrix", async () => {
    const c = roleClient();
    await ensureRoleUsers(c, "owner", [ingest], "errtraq", SHAPE);
    const texts = c.statements.map((s) => s.text);
    expect(texts[4]).toBe(
      "create role \"errtraq_ingest\" login nosuperuser nocreatedb nocreaterole noinherit nobypassrls password E'p@ss''w\\\\d'",
    );
    expect(texts.slice(5)).toEqual([
      'revoke all on all tables in schema "public" from "errtraq_ingest"',
      'revoke all on all sequences in schema "public" from "errtraq_ingest"',
      'grant connect on database "errtraq" to "errtraq_ingest"',
      'grant usage on schema "public" to "errtraq_ingest"',
      'grant select on table "public"."keys" to "errtraq_ingest"',
    ]);
    // The user name is bound as a value in the lookup, never interpolated.
    expect(c.statements[3]?.values).toEqual(["errtraq_ingest"]);
  });
  it("closes CREATE on the schema to PUBLIC first, and refuses when it stays open", async () => {
    const c = roleClient();
    await ensureRoleUsers(c, "owner", [ingest], "errtraq", SHAPE);
    expect(c.statements.slice(0, 2).map((s) => s.text)).toEqual([
      "revoke create on schema public from public",
      PUBLIC_CREATE_OPEN,
    ]);
    // The revoke changed nothing (the owner does not own the schema): nothing is created.
    const open = roleClient(undefined, undefined, true);
    await expect(
      ensureRoleUsers(open, "owner", [ingest], "errtraq", SHAPE),
    ).rejects.toMatchObject({ reason: "public-create-open" });
    expect(open.statements.some((s) => s.text.startsWith("create role"))).toBe(
      false,
    );
  });
  it("only grants for an existing user, so an operator may create the users", async () => {
    const c = roleClient(plain);
    await ensureRoleUsers(c, "owner", [ingest], "errtraq", SHAPE);
    expect(c.statements.some((s) => s.text.startsWith("create"))).toBe(false);
    expect(c.statements.at(-1)?.text).toContain("grant select");
  });
  it("refuses an existing user with excess attributes, the owner as a role user, and hides driver text", async () => {
    for (const attribute of [
      "rolsuper",
      "rolcreaterole",
      "rolcreatedb",
      "rolbypassrls",
    ])
      await expect(
        ensureRoleUsers(
          roleClient({ ...plain, [attribute]: true }),
          "owner",
          [ingest],
          "errtraq",
          SHAPE,
        ),
      ).rejects.toMatchObject({ reason: "excess-attributes" });
    await expect(
      ensureRoleUsers(
        roleClient({ ...plain, rolcanlogin: false }),
        "owner",
        [ingest],
        "errtraq",
        SHAPE,
      ),
    ).rejects.toMatchObject({ reason: "excess-attributes" });
    await expect(
      ensureRoleUsers(
        roleClient(plain),
        "errtraq_ingest",
        [ingest],
        "errtraq",
        SHAPE,
      ),
    ).rejects.toMatchObject({ reason: "same-as-owner" });
    const refused = await ensureRoleUsers(
      roleClient(undefined, "42501"),
      "owner",
      [ingest],
      "errtraq",
      SHAPE,
    ).catch((error: Error) => error);
    expect(refused).toMatchObject({ reason: "create-refused" });
    expect(String((refused as Error).message)).not.toContain("secret");
    expect(String((refused as Error).message)).not.toContain("p@ss");
    // A lost race (the user appeared meanwhile) is tolerated and still granted.
    const raced = roleClient(undefined, "42710");
    await ensureRoleUsers(raced, "owner", [ingest], "errtraq", SHAPE);
    expect(raced.statements.at(-1)?.text).toContain("grant select");
  });
});
