import { CompiledQuery, Kysely, sql } from "kysely";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureMysqlIamUsers,
  ensureMysqlMemberGrants,
  type MysqlMemberGrant,
  type MysqlQueryable,
} from "./mysql-admin.js";
import { mysqlDialect, mysqlStoreDialect } from "./mysql-dialect.js";
import { mysqlMatrix } from "./mysql-roles.js";
import { ROLE_USER_ROLES, type StackShape } from "./postgres-roles.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

// Opt-in lane (`pnpm test:mysql`). An RDS or Cloud SQL IAM login cannot be emulated, so this
// proves the SQL the bootstrap runs, on the real server, with stand-in users that log in with a
// password and are named like the IAM users: the owner's grant option, the grants of the matrix
// per user (read back from `information_schema.table_privileges`, never from our own statements),
// the convergence when the stack's shape changes or someone grants too much, a later table
// staying closed, and that a role's matrix is enough to run its store (the lock rows). The IAM
// token, `AWSAuthenticationPlugin` and the managed administrators' real limits are proven only on
// the clouds.
const connection = process.env.ERRTRAQ_TEST_MYSQL;
const suite = connection ? describe : describe.skip;
const tag = String(process.pid);
const password = "pw-for-the-iam-lane";
const ENTRIES = ["select", "insert", "update", "delete"] as const;

const urlFor = (user: string, name: string) => {
  const url = new URL(connection ?? "mysql://x");
  url.username = user;
  url.password = password;
  url.pathname = `/${name}`;
  return url.toString();
};

suite("MySQL IAM per-role users (stand-in logins)", () => {
  let admin: mysql.Connection;
  const databases: string[] = [];
  const users: string[] = [];
  const pools: SqlDatabase[] = [];
  let sequence = 0;
  const queryable = (conn: mysql.Connection): MysqlQueryable => ({
    query: async (statement, values) => {
      const [rows] = await conn.query(statement, values);
      return { rows: Array.isArray(rows) ? (rows as unknown[]) : [] };
    },
  });
  const pool = (user: string, name: string) => {
    const db: SqlDatabase = new Kysely({
      dialect: mysqlDialect(urlFor(user, name)),
    });
    pools.push(db);
    return db;
  };
  const ownerQueryable = (db: SqlDatabase): MysqlQueryable => ({
    query: async (statement, values) => ({
      rows: [
        ...(await db.executeQuery(CompiledQuery.raw(statement, values ?? [])))
          .rows,
      ],
    }),
  });
  const createUser = async (user: string) => {
    await admin.query(`create user '${user}'@'%' identified by '${password}'`);
    users.push(user);
  };
  /** A fresh database with an owner, and one stand-in user per role, ready to be provisioned. */
  async function fixture() {
    const name = `iam${tag}_${++sequence}`;
    await admin.query(`create database \`${name}\``);
    databases.push(name);
    const owner = `ow${tag}_${sequence}`;
    await createUser(owner);
    const members: MysqlMemberGrant[] = [];
    for (const role of ROLE_USER_ROLES) {
      const user = `${role.slice(0, 3)}${tag}_${sequence}`;
      await createUser(user);
      members.push({ user, roles: [role] });
    }
    await ensureMysqlIamUsers(
      queryable(admin),
      owner,
      members.map((m) => m.user),
      name,
      "cloudsql",
    );
    const ownerDb = pool(owner, name);
    const store = createSqlStore({ db: ownerDb, dialect: mysqlStoreDialect });
    await store.migrate();
    return { name, owner, members, ownerDb };
  }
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
  const schemaLevel = async (user: string, name: string) => {
    const [rows] = await admin.query(
      "select privilege_type as p from information_schema.schema_privileges where grantee = ? and table_schema = ?",
      [`'${user}'@'%'`, name],
    );
    return (rows as { p: string }[]).map((row) => row.p);
  };

  beforeAll(async () => {
    admin = await mysql.createConnection(connection ?? "");
  });
  afterAll(async () => {
    for (const db of pools.splice(0)) await db.destroy();
    for (const name of databases)
      await admin.query(`drop database \`${name}\``);
    for (const user of users) await admin.query(`drop user '${user}'@'%'`);
    await admin.end();
  });

  for (const shape of [
    { archive: false, release: false },
    { archive: true, release: false },
  ] as StackShape[])
    it(`gives every role exactly its matrix (archive ${shape.archive})`, async () => {
      const { name, members, ownerDb } = await fixture();
      await ensureMysqlMemberGrants(
        ownerQueryable(ownerDb),
        members,
        name,
        shape,
      );
      for (const member of members) {
        const expected = Object.fromEntries(
          Object.entries(
            mysqlMatrix(
              member.roles as (typeof ROLE_USER_ROLES)[number][],
              shape,
            ),
          ),
        );
        expect(await granted(member.user, name), member.user).toEqual(expected);
        expect(await schemaLevel(member.user, name)).toEqual([]);
      }
    });

  it("converges: excess grants are revoked, a later table stays closed, a changed shape applies", async () => {
    const { name, members, ownerDb } = await fixture();
    const run = (shape: StackShape) =>
      ensureMysqlMemberGrants(ownerQueryable(ownerDb), members, name, shape);
    await run({ archive: false, release: false });
    const ingest = members.find((m) => m.roles[0] === "ingest");
    const cron = members.find((m) => m.roles[0] === "cron");
    if (!ingest || !cron) throw new Error("fixture");
    // Someone grants too much at both levels, and a migration adds a table.
    await admin.query(
      `grant select, insert on \`${name}\`.* to '${ingest.user}'@'%'`,
    );
    await admin.query(
      `grant delete on \`${name}\`.events to '${ingest.user}'@'%'`,
    );
    await admin.query(`create table \`${name}\`.later (id int primary key)`);
    await run({ archive: false, release: false });
    expect(await granted(ingest.user, name)).toEqual({ keys: ["select"] });
    expect(await schemaLevel(ingest.user, name)).toEqual([]);
    for (const member of members)
      expect(Object.keys(await granted(member.user, name))).not.toContain(
        "later",
      );
    // The archive moves the erasure worker from cron to the archive role.
    const before = await granted(cron.user, name);
    expect(before).toHaveProperty("erasures");
    await run({ archive: true, release: false });
    const after = await granted(cron.user, name);
    expect(after).not.toHaveProperty("erasures");
    expect(after).toEqual(
      mysqlMatrix(["cron"], { archive: true, release: false }) as Record<
        string,
        string[]
      >,
    );
  });

  it("lets the consumer's matrix run the store (the lock rows) and keeps ingest read-only", async () => {
    const { name, members, ownerDb } = await fixture();
    await ensureMysqlMemberGrants(ownerQueryable(ownerDb), members, name, {
      archive: false,
      release: false,
    });
    const consumer = members.find((m) => m.roles[0] === "consumer");
    const ingest = members.find((m) => m.roles[0] === "ingest");
    if (!consumer || !ingest) throw new Error("fixture");
    const asConsumer = pool(consumer.user, name);
    // `select ... for update` on a lock row, as the record transaction takes it.
    await asConsumer.transaction().execute(async (trx) => {
      await mysqlStoreDialect.lock(trx, "issue:1:i");
    });
    const asIngest = pool(ingest.user, name);
    await expect(
      sql`insert into \`keys\` (pk) values ('x')`.execute(asIngest),
    ).rejects.toMatchObject({ errno: 1142 });
    await expect(
      mysqlStoreDialect.lock(asIngest, "issue:1:i"),
    ).rejects.toMatchObject({ errno: 1142 });
    await sql`select * from \`keys\` limit 1`.execute(asIngest);
  });

  it("refuses a user that is missing, and (RDS) one on a plugin other than the AWS one", async () => {
    const name = `iam${tag}_x${++sequence}`;
    await admin.query(`create database \`${name}\``);
    databases.push(name);
    await createUser(`pw${tag}_${sequence}`);
    await expect(
      ensureMysqlIamUsers(
        queryable(admin),
        `nobody${tag}`,
        [],
        name,
        "cloudsql",
      ),
    ).rejects.toMatchObject({ code: "USER_MISSING" });
    await expect(
      ensureMysqlIamUsers(
        queryable(admin),
        `pw${tag}_${sequence}`,
        [],
        name,
        "rds",
      ),
    ).rejects.toMatchObject({ code: "WRONG_PLUGIN" });
  });
});
