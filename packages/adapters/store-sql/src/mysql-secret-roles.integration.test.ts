import type { SecretSource } from "@moriyoshi/errtraq-core";
import { Kysely, sql } from "kysely";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { create } from "./mysql.js";
import { mysqlDialect, mysqlStoreDialect } from "./mysql-dialect.js";
import { mysqlMatrix } from "./mysql-roles.js";
import type { StackShape } from "./postgres-roles.js";
import type { SqlDatabase } from "./schema.js";

// Opt-in lane (`pnpm test:mysql`). Per-role users in `secret` mode on a real server: the
// bootstrap workload (shared and role URIs) migrates, creates the users with the passwords of
// their URIs and converges their grants; each role's workload then logs in with its own URI.
// The matrix is read back from `information_schema.table_privileges`, never from our statements.
const connection = process.env.ERRTRAQ_TEST_MYSQL;
const suite = connection ? describe : describe.skip;
const tag = String(process.pid);
const ENTRIES = ["select", "insert", "update", "delete"] as const;
const ROLES = ["ingest", "api", "consumer", "cron", "notifier"] as const;

const urlFor = (user: string, password: string, name: string) => {
  const url = new URL(connection ?? "mysql://x");
  url.username = user;
  url.password = password;
  url.pathname = `/${name}`;
  return url.toString();
};

suite("MySQL secret-mode per-role users", () => {
  let admin: mysql.Connection;
  const databases: string[] = [];
  const users: string[] = [];
  const stores: { close(): Promise<void> }[] = [];
  const pools: SqlDatabase[] = [];
  let sequence = 0;

  /** A database, its owner (with or without the global CREATE USER), and one URI per role. */
  async function fixture(options: { ownerCreatesUsers: boolean }) {
    const n = ++sequence;
    const name = `sr${tag}_${n}`;
    await admin.query(`create database \`${name}\``);
    databases.push(name);
    const owner = `ow${tag}_${n}`;
    await admin.query(`create user '${owner}'@'%' identified by 'owner-pw'`);
    users.push(owner);
    await admin.query(
      `grant all privileges on \`${name}\`.* to '${owner}'@'%' with grant option`,
    );
    if (options.ownerCreatesUsers)
      await admin.query(`grant create user on *.* to '${owner}'@'%'`);
    const uris: Record<string, string> = {
      owner: urlFor(owner, "owner-pw", name),
    };
    const roleUsers: Record<string, string> = {};
    for (const role of ROLES) {
      const user = `${role.slice(0, 3)}${tag}_${n}`;
      roleUsers[role] = user;
      users.push(user);
      uris[role] = urlFor(user, `pw-${role}+/=`, name);
    }
    return { name, owner, uris, roleUsers };
  }
  const secretSource = (uris: Record<string, string>): SecretSource =>
    ({
      read: async (identifier: string) => {
        const value = uris[identifier];
        if (!value) throw new Error("no such secret");
        return value;
      },
    }) as unknown as SecretSource;
  const bootstrapBindings = {
    ERRTRAQ_MYSQL_SECRET: "owner",
    ...Object.fromEntries(
      ROLES.map((role) => [`ERRTRAQ_MYSQL_SECRET_${role.toUpperCase()}`, role]),
    ),
  };
  async function bootstrap(
    uris: Record<string, string>,
    shape: StackShape = { archive: false, release: false },
  ) {
    const store = await create({
      config: { mode: "secret" },
      bindings: bootstrapBindings,
      secretSource: secretSource(uris),
      archive: shape.archive,
    } as never);
    stores.push(store);
    await store.migrate();
    return store;
  }
  const asRole = (uris: Record<string, string>, role: string) => {
    const db: SqlDatabase = new Kysely({
      dialect: mysqlDialect(uris[role] ?? ""),
    });
    pools.push(db);
    return db;
  };
  const granted = async (user: string, name: string) => {
    const [rows] = await admin.query(
      "select table_name as t, privilege_type as p from information_schema.table_privileges where grantee = ? and table_schema = ?",
      [`'${user}'@'%'`, name],
    );
    const result: Record<string, string[]> = {};
    for (const row of rows as { t: string; p: string }[])
      result[row.t] = [...(result[row.t] ?? []), row.p.toLowerCase()];
    return Object.fromEntries(
      Object.entries(result).map(([table, ops]) => [
        table,
        ENTRIES.filter((op) => ops.includes(op)),
      ]),
    );
  };
  const globalPrivileges = async (user: string) => {
    const [rows] = await admin.query(
      "select privilege_type as p from information_schema.user_privileges where grantee = ?",
      [`'${user}'@'%'`],
    );
    return (rows as { p: string }[]).map((row) => row.p);
  };

  beforeAll(async () => {
    admin = await mysql.createConnection(connection ?? "");
  });
  afterAll(async () => {
    for (const db of pools.splice(0)) await db.destroy();
    for (const store of stores.splice(0)) await store.close();
    for (const name of databases)
      await admin.query(`drop database \`${name}\``);
    for (const user of users)
      await admin.query(`drop user if exists '${user}'@'%'`);
    await admin.end();
  });

  for (const shape of [
    { archive: false, release: false },
    { archive: true, release: false },
  ] as StackShape[])
    it(`creates each role user with its URI's password and exactly its matrix (archive ${shape.archive})`, async () => {
      const { name, uris, roleUsers } = await fixture({
        ownerCreatesUsers: true,
      });
      await bootstrap(uris, shape);
      for (const role of ROLES) {
        const user = roleUsers[role] ?? "";
        expect(await granted(user, name), role).toEqual(
          Object.fromEntries(Object.entries(mysqlMatrix([role], shape))),
        );
        // Nothing at the global level beyond USAGE, and no database-level grant.
        expect(await globalPrivileges(user), role).toEqual(["USAGE"]);
        // The password in the URI is the one the account got.
        const db = asRole(uris, role);
        await sql`select 1`.execute(db);
      }
    });

  it("runs a role's store on its own login and keeps ingest read-only", async () => {
    const { uris } = await fixture({ ownerCreatesUsers: true });
    await bootstrap(uris);
    const asConsumer = asRole(uris, "consumer");
    await asConsumer.transaction().execute(async (trx) => {
      await mysqlStoreDialect.lock(trx, "issue:1:i");
    });
    const asIngest = asRole(uris, "ingest");
    await sql`select * from \`keys\` limit 1`.execute(asIngest);
    await expect(
      sql`insert into \`keys\` (pk) values ('x')`.execute(asIngest),
    ).rejects.toMatchObject({ errno: 1142 });
    // The workload of a single role connects with its own URI only.
    const own = await create({
      config: { mode: "secret" },
      bindings: { ERRTRAQ_MYSQL_SECRET_INGEST: "ingest" },
      secretSource: secretSource(uris),
    } as never);
    stores.push(own);
    await expect(own.projects.getKey("missing")).resolves.toBeNull();
    // The notifier writes a rule's last-fired time to the durable KV facet and nothing else.
    const notifier = await create({
      config: { mode: "secret" },
      bindings: { ERRTRAQ_MYSQL_SECRET_NOTIFIER: "notifier" },
      secretSource: secretSource(uris),
    } as never);
    stores.push(notifier);
    await notifier.kv.put("alert:last:r1", "2024-01-01T00:00:00.000Z", {
      ttlSec: 60,
    });
    await expect(notifier.kv.get("alert:last:r1")).resolves.toBe(
      "2024-01-01T00:00:00.000Z",
    );
    await expect(
      sql`insert into \`keys\` (pk) values ('x')`.execute(
        asRole(uris, "notifier"),
      ),
    ).rejects.toMatchObject({ errno: 1142 });
  });

  it("converges on every bootstrap: excess grants revoked, a later table closed, the shape change applied, the password untouched", async () => {
    const { name, uris, roleUsers } = await fixture({
      ownerCreatesUsers: true,
    });
    await bootstrap(uris);
    const ingest = roleUsers.ingest ?? "";
    await admin.query(
      `grant select, insert on \`${name}\`.* to '${ingest}'@'%'`,
    );
    await admin.query(`create table \`${name}\`.later (id int primary key)`);
    // A rotated URI password does not change the account on a re-run: only `alter user` does.
    await bootstrap({ ...uris, ingest: urlFor(ingest, "another-pw", name) });
    expect(await granted(ingest, name)).toEqual({ keys: ["select"] });
    expect(
      Object.keys(await granted(roleUsers.cron ?? "", name)),
    ).not.toContain("later");
    await sql`select 1`.execute(asRole(uris, "ingest"));
    const cron = roleUsers.cron ?? "";
    expect(await granted(cron, name)).toHaveProperty("erasures");
    await bootstrap(uris, { archive: true, release: false });
    expect(await granted(cron, name)).not.toHaveProperty("erasures");
  });

  it("grants users the operator created when the owner may not create users", async () => {
    const { name, uris, roleUsers } = await fixture({
      ownerCreatesUsers: false,
    });
    for (const role of ROLES)
      await admin.query(
        `create user '${roleUsers[role]}'@'%' identified by 'pw-${role}+/='`,
      );
    await bootstrap(uris);
    for (const role of ROLES)
      expect(await granted(roleUsers[role] ?? "", name), role).toEqual(
        Object.fromEntries(
          Object.entries(
            mysqlMatrix([role], { archive: false, release: false }),
          ),
        ),
      );
  });

  it("refuses, with a fixed message, a role user that is missing when the owner may not create it, and one that is the owner", async () => {
    const missing = await fixture({ ownerCreatesUsers: false });
    await expect(bootstrap(missing.uris)).rejects.toMatchObject({
      reason: "user-missing",
    });
    const same = await fixture({ ownerCreatesUsers: true });
    await expect(
      bootstrap({ ...same.uris, ingest: urlFor(same.owner, "x", same.name) }),
    ).rejects.toMatchObject({ reason: "same-as-owner", role: "ingest" });
  });
});
