import { Kysely } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureIamUsers,
  ensureMemberGrants,
  type MemberGrant,
  type Queryable,
} from "./postgres-admin.js";
import { parseGrantRoles } from "./postgres-cloudsql.js";
import { postgresDialect, postgresStoreDialect } from "./postgres-dialect.js";
import {
  ROLE_USER_ROLES,
  type RoleUserName,
  rolePrivileges,
  type StackShape,
  unionPrivileges,
} from "./postgres-roles.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

// Opt-in lane (`pnpm test:postgres`). An RDS IAM or Cloud SQL IAM login cannot be emulated, so
// this proves the SQL the bootstrap runs on the real server with stand-in users named like the
// IAM users: the user creation and `rds_iam` membership (RDS), the grants of the matrix per user
// (both), the revocation of the earlier blanket model, and the convergence when the shape changes.
// The IAM token itself and the managed administrators' real limits are proven only on the clouds.
const connection = process.env.ERRTRAQ_TEST_POSTGRES;
const suite = connection ? describe : describe.skip;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const password = "pw-for-the-iam-lane";
const TABLE_OPERATIONS = ["select", "insert", "update", "delete"] as const;

const urlFor = (user: string, name: string) => {
  const url = new URL(connection ?? "postgres://x@127.0.0.1/x");
  url.username = user;
  url.password = password;
  url.pathname = `/${name}`;
  return url.toString();
};
const queryableOf = (pool: pg.Pool): Queryable => ({
  query: async (text, values) => ({
    rows: (await pool.query(text, values)).rows as unknown[],
  }),
});

suite("Postgres IAM per-role users (stand-in logins)", () => {
  const admin = new pg.Pool({ connectionString: connection });
  const pools: pg.Pool[] = [];
  const databases: string[] = [];
  const roles: string[] = [];
  let hadRdsIam = true;
  const pool = (user: string, name: string) => {
    const created = new pg.Pool({
      connectionString: urlFor(user, name),
      max: 1,
    });
    created.on("error", () => {});
    pools.push(created);
    return created;
  };
  const attempt = async (target: pg.Pool, text: string) => {
    try {
      await target.query(text);
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code ?? "error";
    }
  };
  /** A fresh database owned by a managed-service-like administrator (CREATEROLE, not superuser). */
  async function managedDatabase(label: string) {
    const name = `iam_${label}_${tag}`;
    const limited = `iam_admin_${label}_${tag}`;
    databases.push(name);
    roles.push(limited);
    await admin.query(
      `create role "${limited}" login createrole password '${password}'`,
    );
    await admin.query(`grant rds_iam to "${limited}" with admin option`);
    await admin.query(`create database "${name}" owner "${limited}"`);
    // On a server older than 15 the schema belongs to the bootstrap superuser and PUBLIC may
    // create in it: the operator closes it once, as documented (bootstrap refuses otherwise).
    const setup = new pg.Client({
      connectionString: (() => {
        const url = new URL(connection ?? "postgres://x@127.0.0.1/x");
        url.pathname = `/${name}`;
        return url.toString();
      })(),
    });
    await setup.connect();
    await setup.query(`grant create on schema public to "${limited}"`);
    await setup.query("revoke create on schema public from public");
    await setup.end();
    return { name, limited };
  }
  async function migrateAs(user: string, name: string) {
    const db: SqlDatabase = new Kysely({
      dialect: postgresDialect(urlFor(user, name)),
    });
    try {
      await createSqlStore({ db, dialect: postgresStoreDialect }).migrate();
    } finally {
      await db.destroy();
    }
  }
  async function privilegesAre(
    name: string,
    grants: readonly MemberGrant[],
    shape: StackShape,
    owner: string,
  ) {
    const reader = pool(owner, name);
    const tables = (
      await reader.query(
        "select tablename from pg_tables where schemaname = 'public'",
      )
    ).rows.map((row) => row.tablename as string);
    expect(tables.length).toBeGreaterThan(5);
    for (const { user, roles: hosted } of grants) {
      const expected = unionPrivileges(
        hosted.filter((role): role is RoleUserName =>
          (ROLE_USER_ROLES as readonly string[]).includes(role),
        ),
        shape,
      );
      for (const table of tables)
        for (const operation of [
          ...TABLE_OPERATIONS,
          "truncate",
          "references",
          "trigger",
        ]) {
          const granted = (
            await reader.query("select has_table_privilege($1, $2, $3) as ok", [
              user,
              `public.${table}`,
              operation,
            ])
          ).rows[0].ok as boolean;
          expect(granted, `${user} ${operation} on ${table}`).toBe(
            (expected[table] as readonly string[] | undefined)?.includes(
              operation,
            ) ?? false,
          );
        }
    }
  }

  beforeAll(async () => {
    // RDS provides rds_iam; a plain server needs a stand-in for the membership grant.
    hadRdsIam =
      (await admin.query("select 1 from pg_roles where rolname = 'rds_iam'"))
        .rowCount === 1;
    if (!hadRdsIam) await admin.query("create role rds_iam");
  });
  afterAll(async () => {
    for (const closing of pools.splice(0)) await closing.end().catch(() => {});
    for (const name of databases)
      await admin
        .query(`drop database if exists "${name}" with (force)`)
        .catch(() => {});
    for (const role of roles)
      await admin.query(`drop role if exists "${role}"`).catch(() => {});
    if (!hadRdsIam) await admin.query("drop role if exists rds_iam");
    await admin.end();
  });

  it("RDS: creates one IAM user per role with rds_iam only, grants exactly the matrix, and converges", async () => {
    const { name, limited } = await managedDatabase("rds");
    const owner = `rds_owner_${tag}`;
    const users = {
      ingest: `rds_ingest_${tag}`,
      api: `rds_api_${tag}`,
      cron: `rds_cron_${tag}`,
      consumer: `rds_consumer_${tag}`,
    } as const;
    roles.push(owner, ...Object.values(users));
    const grants: MemberGrant[] = Object.entries(users).map(([role, user]) => ({
      user,
      roles: [role],
    }));
    const adminPool = pool(limited, name);
    const adminClient = queryableOf(adminPool);
    // The administrator creates the schema owner and the role users; bootstrap is re-run safely.
    await ensureIamUsers(adminClient, owner, Object.values(users), name, "rds");
    await ensureIamUsers(adminClient, owner, Object.values(users), name, "rds");
    // The stand-in for the IAM token: a password the test knows.
    for (const user of [owner, ...Object.values(users)])
      await admin.query(`alter role "${user}" password '${password}'`);
    const attributes = await admin.query(
      "select rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin from pg_roles where rolname = any($1)",
      [Object.values(users)],
    );
    expect(attributes.rows).toHaveLength(4);
    for (const row of attributes.rows)
      expect(row).toMatchObject({
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
        rolcanlogin: true,
      });
    const members = await admin.query(
      "select u.rolname from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member where r.rolname = 'rds_iam' and u.rolname = any($1)",
      [[owner, ...Object.values(users)]],
    );
    expect(members.rows.map((row) => row.rolname).sort()).toEqual(
      [owner, ...Object.values(users)].sort(),
    );
    // The owner migrates (and so owns the tables), then grants each user its matrix.
    await migrateAs(owner, name);
    const ownerPool = pool(owner, name);
    const ownerClient = queryableOf(ownerPool);
    await ensureMemberGrants(ownerClient, grants, name, {
      archive: false,
      release: false,
    });
    await privilegesAre(
      name,
      grants,
      { archive: false, release: false },
      owner,
    );
    const ingest = pool(users.ingest, name);
    expect(await attempt(ingest, "select 1 from keys")).toBe("ok");
    for (const text of [
      "select 1 from projects",
      "insert into keys (pk, data) values ('x', '{}')",
      "create table intruder (x int)",
      "create role evil login",
    ])
      expect(await attempt(ingest, text), text).toBe("42501");
    // The shape changes: cron loses the erasure host's tables, api gains the watermark.
    const cron = pool(users.cron, name);
    expect(await attempt(cron, "select 1 from erasures")).toBe("ok");
    await ensureMemberGrants(ownerClient, grants, name, {
      archive: true,
      release: false,
    });
    await privilegesAre(name, grants, { archive: true, release: false }, owner);
    expect(await attempt(cron, "select 1 from erasures")).toBe("42501");
    expect(await attempt(cron, "select 1 from bundles")).toBe("ok");
    expect(
      await attempt(pool(users.api, name), "select 1 from archive_states"),
    ).toBe("ok");
    // A stray grant and a default privilege are both gone after the next run, and a table a later
    // migration adds stays closed to every role user.
    await ownerPool.query(`grant select on keys to "${users.cron}"`);
    await ownerPool.query(
      `alter default privileges in schema public grant select on tables to "${users.api}"`,
    );
    await ownerPool.query("create table later_migration (x int)");
    await ensureMemberGrants(ownerClient, grants, name, {
      archive: true,
      release: false,
    });
    await ownerPool.query("create table later_migration_2 (x int)");
    for (const table of ["later_migration", "later_migration_2"])
      for (const user of Object.values(users))
        expect(
          await attempt(pool(user, name), `select 1 from ${table}`),
          `${user} ${table}`,
        ).toBe("42501");
    expect(await attempt(cron, "select 1 from keys")).toBe("42501");
  }, 90_000);

  it("RDS: refuses an existing user that is more than a login, and a user of the owner's own name", async () => {
    const { name, limited } = await managedDatabase("rdsx");
    const owner = `rdsx_owner_${tag}`;
    const greedy = `rdsx_greedy_${tag}`;
    roles.push(owner, greedy);
    await admin.query(`create role "${greedy}" login createdb`);
    const adminClient = queryableOf(pool(limited, name));
    await expect(
      ensureIamUsers(adminClient, owner, [greedy], name, "rds"),
    ).rejects.toMatchObject({ reason: "excess-attributes" });
    expect(
      (
        await admin.query(
          "select 1 from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member where r.rolname = 'rds_iam' and u.rolname = $1",
          [greedy],
        )
      ).rowCount,
    ).toBe(0);
    // The owner listed among the members is granted once as the owner, never narrowed.
    await ensureIamUsers(adminClient, owner, [owner], name, "rds");
    await admin.query(`alter role "${owner}" password '${password}'`);
    await migrateAs(owner, name);
    expect(
      await attempt(
        pool(owner, name),
        "create table owner_still_creates (x int)",
      ),
    ).toBe("ok");
  }, 60_000);

  it("Cloud SQL: narrows the function users from blanket data access to their roles' matrices", async () => {
    const { name, limited } = await managedDatabase("sql");
    // Terraform creates these (`google_sql_user`); the stand-ins carry the IAM user names.
    const owner = `boot_${tag}@proj.iam`;
    const names = {
      ingest: `ingest_${tag}@proj.iam`,
      api: `api_${tag}@proj.iam`,
      cron: `cron_${tag}@proj.iam`,
      consumer: `consumer_${tag}@proj.iam`,
      grouped: `grouped_${tag}@proj.iam`,
      issuer: `issuer_${tag}@proj.iam`,
    };
    for (const user of [owner, ...Object.values(names)]) {
      roles.push(user);
      await admin.query(`create role "${user}" login password '${password}'`);
    }
    const list = Object.values(names).join(",");
    const spec = [
      `${names.ingest}=ingest`,
      `${names.api}=api`,
      `${names.cron}=cron`,
      `${names.consumer}=consumer`,
      `${names.grouped}=consumer+record+bootstrap`,
      `${names.issuer}=issuer`,
    ].join(",");
    const hosted = parseGrantRoles(spec);
    const grants = Object.values(names).map((user) => ({
      user,
      roles: hosted.get(user) ?? [],
    }));
    expect(grants.find((g) => g.user === names.issuer)?.roles).toEqual([]);
    const adminClient = queryableOf(pool(limited, name));
    await ensureIamUsers(
      adminClient,
      owner,
      Object.values(names),
      name,
      "cloudsql",
    );
    expect(list.split(",")).toHaveLength(6);
    await migrateAs(owner, name);
    const ownerPool = pool(owner, name);
    const ownerClient = queryableOf(ownerPool);
    // What the earlier bootstrap left behind: blanket DML now and by default.
    for (const user of Object.values(names)) {
      await ownerPool.query(
        `grant select, insert, update, delete on all tables in schema public to "${user}"`,
      );
      await ownerPool.query(
        `alter default privileges in schema public grant select, insert, update, delete on tables to "${user}"`,
      );
    }
    expect(
      await attempt(pool(names.ingest, name), "select 1 from events"),
    ).toBe("ok");
    await ensureMemberGrants(ownerClient, grants, name, {
      archive: false,
      release: false,
    });
    await privilegesAre(
      name,
      grants,
      { archive: false, release: false },
      owner,
    );
    // The ingest user is back to the key lookup; the issuer's function has no table at all.
    const ingest = pool(names.ingest, name);
    expect(await attempt(ingest, "select 1 from keys")).toBe("ok");
    for (const text of [
      "select 1 from events",
      "delete from keys",
      "create table intruder (x int)",
    ])
      expect(await attempt(ingest, text), text).toBe("42501");
    expect(await attempt(pool(names.issuer, name), "select 1 from keys")).toBe(
      "42501",
    );
    // A table a later migration adds stays closed (the old default privileges are revoked).
    await ownerPool.query("create table later_migration (x int)");
    for (const user of Object.values(names))
      expect(
        await attempt(pool(user, name), "select 1 from later_migration"),
        user,
      ).toBe("42501");
    // The grouped function hosts two roles and holds the union.
    const grouped = unionPrivileges(["consumer", "record"], {
      archive: false,
      release: false,
    });
    expect(Object.keys(grouped)).toEqual(
      expect.arrayContaining(["issues", "events", "projects"]),
    );
    // With an archive the cron user keeps bundle cleanup only; running again converges.
    await ensureMemberGrants(ownerClient, grants, name, {
      archive: true,
      release: false,
    });
    await ensureMemberGrants(ownerClient, grants, name, {
      archive: true,
      release: false,
    });
    await privilegesAre(name, grants, { archive: true, release: false }, owner);
    const cron = pool(names.cron, name);
    expect(await attempt(cron, "select 1 from events")).toBe("42501");
    expect(await attempt(cron, "delete from bundles where false")).toBe("ok");
    expect(
      rolePrivileges("cron", { archive: true, release: false }),
    ).not.toHaveProperty("events");
  }, 90_000);

  it("Cloud SQL: refuses to continue when a function user was not created", async () => {
    const { name, limited } = await managedDatabase("sqlm");
    const owner = `bootm_${tag}@proj.iam`;
    roles.push(owner);
    await admin.query(`create role "${owner}" login`);
    await expect(
      ensureIamUsers(
        queryableOf(pool(limited, name)),
        owner,
        [`absent_${tag}@proj.iam`],
        name,
        "cloudsql",
      ),
    ).rejects.toMatchObject({ code: "ROLE_MISSING" });
  });
});
