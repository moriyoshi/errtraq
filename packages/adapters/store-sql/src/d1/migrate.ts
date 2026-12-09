import { UnsupportedSchemaVersionError } from "@moriyoshi/errtraq-core";
import { Kysely, sql } from "kysely";
import { createIndexIfAbsent, type SqlStoreDialect } from "../dialect.js";
import {
  createInitialSchema,
  createKvSchema,
  createStatsSchema,
  createSubjectManifestProjectIndex,
  createSubjectManifestSchema,
  dropEventUserColumns,
  LATEST_VERSION,
  type SqlDatabase,
  upgradeIndexes,
} from "../schema.js";
import {
  type D1Binding,
  D1Dialect,
  type D1Result,
  type D1Statement,
} from "./kysely.js";
import { D1_RECORD_APPLY_TRIGGER, D1_RECORD_TABLE } from "./record-schema.js";

/** SQLite SQL construction without Node's synchronous SQLite driver. */
export const d1StoreDialect: SqlStoreDialect = {
  kind: "d1",
  maxParameters: 100,
  keyType: sql`text collate binary`,
  jsonType: "text",
  integerType: "integer",
  createIndex: createIndexIfAbsent,
  didUpdate: (count) => count === 1n,
  async lock() {
    throw new Error("D1 cannot acquire an interactive SQL lock");
  },
  async insertIfAbsent(db, table, values, key = "pk") {
    const result = await db
      .insertInto(table)
      .values(values)
      .onConflict((oc) => oc.column(key).doNothing())
      .executeTakeFirst();
    return Number(result.numInsertedOrUpdatedRows ?? 0n) === 1;
  },
  async upsert(db, table, values) {
    await db
      .insertInto(table)
      .values(values)
      .onConflict((oc) => oc.column("pk").doUpdateSet(values))
      .execute();
  },
};

type Command = { sql: string; values: unknown[] };
async function capture(
  build: (db: SqlDatabase) => Promise<void>,
): Promise<Command[]> {
  const commands: Command[] = [];
  const recorder: D1Binding = {
    prepare(text) {
      const statement = (values: unknown[]): D1Statement => ({
        bind: (...next) => statement(next),
        async all<Row>(): Promise<D1Result<Row>> {
          commands.push({ sql: text, values });
          return { results: [], meta: { changes: 0 } };
        },
      });
      return statement([]);
    },
    async batch() {
      throw new Error("Unexpected nested migration batch");
    },
    async exec() {
      throw new Error("Unexpected migration exec");
    },
  };
  const db: SqlDatabase = new Kysely({ dialect: new D1Dialect(recorder) });
  try {
    await build(db);
  } finally {
    await db.destroy();
  }
  return commands;
}
const raw = (sqlText: string): Command => ({ sql: sqlText, values: [] });

/** Apply the shared schema migrations as individual atomic D1 batches. */
export async function migrateD1(binding: D1Binding): Promise<void> {
  await binding.batch([
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS d1_migration_guard (expected INTEGER NOT NULL)",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS d1_migration_guard_check BEFORE INSERT ON d1_migration_guard WHEN NEW.expected <> (SELECT coalesce(max(version),0) FROM schema_version) BEGIN SELECT RAISE(ABORT,'D1 migration version changed'); END",
    ),
  ]);
  const row = await binding
    .prepare("SELECT coalesce(max(version),0) AS version FROM schema_version")
    .all<{ version: number }>();
  const initial = Number(row.results[0]?.version ?? 0);
  if (initial > LATEST_VERSION)
    throw new UnsupportedSchemaVersionError(
      `Unsupported schema version ${initial}`,
    );
  const steps: Array<() => Promise<Command[]>> = [
    () => capture((db) => createInitialSchema(db, d1StoreDialect)),
    () => capture((db) => upgradeIndexes(db, d1StoreDialect)),
    () =>
      capture((db) =>
        d1StoreDialect.createIndex(db, "issues_global_id", "issues", [
          "issue_id",
        ]),
      ),
    async () => [
      raw(
        "UPDATE bundles SET state='active', data=json_remove(json_set(data,'$.state','active','$.manifest',json_object('blobKey',json_extract(data,'$.blobKey'),'digest','legacy','debugIdCount',coalesce(json_array_length(data,'$.debugIds'),0))),'$.debugIds') WHERE json_type(data,'$.state') IS NULL OR json_type(data,'$.state')='null' OR json_extract(data,'$.state') IN ('',0)",
      ),
      ...(await capture(async (db) => {
        await d1StoreDialect.createIndex(
          db,
          "bundle_debug_owner_unique",
          "bundle_debug_ids",
          ["project_id", "debug_id"],
          true,
        );
        await d1StoreDialect.createIndex(db, "bundle_pending", "bundles", [
          "project_id",
          "state",
          "pk",
        ]);
      })),
    ],
    async () => [
      raw(
        "UPDATE tokens SET scope=json_extract(data,'$.orgId') WHERE json_type(data,'$.orgId')='text'",
      ),
      ...(await capture((db) =>
        d1StoreDialect.createIndex(db, "tokens_org", "tokens", ["scope", "pk"]),
      )),
    ],
    () => capture((db) => createStatsSchema(db, d1StoreDialect)),
    async () => [raw("DROP TABLE IF EXISTS tokens")],
    () => capture((db) => createSubjectManifestSchema(db, d1StoreDialect)),
    () => capture((db) => createKvSchema(db, d1StoreDialect)),
    // The project row's `version` column mirrors `alertRulesVersion` (see schema.ts step 10).
    async () => [
      raw(
        "UPDATE projects SET version=coalesce(json_extract(data,'$.alertRulesVersion'),0)",
      ),
    ],
    // Issue free-text search (schema.ts step 11): D1 has no text index, so nothing changes.
    async () => [],
    // The event user columns go (schema.ts step 12). SQLite refuses to drop a column a trigger
    // names, so the record trigger is replaced in the same batch: no moment without it.
    async () => [
      raw(D1_RECORD_TABLE),
      raw("DROP TRIGGER IF EXISTS d1_record_apply"),
      ...(await capture((db) => dropEventUserColumns(db, d1StoreDialect))),
      raw(D1_RECORD_APPLY_TRIGGER),
    ],
    // The project purge's subject manifest index (schema.ts step 13).
    () =>
      capture((db) => createSubjectManifestProjectIndex(db, d1StoreDialect)),
  ];
  for (let version = initial + 1; version <= steps.length; version++) {
    const commands = await steps[version - 1]?.();
    if (!commands) throw new Error("Missing migration step");
    await binding.batch([
      binding
        .prepare("INSERT INTO d1_migration_guard (expected) VALUES (?)")
        .bind(version - 1),
      ...commands.map((command) =>
        binding.prepare(command.sql).bind(...command.values),
      ),
      binding
        .prepare("INSERT INTO schema_version (version) VALUES (?)")
        .bind(version),
      binding.prepare("DELETE FROM d1_migration_guard"),
    ]);
  }
}
