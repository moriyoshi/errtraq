import { UnsupportedSchemaVersionError } from "@moriyoshi/errtraq-core";
import { type Kysely, sql } from "kysely";
import { createIndexIfAbsent, type SqlStoreDialect } from "./dialect.js";

export type SqlDatabase = Kysely<
  Record<string, Record<string, string | number | null>>
>;

export const LATEST_VERSION = 13;

/**
 * Check, without changing anything, that the schema is exactly at this code's version. For a
 * connection that cannot take part in a migration (no session-scoped lock is safe through a
 * transaction-mode pooler): a schema that is behind, ahead or missing is reported as an error
 * naming the versions, never repaired.
 */
export async function assertSchemaCurrent(db: SqlDatabase): Promise<void> {
  let found = 0;
  try {
    const latest = await db
      .selectFrom("schema_version")
      .select("version")
      .orderBy("version", "desc")
      .executeTakeFirst();
    found = Number(latest?.version ?? 0);
  } catch {
    // No version table: the database has not been migrated (or cannot be read).
  }
  if (found > LATEST_VERSION)
    throw new UnsupportedSchemaVersionError(
      `Unsupported schema version ${found}`,
    );
  if (found < LATEST_VERSION)
    throw new Error(
      `The database schema is at version ${found} and this code needs version ${LATEST_VERSION}: migrate it over a direct connection (see the Hyperdrive page of the documentation)`,
    );
}

/** Apply numbered migrations transactionally; reject databases newer than this code. */
export async function migrate(
  db: SqlDatabase,
  dialect: SqlStoreDialect,
): Promise<void> {
  if (dialect.kind === "postgres") {
    await db.transaction().execute(async (trx) => {
      await dialect.lock(trx, "errtraq:schema");
      await migrateLocked(trx, dialect, true);
      await sql`create statistics if not exists events_issue_dependencies (dependencies) on project_id, issue_id from events`.execute(
        trx,
      );
      await sql`create statistics if not exists bundles_scope_dependencies (dependencies) on project_id, scope from bundles`.execute(
        trx,
      );
    });
    return;
  }
  if (dialect.withMigrationLock) {
    await dialect.withMigrationLock(db, (conn) =>
      migrateLocked(conn, dialect, false),
    );
    return;
  }
  await migrateLocked(db, dialect, false);
}

async function migrateLocked(
  db: SqlDatabase,
  dialect: SqlStoreDialect,
  locked: boolean,
): Promise<void> {
  await db.schema
    .createTable("schema_version")
    .ifNotExists()
    .addColumn("version", "integer", (c) => c.primaryKey())
    .execute();
  const latest = await db
    .selectFrom("schema_version")
    .select("version")
    .orderBy("version", "desc")
    .executeTakeFirst();
  if (Number(latest?.version ?? 0) > LATEST_VERSION)
    throw new UnsupportedSchemaVersionError(
      `Unsupported schema version ${String(latest?.version)}`,
    );
  const steps = [
    { version: 1, run: (db: SqlDatabase) => createInitialSchema(db, dialect) },
    { version: 2, run: (db: SqlDatabase) => upgradeIndexes(db, dialect) },
    {
      version: 3,
      run: async (db: SqlDatabase) => {
        await dialect.createIndex(db, "issues_global_id", "issues", [
          "issue_id",
        ]);
      },
    },
    {
      version: 4,
      run: async (db: SqlDatabase) => {
        const rows = await db
          .selectFrom("bundles")
          .select(["pk", "data"])
          .execute();
        for (const row of rows) {
          const bundle = JSON.parse(String(row.data)) as Record<
            string,
            unknown
          >;
          if (!bundle.state) {
            const ids = Array.isArray(bundle.debugIds) ? bundle.debugIds : [];
            bundle.state = "active";
            bundle.manifest = {
              blobKey: bundle.blobKey,
              digest: "legacy",
              debugIdCount: ids.length,
            };
            delete bundle.debugIds;
            await db
              .updateTable("bundles")
              .set({ state: "active", data: JSON.stringify(bundle) })
              .where("pk", "=", row.pk)
              .execute();
          }
        }
        await dialect.createIndex(
          db,
          "bundle_debug_owner_unique",
          "bundle_debug_ids",
          ["project_id", "debug_id"],
          true,
        );
        await dialect.createIndex(db, "bundle_pending", "bundles", [
          "project_id",
          "state",
          "pk",
        ]);
      },
    },
    {
      version: 5,
      // Token listing is per organization: backfill the (previously unused) scope column
      // from each stored token, then index it. Tokens issued earlier stay listable.
      run: async (db: SqlDatabase) => {
        const rows = await db
          .selectFrom("tokens")
          .select(["pk", "data"])
          .execute();
        for (const row of rows) {
          const token = JSON.parse(String(row.data)) as { orgId?: string };
          if (typeof token.orgId === "string")
            await db
              .updateTable("tokens")
              .set({ scope: token.orgId })
              .where("pk", "=", row.pk)
              .execute();
        }
        await dialect.createIndex(db, "tokens_org", "tokens", ["scope", "pk"]);
      },
    },
    {
      version: 6,
      // UI-d: per-issue hourly counts and allow-listed tag facets, written by the record
      // transaction. Counters start at zero for issues that existed before this version.
      run: (db: SqlDatabase) => createStatsSchema(db, dialect),
    },
    {
      version: 7,
      // AUTH-a: the API accepts JWTs only, so the opaque API token table (and its indexes) go.
      // Stored hashes could not be used for anything else; existing tokens stop working.
      run: async (db: SqlDatabase) => {
        await db.schema.dropTable("tokens").ifExists().execute();
      },
    },
    {
      version: 8,
      // M4k2: the per-day subject index manifest reference, compare-and-set on `version`.
      run: (db: SqlDatabase) => createSubjectManifestSchema(db, dialect),
    },
    {
      version: 9,
      // The durable KV facet (`store.kv`): erasure suppression, the project id counter, ...
      run: (db: SqlDatabase) => createKvSchema(db, dialect),
    },
    {
      version: 10,
      // `ProjectRepo.put(project, { expectedVersion })` compares the project row's `version` column,
      // which now mirrors `alertRulesVersion`: backfill it from each stored project (rows written
      // before this read as 0 even when the rules were edited).
      run: async (db: SqlDatabase) => {
        const rows = await db
          .selectFrom("projects")
          .select(["pk", "data"])
          .execute();
        for (const row of rows) {
          const project = JSON.parse(String(row.data)) as {
            alertRulesVersion?: number;
          };
          await db
            .updateTable("projects")
            .set({ version: project.alertRulesVersion ?? 0 })
            .where("pk", "=", row.pk)
            .execute();
        }
      },
    },
    {
      version: 11,
      // Issue free-text search: an engine with a text index (MySQL FULLTEXT) adds its column and
      // index; every other engine has none and this step changes nothing (its `textSearch`
      // capability stays false). Cloudflare D1 runs the same step in d1/migrate.ts.
      run: async (db: SqlDatabase) => {
        await dialect.textSearch?.createIndex(db);
      },
    },
    {
      version: 12,
      // The event user columns served only `EventRepo.deleteBySubject`, which is gone; they kept
      // raw user data whatever the subject storage mode. Cloudflare D1 runs it in d1/migrate.ts.
      run: (db: SqlDatabase) => dropEventUserColumns(db, dialect),
    },
    {
      version: 13,
      // Project purge deletes the subject manifest references by project: index them. Cloudflare D1
      // runs it in d1/migrate.ts.
      run: (db: SqlDatabase) => createSubjectManifestProjectIndex(db, dialect),
    },
  ];
  for (const step of steps) {
    const run = async (trx: SqlDatabase) => {
      const current = await trx
        .selectFrom("schema_version")
        .select("version")
        .orderBy("version", "desc")
        .executeTakeFirst();
      const version = Number(current?.version ?? 0);
      if (version > LATEST_VERSION)
        throw new UnsupportedSchemaVersionError(
          `Unsupported schema version ${version}`,
        );
      if (version >= step.version) return;
      await step.run(trx);
      await dialect.insertIfAbsent(
        trx,
        "schema_version",
        { version: step.version },
        "version",
      );
    };
    if (locked) await run(db);
    else await db.transaction().execute(run);
  }
}

/** The original version-one schema is kept intact for existing installations. */
export async function createInitialSchema(
  db: SqlDatabase,
  dialect?: SqlStoreDialect,
): Promise<void> {
  const keyType = dialect?.keyType ?? "text";
  const jsonType = dialect?.jsonType ?? "text";
  const integerType = dialect?.integerType ?? "integer";
  for (const table of [
    "orgs",
    "projects",
    "keys",
    "tokens",
    "releases",
    "bundles",
    "archive_states",
    "erasures",
  ]) {
    await db.schema
      .createTable(table)
      .ifNotExists()
      .addColumn("pk", keyType, (c) => c.primaryKey())
      .addColumn("project_id", keyType)
      .addColumn("lookup", keyType)
      .addColumn("scope", keyType)
      .addColumn("version", integerType)
      .addColumn("state", keyType)
      .addColumn("data", jsonType, (c) => c.notNull())
      .execute();
  }
  await db.schema
    .createTable("issues")
    .ifNotExists()
    .addColumn("pk", keyType, (c) => c.primaryKey())
    .addColumn("project_id", keyType, (c) => c.notNull())
    .addColumn("issue_id", keyType, (c) => c.notNull())
    .addColumn("fingerprint", keyType, (c) => c.notNull())
    .addColumn("status", keyType, (c) => c.notNull())
    .addColumn("first_seen", keyType, (c) => c.notNull())
    .addColumn("last_seen", keyType, (c) => c.notNull())
    .addColumn("count", integerType, (c) => c.notNull())
    .addColumn("data", jsonType, (c) => c.notNull())
    .execute();
  await db.schema
    .createTable("events")
    .ifNotExists()
    .addColumn("pk", keyType, (c) => c.primaryKey())
    .addColumn("project_id", keyType, (c) => c.notNull())
    .addColumn("event_id", keyType, (c) => c.notNull())
    .addColumn("issue_id", keyType, (c) => c.notNull())
    .addColumn("received_at", keyType, (c) => c.notNull())
    .addColumn("user_id", keyType)
    .addColumn("user_email", keyType)
    .addColumn("user_name", keyType)
    .addColumn("user_ip", keyType)
    .addColumn("level", keyType)
    .addColumn("release", keyType)
    .addColumn("environment", keyType)
    .addColumn("tags", jsonType)
    .addColumn("data", jsonType, (c) => c.notNull())
    .execute();
  await db.schema
    .createTable("bundle_debug_ids")
    .ifNotExists()
    .addColumn("project_id", keyType, (c) => c.notNull())
    .addColumn("debug_id", keyType, (c) => c.notNull())
    .addColumn("bundle_pk", keyType, (c) => c.notNull())
    .addPrimaryKeyConstraint("bundle_debug_pk", [
      "project_id",
      "debug_id",
      "bundle_pk",
    ])
    .execute();
  const indexes: Array<[string, string, string[]]> = [
    ["org_slug", "orgs", ["lookup"]],
    ["project_slug", "projects", ["scope", "lookup"]],
    ["project_list", "projects", ["pk"]],
    ["keys_project", "keys", ["project_id"]],
    ["keys_public", "keys", ["lookup"]],
    ["token_hash", "tokens", ["lookup"]],
    ["release_version", "releases", ["project_id", "lookup"]],
    ["release_list", "releases", ["project_id", "pk"]],
    ["bundle_list", "bundles", ["project_id", "scope", "pk"]],
    ["bundle_debug_bundle", "bundle_debug_ids", ["bundle_pk"]],
    ["erasures_state", "erasures", ["state", "pk"]],
    ["erasures_project", "erasures", ["project_id", "state", "pk"]],
    ["issues_lookup", "issues", ["project_id", "issue_id"]],
    ["issues_fingerprint", "issues", ["project_id", "fingerprint"]],
    ...["first_seen", "last_seen", "count"].flatMap(
      (column): Array<[string, string, string[]]> => [
        [`issues_${column}`, "issues", ["project_id", column, "issue_id"]],
        [
          `issues_status_${column}`,
          "issues",
          ["project_id", "status", column, "issue_id"],
        ],
      ],
    ),
    [
      "events_issue",
      "events",
      ["project_id", "issue_id", "received_at", "event_id"],
    ],
    ["events_scan", "events", ["project_id", "received_at", "event_id"]],
    ["events_id", "events", ["project_id", "event_id"]],
    ...["user_id", "user_email", "user_name", "user_ip"].map(
      (column): [string, string, string[]] => [
        `events_${column}`,
        "events",
        ["project_id", column, "received_at", "event_id"],
      ],
    ),
  ];
  for (const [name, table, columns] of indexes)
    await (dialect?.createIndex ?? createIndexIfAbsent)(
      db,
      name,
      table,
      columns,
    );
}

export const EVENT_USER_COLUMNS = [
  "user_id",
  "user_email",
  "user_name",
  "user_ip",
] as const;

/** Version 12: drop the event user columns and their indexes (indexes first, for MySQL and SQLite). */
export async function dropEventUserColumns(
  db: SqlDatabase,
  dialect?: SqlStoreDialect,
): Promise<void> {
  for (const column of EVENT_USER_COLUMNS) {
    if (dialect?.dropIndex)
      await dialect.dropIndex(db, `events_${column}`, "events");
    else await db.schema.dropIndex(`events_${column}`).ifExists().execute();
  }
  // MySQL commits each DDL statement on its own, so an interrupted step resumes past the columns
  // already gone. D1 records the statements into one atomic batch and cannot read the schema here.
  // Postgres introspection lists every schema's tables, so it relies on `drop column if exists`.
  if (dialect?.kind === "postgres") {
    for (const column of EVENT_USER_COLUMNS)
      await sql`alter table events drop column if exists ${sql.ref(column)}`.execute(
        db,
      );
    return;
  }
  const present =
    dialect?.kind === "d1"
      ? new Set<string>(EVENT_USER_COLUMNS)
      : new Set(
          (await db.introspection.getTables())
            .find((table) => table.name === "events")
            ?.columns.map((column) => column.name),
        );
  // One column per statement: SQLite drops a single column per ALTER TABLE.
  for (const column of EVENT_USER_COLUMNS)
    if (present.has(column))
      await db.schema.alterTable("events").dropColumn(column).execute();
}

/** M1e migration: directional indexes and unique natural keys. */
export async function upgradeIndexes(
  db: SqlDatabase,
  dialect?: SqlStoreDialect,
): Promise<void> {
  const createIndex = dialect?.createIndex ?? createIndexIfAbsent;
  const dropIndex =
    dialect?.dropIndex ??
    (async (conn: SqlDatabase, name: string) => {
      await conn.schema.dropIndex(name).ifExists().execute();
    });
  for (const [name, table] of [
    ["issues_lookup", "issues"],
    ["issues_fingerprint", "issues"],
    ["project_list", "projects"],
    ["org_slug", "orgs"],
    ["project_slug", "projects"],
    ["keys_public", "keys"],
    ["token_hash", "tokens"],
    ["release_version", "releases"],
    ...["first_seen", "last_seen", "count"].flatMap(
      (col): Array<[string, string]> => [
        [`issues_${col}`, "issues"],
        [`issues_status_${col}`, "issues"],
      ],
    ),
  ] as Array<[string, string]>)
    await dropIndex(db, name, table);
  for (const col of ["first_seen", "last_seen", "count"]) {
    await createIndex(db, `issues_${col}`, "issues", [
      "project_id",
      `${col} desc`,
      "issue_id asc",
    ]);
    await createIndex(db, `issues_status_${col}`, "issues", [
      "project_id",
      "status",
      `${col} desc`,
      "issue_id asc",
    ]);
  }
  for (const [name, table, columns] of [
    ["org_slug_unique", "orgs", ["lookup"]],
    ["project_slug_unique", "projects", ["scope", "lookup"]],
    ["keys_public_unique", "keys", ["lookup"]],
    ["token_hash_unique", "tokens", ["lookup"]],
    ["release_version_unique", "releases", ["project_id", "lookup"]],
  ] as Array<[string, string, string[]]>)
    await createIndex(db, name, table, columns, true);
  await createIndex(db, "erasures_project_only", "erasures", [
    "project_id",
    "pk",
  ]);
}

/** Version 6: hourly buckets, tag-value counters and the per-key totals that avoid a value scan. */
export async function createStatsSchema(
  db: SqlDatabase,
  dialect: SqlStoreDialect,
): Promise<void> {
  const { keyType, integerType } = dialect;
  await db.schema
    .createTable("issue_stats_hourly")
    .ifNotExists()
    .addColumn("project_id", keyType, (c) => c.notNull())
    .addColumn("issue_id", keyType, (c) => c.notNull())
    .addColumn("hour", keyType, (c) => c.notNull())
    .addColumn("count", integerType, (c) => c.notNull())
    // The primary key serves the bucket range of one issue.
    .addPrimaryKeyConstraint("issue_stats_hourly_pk", [
      "project_id",
      "issue_id",
      "hour",
    ])
    .execute();
  // Retention sweeps one project's expired buckets by hour.
  await dialect.createIndex(db, "issue_stats_hour", "issue_stats_hourly", [
    "project_id",
    "hour",
  ]);
  await db.schema
    .createTable("issue_tag_counts")
    .ifNotExists()
    .addColumn("project_id", keyType, (c) => c.notNull())
    .addColumn("issue_id", keyType, (c) => c.notNull())
    .addColumn("tag_key", keyType, (c) => c.notNull())
    .addColumn("tag_value", keyType, (c) => c.notNull())
    .addColumn("count", integerType, (c) => c.notNull())
    .addPrimaryKeyConstraint("issue_tag_counts_pk", [
      "project_id",
      "issue_id",
      "tag_key",
      "tag_value",
    ])
    .execute();
  // Top-N and the value pager read this index in order; no value scan.
  await dialect.createIndex(db, "issue_tag_top", "issue_tag_counts", [
    "project_id",
    "issue_id",
    "tag_key",
    "count desc",
    "tag_value asc",
  ]);
  await db.schema
    .createTable("issue_tag_totals")
    .ifNotExists()
    .addColumn("project_id", keyType, (c) => c.notNull())
    .addColumn("issue_id", keyType, (c) => c.notNull())
    .addColumn("tag_key", keyType, (c) => c.notNull())
    .addColumn("total_values", integerType, (c) => c.notNull())
    .addColumn("total_count", integerType, (c) => c.notNull())
    .addPrimaryKeyConstraint("issue_tag_totals_pk", [
      "project_id",
      "issue_id",
      "tag_key",
    ])
    .execute();
}

/** Version 8: one manifest reference per project and UTC day for the Parquet subject index. */
export async function createSubjectManifestSchema(
  db: SqlDatabase,
  dialect: SqlStoreDialect,
): Promise<void> {
  const { keyType, jsonType, integerType } = dialect;
  await db.schema
    .createTable("subject_manifests")
    .ifNotExists()
    .addColumn("pk", keyType, (c) => c.primaryKey())
    .addColumn("project_id", keyType)
    .addColumn("version", integerType)
    .addColumn("state", keyType)
    .addColumn("data", jsonType, (c) => c.notNull())
    .execute();
}

/** Version 13: `subject_manifests` by project, for the project purge (`purge.ts`). */
export async function createSubjectManifestProjectIndex(
  db: SqlDatabase,
  dialect: SqlStoreDialect,
): Promise<void> {
  await dialect.createIndex(
    db,
    "subject_manifests_project",
    "subject_manifests",
    ["project_id", "pk"],
  );
}

/** Version 9: the durable KV facet's table; `expires_at` is epoch milliseconds, null for no expiry. */
export async function createKvSchema(
  db: SqlDatabase,
  dialect: SqlStoreDialect,
): Promise<void> {
  const { keyType, jsonType, integerType } = dialect;
  await db.schema
    .createTable("kv_entries")
    .ifNotExists()
    .addColumn("pk", keyType, (c) => c.primaryKey())
    .addColumn("value", jsonType, (c) => c.notNull())
    .addColumn("expires_at", integerType)
    .execute();
  await dialect.createIndex(db, "kv_entries_expiry", "kv_entries", [
    "expires_at",
  ]);
}
