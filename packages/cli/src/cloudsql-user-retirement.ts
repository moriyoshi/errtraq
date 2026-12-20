import type { CloudSqlAdmin } from "./cloudsql-admin.js";

/** One PostgreSQL connection to a named database of the instance; tests inject a fake. */
export interface SqlSession {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}
/** Opens a session on one database as the instance administrator (never as the retiring user). */
export type SqlConnect = (database: string) => Promise<SqlSession>;

export interface RetireOptions {
  /** `<project>:<region>:<instance>` (a domain-scoped project adds a leading segment). */
  instance: string;
  /** The IAM database user to retire, for example `errtraq-api@proj.iam`. */
  user: string;
  /** The stable role that takes over what the user owns. Never defaulted. */
  owner: string;
  /** Where the administrator connects; verified against the instance when it is not loopback. */
  host: string;
  /** The database the administrator connects to for the cluster-wide inventory. */
  maintenanceDatabase: string;
  /** Apply the plan. Without it nothing is changed. */
  execute: boolean;
  /** Leave the Cloud SQL user to Terraform instead of deleting it at the end. */
  keepUser: boolean;
}
export interface RetireDeps {
  admin: CloudSqlAdmin;
  connect: SqlConnect;
}

/** The catalog dependencies the retiring role has, as `pg_shdepend` records them. */
export interface RoleDependency {
  /** The database the dependent object lives in; `null` for a shared object (a database, a tablespace). */
  database: string | null;
  /** The catalog of the dependent object, for example `pg_class` (tables) or `pg_default_acl`. */
  catalog: string;
  /** `o` ownership, `a` privilege, `r` row policy, `i` initial extension privilege. */
  kind: string;
  count: number;
}
export interface OwnedRelation {
  schema: string;
  name: string;
  kind: string;
}
export interface TargetDatabase {
  database: string;
  dependencies: RoleDependency[];
  relations: OwnedRelation[];
}
export interface RetirementPlan {
  options: RetireOptions;
  userType: string | undefined;
  adminUser: string | undefined;
  /** The role exists on the connected server. */
  roleExists: boolean;
  /** The user exists in the Cloud SQL Admin API. */
  userInApi: boolean;
  activeSessions: number;
  shared: RoleDependency[];
  targets: TargetDatabase[];
  notes: string[];
  /** Everything the command cannot prove safe. Empty means the plan may run. */
  refusals: string[];
  /** What a confirmed run does, in order. */
  steps: string[];
}
export interface RetirementResult {
  plan: RetirementPlan;
  executed: boolean;
  deletedUser: boolean;
}

/** Refused before changing anything, or stopped before the next irreversible step. */
export class RetireRefused extends Error {
  override name = "RetireRefused";
  constructor(readonly reasons: readonly string[]) {
    super(`Refused: ${reasons.join("; ")}`);
  }
}
/** A failed database step. The message carries the step and the SQLSTATE only: a driver message can name hosts and users. */
export class RetireSqlError extends Error {
  override name = "RetireSqlError";
  constructor(
    readonly step: string,
    readonly code?: string,
  ) {
    super(`Database step failed: ${step}${code ? ` (SQLSTATE ${code})` : ""}`);
  }
}

/** Double-quote an identifier (IAM user names contain `@` and dots). */
export function quoteIdent(name: string): string {
  if (!name || name.includes("\0")) throw new Error("Invalid identifier");
  return `"${name.replaceAll('"', '""')}"`;
}
const IAM_USER = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9.-]+\.iam$/;
const OWNER_ROLE = /^[A-Za-z_][A-Za-z0-9_.@-]{0,62}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export const isLoopback = (host: string): boolean =>
  LOOPBACK.has(host.toLowerCase());

/** Split an instance connection name into the Admin API project and the instance id. */
export function parseInstance(
  connectionName: string,
): { project: string; instance: string } | undefined {
  const parts = connectionName.split(":");
  if (
    (parts.length !== 3 && parts.length !== 4) ||
    !parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(part))
  )
    return undefined;
  return {
    project: parts.slice(0, -2).join(":"),
    instance: parts[parts.length - 1] as string,
  };
}

const sqlState = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
    ? code
    : undefined;
};
async function guarded<T>(step: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RetireSqlError || error instanceof RetireRefused)
      throw error;
    throw new RetireSqlError(step, sqlState(error));
  }
}
async function withSession<T>(
  connect: SqlConnect,
  database: string,
  step: string,
  run: (session: SqlSession) => Promise<T>,
): Promise<T> {
  const session = await guarded(`connect to ${quoteIdent(database)}`, () =>
    connect(database),
  );
  try {
    return await guarded(step, () => run(session));
  } finally {
    await session.end().catch(() => undefined);
  }
}

const ROLE = `select oid::text as oid, rolsuper, rolreplication from pg_roles where rolname = $1`;
const SERVER = `select current_user as admin, pg_is_in_recovery() as replica, coalesce((select rolsuper from pg_roles where rolname = current_user), false) as admin_super`;
const USAGE = `select pg_has_role(current_user, $1::name, 'USAGE') as ok`;
const SESSIONS = `select count(*)::int as n from pg_stat_activity where usename = $1`;
const DATABASES = `select oid::text as oid, datname, datallowconn, has_database_privilege(datname, 'CONNECT') as can_connect from pg_database`;
const DEPENDENCIES = `select d.dbid::text as dbid, d.classid::regclass::text as catalog, d.deptype::text as kind, count(*)::int as n from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = $1::oid group by 1, 2, 3 order by 1, 2, 3`;
const RELATIONS = `select n.nspname as schema, c.relname as name, c.relkind::text as kind, has_schema_privilege($2::name, n.oid, 'CREATE') as owner_can_create from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relowner = $1::oid and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema' order by 1, 2`;
const OWNED_HERE = `select count(*)::int as n from pg_shdepend where refclassid = 'pg_authid'::regclass and refobjid = $1::oid and deptype = 'o' and dbid = (select oid from pg_database where datname = current_database())`;

const text = (value: unknown): string => String(value ?? "");

/** The cluster-wide dependencies of a role, grouped by database name. */
async function readDependencies(
  session: SqlSession,
  oid: string,
  names: ReadonlyMap<string, string>,
): Promise<{ dependencies: RoleDependency[]; unknownDatabases: string[] }> {
  const rows = (await session.query(DEPENDENCIES, [oid])).rows;
  const unknownDatabases: string[] = [];
  const dependencies = rows.map((row) => {
    const dbid = text(row.dbid);
    const database = dbid === "0" ? null : (names.get(dbid) ?? null);
    if (dbid !== "0" && database === null) unknownDatabases.push(dbid);
    return {
      database,
      catalog: text(row.catalog),
      kind: text(row.kind),
      count: Number(row.n),
    };
  });
  return { dependencies, unknownDatabases };
}

/**
 * Inventory and checks, read-only. Everything the command cannot prove safe becomes a refusal;
 * nothing is changed here.
 */
export async function planRetirement(
  options: RetireOptions,
  deps: RetireDeps,
): Promise<RetirementPlan> {
  const plan: RetirementPlan = {
    options,
    userType: undefined,
    adminUser: undefined,
    roleExists: false,
    userInApi: false,
    activeSessions: 0,
    shared: [],
    targets: [],
    notes: [],
    refusals: [],
    steps: [],
  };
  const refuse = (reason: string) => plan.refusals.push(reason);
  const target = parseInstance(options.instance);
  if (!target) refuse("the instance is not <project>:<region>:<instance>");
  if (!IAM_USER.test(options.user))
    refuse(
      "the user is not a Cloud SQL IAM database user name (<name>@<project>.iam)",
    );
  if (!OWNER_ROLE.test(options.owner))
    refuse("the new owner is not a valid role name");
  if (options.owner === options.user)
    refuse("the new owner must differ from the retiring user");
  if (!target || plan.refusals.length) return plan;

  const instance = await deps.admin.getInstance(
    target.project,
    target.instance,
  );
  if (!instance) {
    refuse("the Cloud SQL instance does not exist");
    return plan;
  }
  if (instance.connectionName !== options.instance)
    refuse("the instance's connection name differs from --instance");
  if (instance.state !== "RUNNABLE")
    refuse(
      `the instance is not runnable (state ${instance.state ?? "unknown"})`,
    );
  if (!instance.databaseVersion?.startsWith("POSTGRES_"))
    refuse("the instance is not PostgreSQL");
  if (isLoopback(options.host))
    plan.notes.push(
      "The host is loopback (assumed to be a Cloud SQL Auth Proxy for this instance): the connected server is checked by the retiring role existing on it",
    );
  else if (
    options.host !== instance.dnsName &&
    !instance.ipAddresses.includes(options.host)
  )
    refuse(
      "the host is neither an address nor the DNS name of the instance (connect through the Auth Proxy or the instance's own address)",
    );

  const apiUser = (
    await deps.admin.listUsers(target.project, target.instance)
  ).find((user) => user.name === options.user);
  plan.userInApi = apiUser !== undefined;
  plan.userType = apiUser?.type;
  if (apiUser && !apiUser.type?.startsWith("CLOUD_IAM"))
    refuse("the Cloud SQL user is not an IAM user (a built-in user)");

  const maintenance = options.maintenanceDatabase;
  let oid = "";
  await withSession(deps.connect, maintenance, "inventory", async (session) => {
    const server = (await session.query(SERVER)).rows[0] ?? {};
    plan.adminUser = text(server.admin) || undefined;
    if (server.replica === true)
      refuse("the connected server is a read replica");
    if (plan.adminUser === options.user)
      refuse("the command is connected as the user it retires");
    const role = (await session.query(ROLE, [options.user])).rows[0];
    plan.roleExists = role !== undefined;
    if (!role) {
      if (apiUser)
        refuse(
          "the Cloud SQL user exists but its role is absent on the connected server (wrong host or instance)",
        );
      return;
    }
    if (!apiUser)
      refuse(
        "the role exists on the server but not among the Cloud SQL users, so it is not provably an IAM user of this instance",
      );
    if (role.rolsuper === true || role.rolreplication === true)
      refuse("the role is a superuser or has replication");
    oid = text(role.oid);
    const owner = (await session.query(ROLE, [options.owner])).rows[0];
    if (!owner) refuse("the new owner role does not exist on the server");
    if (server.admin_super !== true)
      for (const [name, label, present] of [
        [options.user, "the retiring user", true],
        [options.owner, "the new owner", owner !== undefined],
      ] as const)
        if (
          present &&
          (await session.query(USAGE, [name])).rows[0]?.ok !== true
        )
          refuse(
            `the administrator holds no privileges of ${label} (REASSIGN OWNED and DROP OWNED need them; grant the membership yourself, then run again)`,
          );
    plan.activeSessions = Number(
      (await session.query(SESSIONS, [options.user])).rows[0]?.n ?? 0,
    );
    if (plan.activeSessions > 0)
      refuse(
        `the user has ${plan.activeSessions} open session(s): stop the functions and migrations that use it first`,
      );

    const names = new Map<string, string>();
    const unreachable = new Set<string>();
    for (const row of (await session.query(DATABASES)).rows) {
      names.set(text(row.oid), text(row.datname));
      if (
        row.datallowconn !== true ||
        row.can_connect !== true ||
        text(row.datname) === "cloudsqladmin"
      )
        unreachable.add(text(row.datname));
    }
    const { dependencies, unknownDatabases } = await readDependencies(
      session,
      oid,
      names,
    );
    for (const dbid of unknownDatabases)
      refuse(`the role depends on an unknown database (oid ${dbid})`);
    plan.shared = dependencies.filter((d) => d.database === null);
    const byDatabase = new Map<string, RoleDependency[]>();
    for (const dependency of dependencies)
      if (dependency.database !== null)
        byDatabase.set(dependency.database, [
          ...(byDatabase.get(dependency.database) ?? []),
          dependency,
        ]);
    // Shared objects (database ownership and privileges) are handled from any database.
    // The first target database runs them; the maintenance database serves when there is none.
    if (plan.shared.length && !byDatabase.size) byDatabase.set(maintenance, []);
    for (const database of [...byDatabase.keys()].sort())
      if (unreachable.has(database))
        refuse(
          `the role has dependencies in database ${quoteIdent(database)}, which the administrator cannot connect to`,
        );
      else
        plan.targets.push({
          database,
          dependencies: byDatabase.get(database) ?? [],
          relations: [],
        });
  });
  if (plan.refusals.length || !plan.roleExists) return finish(plan, options);

  for (const targetDatabase of plan.targets) {
    await withSession(
      deps.connect,
      targetDatabase.database,
      `inventory of ${quoteIdent(targetDatabase.database)}`,
      async (session) => {
        const owned = await session.query(RELATIONS, [oid, options.owner]);
        for (const row of owned.rows) {
          targetDatabase.relations.push({
            schema: text(row.schema),
            name: text(row.name),
            kind: text(row.kind),
          });
          if (row.owner_can_create !== true)
            refuse(
              `the new owner has no CREATE on schema ${quoteIdent(text(row.schema))} of ${quoteIdent(targetDatabase.database)}, which REASSIGN OWNED needs to move ${quoteIdent(text(row.name))}`,
            );
        }
      },
    );
  }
  return finish(plan, options);
}
async function roleOid(session: SqlSession, user: string): Promise<string> {
  return text((await session.query(ROLE, [user])).rows[0]?.oid);
}

function finish(plan: RetirementPlan, options: RetireOptions): RetirementPlan {
  if (plan.refusals.length) return plan;
  const user = quoteIdent(options.user);
  const owner = quoteIdent(options.owner);
  for (const target of plan.targets)
    plan.steps.push(
      `In database ${quoteIdent(target.database)}, in one transaction: REASSIGN OWNED BY ${user} TO ${owner}; check that the role owns nothing there (roll back if it does); DROP OWNED BY ${user} (revokes the remaining grants and default privileges; drops nothing)`,
    );
  if (plan.roleExists)
    plan.steps.push(
      "Verify that no database holds any dependency on the role and that it has no open session",
    );
  plan.steps.push(
    plan.userInApi && !options.keepUser
      ? `Delete the Cloud SQL user ${user} through the Admin API`
      : plan.userInApi
        ? "Keep the Cloud SQL user: Terraform deletes it on the next apply (--keep-user)"
        : "The Cloud SQL user is already gone",
  );
  return plan;
}

const describe = (dependencies: readonly RoleDependency[]): string =>
  dependencies
    .map((d) => `${d.count} ${KIND[d.kind] ?? d.kind} (${d.catalog})`)
    .join(", ");
const KIND: Record<string, string> = {
  o: "owned",
  a: "privilege",
  r: "policy",
  i: "initial privilege",
};
const RELATION_KIND: Record<string, string> = {
  r: "table",
  p: "partitioned table",
  v: "view",
  m: "materialized view",
  S: "sequence",
  f: "foreign table",
};

export function formatRetirement(result: RetirementResult): string {
  const { plan } = result;
  const { options } = plan;
  const lines = [
    result.executed
      ? "Cloud SQL IAM user retirement"
      : "Cloud SQL IAM user retirement (dry run: nothing is changed)",
    `Instance: ${options.instance}`,
    `User: ${options.user}${plan.userType ? ` (${plan.userType})` : ""}`,
    `New owner: ${options.owner}`,
    `Administrator: ${plan.adminUser ?? "not connected"} at ${options.host}`,
  ];
  for (const note of plan.notes) lines.push(`Note: ${note}`);
  if (plan.roleExists) {
    lines.push("Inventory:");
    if (!plan.shared.length && !plan.targets.length)
      lines.push("  the role has no ownership or privilege in any database");
    if (plan.shared.length)
      lines.push(`  shared objects: ${describe(plan.shared)}`);
    for (const target of plan.targets) {
      if (target.dependencies.length)
        lines.push(
          `  database ${target.database}: ${describe(target.dependencies)}`,
        );
      for (const relation of target.relations.slice(0, 20))
        lines.push(
          `    owns ${RELATION_KIND[relation.kind] ?? relation.kind} ${relation.schema}.${relation.name}`,
        );
      if (target.relations.length > 20)
        lines.push(`    ... and ${target.relations.length - 20} more`);
    }
  } else if (!plan.refusals.length)
    lines.push("The role is already absent from the server.");
  if (plan.refusals.length) {
    lines.push("Refused, nothing was changed:");
    for (const reason of plan.refusals) lines.push(`  - ${reason}`);
    return lines.join("\n");
  }
  lines.push(result.executed ? "Done:" : "Plan:");
  plan.steps.forEach((step, index) => {
    lines.push(`  ${index + 1}. ${step}`);
  });
  if (!result.executed)
    lines.push(
      "Nothing changed. Run again with --execute to apply the plan (every step is idempotent).",
    );
  else if (result.deletedUser)
    lines.push(
      "The Cloud SQL user is deleted; apply the Terraform change now.",
    );
  else
    lines.push(
      "The role holds no dependency now; apply the Terraform change to remove the user.",
    );
  return lines.join("\n");
}

/**
 * Retire a Cloud SQL IAM database user: the cleanup `.agents-docs/LTM/CLOUDSQL_USER_REMOVAL.md` (option 1) asks
 * for before Terraform may delete it. Plans first (read-only) and refuses on anything it cannot
 * prove safe; with `execute`, per database in one transaction `REASSIGN OWNED BY user TO owner`,
 * a check that nothing is owned any more, then `DROP OWNED BY user` (which can therefore drop
 * nothing), then a cluster-wide verification, and only then the Admin API user deletion.
 */
export async function retireCloudSqlUser(
  options: RetireOptions,
  deps: RetireDeps,
): Promise<RetirementResult> {
  const plan = await planRetirement(options, deps);
  if (plan.refusals.length || !options.execute)
    return { plan, executed: false, deletedUser: false };
  const user = quoteIdent(options.user);
  const owner = quoteIdent(options.owner);
  for (const target of plan.targets)
    await withSession(
      deps.connect,
      target.database,
      `retire in ${quoteIdent(target.database)}`,
      async (session) => {
        await session.query("begin");
        try {
          await session.query(`reassign owned by ${user} to ${owner}`);
          const oid = await roleOid(session, options.user);
          const left = Number(
            (await session.query(OWNED_HERE, [oid])).rows[0]?.n ?? 0,
          );
          if (left > 0)
            throw new RetireRefused([
              `the role still owns ${left} object(s) in database ${quoteIdent(target.database)} after REASSIGN OWNED (rolled back; DROP OWNED would drop them)`,
            ]);
          await session.query(`drop owned by ${user}`);
          await session.query("commit");
        } catch (error) {
          await session.query("rollback").catch(() => undefined);
          throw error;
        }
      },
    );
  if (plan.roleExists) await verifyClean(options, deps);
  let deletedUser = false;
  if (plan.userInApi && !options.keepUser) {
    // parseInstance succeeded during planning, or there would be a refusal.
    const target = parseInstance(options.instance) as {
      project: string;
      instance: string;
    };
    await deps.admin.deleteUser(target.project, target.instance, options.user);
    deletedUser = true;
  }
  return { plan, executed: true, deletedUser };
}

/** After the cleanup: no dependency in any database, no open session. */
async function verifyClean(
  options: RetireOptions,
  deps: RetireDeps,
): Promise<void> {
  await withSession(
    deps.connect,
    options.maintenanceDatabase,
    "verification",
    async (session) => {
      const role = (await session.query(ROLE, [options.user])).rows[0];
      if (!role) return;
      const names = new Map(
        (await session.query(DATABASES)).rows.map((row) => [
          text(row.oid),
          text(row.datname),
        ]),
      );
      const { dependencies } = await readDependencies(
        session,
        text(role.oid),
        names,
      );
      const sessions = Number(
        (await session.query(SESSIONS, [options.user])).rows[0]?.n ?? 0,
      );
      const reasons: string[] = [];
      if (dependencies.length)
        reasons.push(
          `dependencies remain after the cleanup: ${dependencies
            .map(
              (d) =>
                `${d.database === null ? "shared" : `database ${quoteIdent(d.database)}`} ${describe([d])}`,
            )
            .join("; ")}; the Cloud SQL user was not deleted`,
        );
      if (sessions > 0)
        reasons.push(
          `the user has ${sessions} open session(s); the Cloud SQL user was not deleted`,
        );
      if (reasons.length) throw new RetireRefused(reasons);
    },
  );
}
