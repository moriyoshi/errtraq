import { describe, expect, it } from "vitest";
import type {
  CloudSqlAdmin,
  CloudSqlInstanceInfo,
  CloudSqlUserInfo,
} from "./cloudsql-admin.js";
import {
  formatRetirement,
  parseInstance,
  planRetirement,
  quoteIdent,
  type RetireOptions,
  RetireRefused,
  RetireSqlError,
  retireCloudSqlUser,
  type SqlConnect,
} from "./cloudsql-user-retirement.js";

const USER = "errtraq-bootstrap@proj.iam";
const OWNER = "errtraq_owner";
const INSTANCE = "proj:europe-west1:db";
const PASSWORD = "hunter2-admin-password";

interface Dep {
  dbid: string;
  catalog: string;
  kind: string;
  n: number;
}
interface FakeState {
  adminUser: string;
  adminSuper: boolean;
  replica: boolean;
  roles: Map<string, { oid: string; super?: boolean; replication?: boolean }>;
  /** Roles whose privileges the administrator holds (when it is not a superuser). */
  usage: Set<string>;
  sessions: number;
  databases: {
    oid: string;
    name: string;
    allowConn?: boolean;
    canConnect?: boolean;
  }[];
  deps: Dep[];
  relations: {
    db: string;
    schema: string;
    name: string;
    kind: string;
    ownerCanCreate?: boolean;
  }[];
  /** Ownership REASSIGN OWNED cannot move, per database oid. */
  stuckOwned: Set<string>;
  /** Dependencies DROP OWNED cannot clear (an extension's initial privileges). */
  sticky: Set<string>;
  failOn?: { match: RegExp; code: string };
  failConnectTo?: string;
}
interface Fake {
  state: FakeState;
  /** Every SQL text with the database it ran in, in order. */
  log: string[];
  connect: SqlConnect;
  admin: CloudSqlAdmin & {
    users: CloudSqlUserInfo[];
    instance: CloudSqlInstanceInfo | null;
    deleted: string[];
  };
}

function fake(overrides: Partial<FakeState> = {}): Fake {
  const state: FakeState = {
    adminUser: "admin",
    adminSuper: false,
    replica: false,
    roles: new Map([
      [USER, { oid: "16500" }],
      [OWNER, { oid: "16501" }],
    ]),
    usage: new Set([USER, OWNER]),
    sessions: 0,
    databases: [
      { oid: "5", name: "postgres" },
      { oid: "16384", name: "errtraq" },
      { oid: "16385", name: "other" },
      { oid: "1", name: "template1", allowConn: false },
    ],
    deps: [
      { dbid: "16384", catalog: "pg_class", kind: "o", n: 14 },
      { dbid: "16384", catalog: "pg_default_acl", kind: "a", n: 1 },
      { dbid: "16385", catalog: "pg_class", kind: "a", n: 2 },
      { dbid: "0", catalog: "pg_database", kind: "a", n: 1 },
    ],
    relations: [
      { db: "errtraq", schema: "public", name: "events", kind: "r" },
      { db: "errtraq", schema: "public", name: "issues", kind: "r" },
    ],
    stuckOwned: new Set(),
    sticky: new Set(),
    ...overrides,
  };
  const log: string[] = [];
  const events: string[] = [];
  const connect: SqlConnect = async (database) => {
    if (state.failConnectTo === database)
      throw Object.assign(
        new Error(`password authentication failed, password=${PASSWORD}`),
        { code: "28P01" },
      );
    const dbOid = state.databases.find((d) => d.name === database)?.oid ?? "0";
    let staged: Dep[] | undefined;
    const working = () => staged ?? state.deps;
    return {
      async end() {},
      async query(text, values) {
        const sql = text.trim();
        log.push(`${database}: ${sql}`);
        events.push(`sql:${database}`);
        if (state.failOn?.match.test(sql))
          throw Object.assign(
            new Error(`permission denied for ${USER} password=${PASSWORD}`),
            { code: state.failOn.code },
          );
        if (sql === "begin") {
          staged = state.deps.map((d) => ({ ...d }));
          return { rows: [] };
        }
        if (sql === "commit") {
          if (staged) state.deps = staged;
          staged = undefined;
          return { rows: [] };
        }
        if (sql === "rollback") {
          staged = undefined;
          return { rows: [] };
        }
        if (sql.startsWith("reassign owned")) {
          staged = working().filter(
            (d) =>
              !(
                d.kind === "o" &&
                (d.dbid === dbOid || d.dbid === "0") &&
                !state.stuckOwned.has(d.dbid)
              ),
          );
          return { rows: [] };
        }
        if (sql.startsWith("drop owned")) {
          staged = working().filter(
            (d) =>
              !(
                (d.kind === "a" || d.kind === "r") &&
                (d.dbid === dbOid || d.dbid === "0") &&
                !state.sticky.has(`${d.dbid}:${d.kind}`)
              ),
          );
          return { rows: [] };
        }
        if (sql.includes("from pg_roles where rolname = $1")) {
          const role = state.roles.get(String(values?.[0]));
          return {
            rows: role
              ? [
                  {
                    oid: role.oid,
                    rolsuper: role.super ?? false,
                    rolreplication: role.replication ?? false,
                  },
                ]
              : [],
          };
        }
        if (sql.includes("pg_is_in_recovery"))
          return {
            rows: [
              {
                admin: state.adminUser,
                replica: state.replica,
                admin_super: state.adminSuper,
              },
            ],
          };
        if (sql.includes("pg_has_role"))
          return { rows: [{ ok: state.usage.has(String(values?.[0])) }] };
        if (sql.includes("pg_stat_activity"))
          return { rows: [{ n: state.sessions }] };
        if (sql.includes("from pg_shdepend d"))
          return {
            rows: [...working()]
              .filter((d) => d.n > 0)
              .sort((a, b) => Number(a.dbid) - Number(b.dbid))
              .map((d) => ({
                dbid: d.dbid,
                catalog: d.catalog,
                kind: d.kind,
                n: d.n,
              })),
          };
        if (sql.includes("from pg_shdepend where"))
          return {
            rows: [
              {
                n: working()
                  .filter((d) => d.kind === "o" && d.dbid === dbOid)
                  .reduce((sum, d) => sum + d.n, 0),
              },
            ],
          };
        if (sql.includes("from pg_database"))
          return {
            rows: state.databases.map((d) => ({
              oid: d.oid,
              datname: d.name,
              datallowconn: d.allowConn ?? true,
              can_connect: d.canConnect ?? true,
            })),
          };
        if (sql.includes("from pg_class c"))
          return {
            rows: state.relations
              .filter((r) => r.db === database)
              .map((r) => ({
                schema: r.schema,
                name: r.name,
                kind: r.kind,
                owner_can_create: r.ownerCanCreate ?? true,
              })),
          };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
  };
  const admin = {
    users: [
      { name: USER, type: "CLOUD_IAM_SERVICE_ACCOUNT" },
    ] as CloudSqlUserInfo[],
    instance: {
      connectionName: INSTANCE,
      state: "RUNNABLE",
      databaseVersion: "POSTGRES_16",
      ipAddresses: ["10.1.2.3"],
      dnsName: "abc.europe-west1.sql.goog",
    } as CloudSqlInstanceInfo | null,
    deleted: [] as string[],
    async getInstance() {
      return this.instance;
    },
    async listUsers() {
      return this.users;
    },
    async deleteUser(_project: string, _instance: string, name: string) {
      events.push("admin:delete");
      this.deleted.push(name);
      this.users = this.users.filter((u) => u.name !== name);
    },
  };
  return Object.assign({ state, log, connect, admin }, { events }) as Fake & {
    events: string[];
  };
}
const options = (patch: Partial<RetireOptions> = {}): RetireOptions => ({
  instance: INSTANCE,
  user: USER,
  owner: OWNER,
  host: "127.0.0.1",
  maintenanceDatabase: "postgres",
  execute: false,
  keepUser: false,
  ...patch,
});
const mutating = (log: readonly string[]) =>
  log.filter((line) =>
    /: (begin|commit|reassign|drop owned|grant|revoke)/.test(line),
  );

describe("parseInstance and quoteIdent", () => {
  it("splits project and instance, and rejects other shapes", () => {
    expect(parseInstance("proj:eu:db")).toEqual({
      project: "proj",
      instance: "db",
    });
    expect(parseInstance("example.com:proj:eu:db")).toEqual({
      project: "example.com:proj",
      instance: "db",
    });
    expect(parseInstance("proj:db")).toBeUndefined();
    expect(parseInstance("proj:eu:db/../x")).toBeUndefined();
  });
  it("quotes punctuation and doubles quotes", () => {
    expect(quoteIdent(USER)).toBe('"errtraq-bootstrap@proj.iam"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
    expect(() => quoteIdent("")).toThrow();
  });
});

describe("dry run (the default)", () => {
  it("lists the inventory and the statements in order, and changes nothing", async () => {
    const f = fake();
    const result = await retireCloudSqlUser(options(), f);
    expect(result.executed).toBe(false);
    expect(result.plan.refusals).toEqual([]);
    expect(mutating(f.log)).toEqual([]);
    expect(f.admin.deleted).toEqual([]);
    const text = formatRetirement(result);
    expect(text).toContain("dry run: nothing is changed");
    expect(text).toContain("14 owned (pg_class), 1 privilege (pg_default_acl)");
    expect(text).toContain("owns table public.events");
    expect(text).toContain("shared objects: 1 privilege (pg_database)");
    const order = [
      text.indexOf('database "errtraq"'),
      text.indexOf('database "other"'),
    ];
    expect(order[0]).toBeGreaterThan(0);
    expect(order[1]).toBeGreaterThan(order[0] as number);
    expect(text).toContain(
      `REASSIGN OWNED BY "${USER}" TO "${OWNER}"; check that the role owns nothing there`,
    );
    expect(text).toContain(`DROP OWNED BY "${USER}"`);
    expect(text.indexOf("REASSIGN OWNED")).toBeLessThan(
      text.indexOf("DROP OWNED"),
    );
    expect(text).toContain(`Delete the Cloud SQL user "${USER}"`);
    expect(text).toContain("Run again with --execute");
  });
});

describe("--execute", () => {
  it("runs REASSIGN OWNED, the ownership check and DROP OWNED per database in a transaction, verifies, then deletes the user", async () => {
    const f = fake();
    const result = await retireCloudSqlUser(options({ execute: true }), f);
    expect(result).toMatchObject({ executed: true, deletedUser: true });
    expect(mutating(f.log)).toEqual([
      "errtraq: begin",
      `errtraq: reassign owned by "${USER}" to "${OWNER}"`,
      `errtraq: drop owned by "${USER}"`,
      "errtraq: commit",
      "other: begin",
      `other: reassign owned by "${USER}" to "${OWNER}"`,
      `other: drop owned by "${USER}"`,
      "other: commit",
    ]);
    // The ownership check sits between REASSIGN and DROP.
    const errtraq = f.log.filter((line) => line.startsWith("errtraq:"));
    const reassign = errtraq.findIndex((l) => l.includes("reassign"));
    const check = errtraq.findIndex((l) =>
      l.includes("from pg_shdepend where"),
    );
    const drop = errtraq.findIndex((l) => l.includes("drop owned"));
    expect(reassign).toBeLessThan(check);
    expect(check).toBeLessThan(drop);
    // The shared database privilege was cleared by DROP OWNED; nothing remains.
    expect(f.state.deps).toEqual([]);
    // The user deletion is the last event.
    const events = (f as unknown as { events: string[] }).events;
    expect(events[events.length - 1]).toBe("admin:delete");
    expect(f.admin.deleted).toEqual([USER]);
    expect(formatRetirement(result)).toContain("Cloud SQL user is deleted");
  });
  it("uses the maintenance database for shared objects when no database holds a dependency", async () => {
    const f = fake({
      deps: [{ dbid: "0", catalog: "pg_database", kind: "o", n: 1 }],
    });
    await retireCloudSqlUser(options({ execute: true }), f);
    expect(mutating(f.log)).toEqual([
      "postgres: begin",
      `postgres: reassign owned by "${USER}" to "${OWNER}"`,
      `postgres: drop owned by "${USER}"`,
      "postgres: commit",
    ]);
  });
  it("keeps the Cloud SQL user with --keep-user", async () => {
    const f = fake();
    const result = await retireCloudSqlUser(
      options({ execute: true, keepUser: true }),
      f,
    );
    expect(result.deletedUser).toBe(false);
    expect(f.admin.deleted).toEqual([]);
    expect(formatRetirement(result)).toContain("Terraform deletes it");
  });
  it("is idempotent: a role without dependencies only needs the user deletion, and a finished retirement is a no-op", async () => {
    const f = fake({ deps: [] });
    const second = await retireCloudSqlUser(options({ execute: true }), f);
    expect(mutating(f.log)).toEqual([]);
    expect(second.deletedUser).toBe(true);
    f.state.roles.delete(USER);
    const third = await retireCloudSqlUser(options({ execute: true }), f);
    expect(third).toMatchObject({ executed: true, deletedUser: false });
    expect(formatRetirement(third)).toContain("already absent");
  });
  it("stops with a rollback before DROP OWNED when the role still owns something, and deletes nothing", async () => {
    const f = fake({ stuckOwned: new Set(["16384"]) });
    await expect(
      retireCloudSqlUser(options({ execute: true }), f),
    ).rejects.toThrow(/still owns 14 object\(s\) in database "errtraq"/);
    expect(f.log.some((l) => l.includes("drop owned"))).toBe(false);
    expect(f.log.at(-1)).toBe("errtraq: rollback");
    expect(f.state.deps.length).toBe(4);
    expect(f.admin.deleted).toEqual([]);
  });
  it("does not delete the user when a dependency remains after the cleanup", async () => {
    const f = fake({ sticky: new Set(["16385:a"]) });
    await expect(
      retireCloudSqlUser(options({ execute: true }), f),
    ).rejects.toThrow(
      /dependencies remain after the cleanup: database "other"/,
    );
    expect(f.admin.deleted).toEqual([]);
  });
  it("rolls back and reports only the SQLSTATE when a statement fails", async () => {
    const f = fake({
      failOn: { match: /^reassign owned/, code: "42501" },
    });
    const failure = await retireCloudSqlUser(
      options({ execute: true }),
      f,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RetireSqlError);
    const message = (failure as Error).message;
    expect(message).toContain("SQLSTATE 42501");
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain(USER);
    expect(f.log.at(-1)).toBe("errtraq: rollback");
    expect(f.admin.deleted).toEqual([]);
  });
});

describe("refusals (nothing is changed, even with --execute)", () => {
  const cases: [string, (f: Fake) => void, RegExp, Partial<RetireOptions>?][] =
    [
      [
        "a user that is not an IAM name",
        () => {},
        /not a Cloud SQL IAM/,
        { user: "postgres" },
      ],
      ["an owner equal to the user", () => {}, /must differ/, { owner: USER }],
      [
        "an invalid owner name",
        () => {},
        /new owner is not a valid role/,
        { owner: "a b" },
      ],
      [
        "a malformed instance",
        () => {},
        /not <project>:<region>:<instance>/,
        { instance: "x" },
      ],
      [
        "a missing instance",
        (f) => (f.admin.instance = null),
        /does not exist/,
      ],
      [
        "an instance with another connection name",
        (f) => {
          if (f.admin.instance) f.admin.instance.connectionName = "p:r:other";
        },
        /connection name differs/,
      ],
      [
        "a stopped instance",
        (f) => {
          if (f.admin.instance) f.admin.instance.state = "STOPPED";
        },
        /not runnable \(state STOPPED\)/,
      ],
      [
        "a MySQL instance",
        (f) => {
          if (f.admin.instance) f.admin.instance.databaseVersion = "MYSQL_8_0";
        },
        /not PostgreSQL/,
      ],
      [
        "a host that is not the instance's",
        () => {},
        /neither an address nor the DNS name/,
        { host: "10.9.9.9" },
      ],
      [
        "a built-in Cloud SQL user",
        (f) => (f.admin.users = [{ name: USER, type: "BUILT_IN" }]),
        /not an IAM user/,
      ],
      [
        "a role that is not a Cloud SQL user",
        (f) => (f.admin.users = []),
        /not among the Cloud SQL users/,
      ],
      [
        "a Cloud SQL user whose role is absent (wrong server)",
        (f) => f.state.roles.delete(USER),
        /role is absent on the connected server/,
      ],
      [
        "a superuser role",
        (f) => f.state.roles.set(USER, { oid: "16500", super: true }),
        /superuser or has replication/,
      ],
      [
        "a missing new owner",
        (f) => f.state.roles.delete(OWNER),
        /new owner role does not exist/,
      ],
      [
        "an administrator without the privileges of the user",
        (f) => f.state.usage.delete(USER),
        /holds no privileges of the retiring user/,
      ],
      [
        "an administrator without the privileges of the owner",
        (f) => f.state.usage.delete(OWNER),
        /holds no privileges of the new owner/,
      ],
      ["open sessions", (f) => (f.state.sessions = 2), /2 open session\(s\)/],
      ["a read replica", (f) => (f.state.replica = true), /read replica/],
      [
        "being connected as the retiring user",
        (f) => (f.state.adminUser = USER),
        /connected as the user it retires/,
      ],
      [
        "a database the administrator cannot connect to",
        (f) => {
          const other = f.state.databases.find((d) => d.name === "other");
          if (other) other.canConnect = false;
        },
        /dependencies in database "other", which the administrator cannot connect to/,
      ],
      [
        "a dependency in an unknown database",
        (f) =>
          f.state.deps.push({
            dbid: "99999",
            catalog: "pg_class",
            kind: "a",
            n: 1,
          }),
        /unknown database \(oid 99999\)/,
      ],
      [
        "a new owner that cannot create in the schema",
        (f) => {
          const [first] = f.state.relations;
          if (first) first.ownerCanCreate = false;
        },
        /no CREATE on schema "public" of "errtraq"/,
      ],
    ];
  it.each(cases)("%s", async (_name, setup, reason, patch) => {
    const f = fake();
    setup(f);
    const result = await retireCloudSqlUser(
      options({ execute: true, ...patch }),
      f,
    );
    expect(result.executed).toBe(false);
    expect(result.plan.refusals.join("\n")).toMatch(reason);
    expect(mutating(f.log)).toEqual([]);
    expect(f.admin.deleted).toEqual([]);
    expect(formatRetirement(result)).toContain("Refused, nothing was changed");
  });
  it("accepts the instance's own address and DNS name as the host", async () => {
    for (const host of ["10.1.2.3", "abc.europe-west1.sql.goog"]) {
      const plan = await planRetirement(options({ host }), fake());
      expect(plan.refusals).toEqual([]);
    }
  });
  it("does not require the administrator to be a member when it is a superuser", async () => {
    const f = fake({ adminSuper: true, usage: new Set() });
    expect((await planRetirement(options(), f)).refusals).toEqual([]);
  });
  it("treats a role that is absent everywhere as a no-op", async () => {
    const f = fake();
    f.state.roles.delete(USER);
    f.admin.users = [];
    const plan = await planRetirement(options(), f);
    expect(plan.refusals).toEqual([]);
    expect(plan.steps).toEqual(["The Cloud SQL user is already gone"]);
  });
});

describe("secrets", () => {
  it("never puts the administrator password or a driver message in an error or the report", async () => {
    const connectFailure = fake({ failConnectTo: "postgres" });
    const error = (await retireCloudSqlUser(options(), connectFailure).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(RetireSqlError);
    expect(error.message).toBe(
      'Database step failed: connect to "postgres" (SQLSTATE 28P01)',
    );
    const f = fake();
    const text = formatRetirement(await retireCloudSqlUser(options(), f));
    expect(text).not.toContain(PASSWORD);
    expect(RetireRefused.name).toBe("RetireRefused");
  });
});
