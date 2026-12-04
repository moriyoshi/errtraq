import type { RawBuilder } from "kysely";
import type { SqlDatabase } from "./schema.js";

export type SqlValues = Record<string, string | number | null>;
/** Issue free-text search (`IssueQuery.text`) for an engine with an index that serves it. */
export interface SqlTextSearch {
  /**
   * Migration step 11: add the search column and index to `issues`, idempotently (the index may
   * be absent only on a database that has not reached step 11). Existing rows are covered.
   */
  createIndex(db: SqlDatabase): Promise<void>;
  /**
   * The predicate on `issues` that holds when every word (`issueSearchWords`: lower case,
   * letters, digits and underscores) occurs in the title or culprit, as a word or the start of
   * one. It throws `UnsupportedQueryError` for a word the engine cannot search.
   */
  predicate(words: readonly string[]): RawBuilder<boolean>;
}
/** SQL engines provide their own conflict syntax and integer-result handling. */
export interface SqlStoreDialect {
  kind: string;
  /** Maximum bind parameters for a single statement. */
  maxParameters: number;
  /** Schema type for indexed strings, with the dialect's byte-wise collation. */
  keyType: "text" | "integer" | "bigint" | import("kysely").RawBuilder<unknown>;
  jsonType:
    | "text"
    | "integer"
    | "bigint"
    | import("kysely").RawBuilder<unknown>;
  integerType:
    | "text"
    | "integer"
    | "bigint"
    | import("kysely").RawBuilder<unknown>;
  /**
   * Optional: issue free-text search. Without it the store reports `capabilities.textSearch:
   * false` and rejects `IssueQuery.text`; migration step 11 then changes nothing.
   */
  textSearch?: SqlTextSearch;
  lock(db: SqlDatabase, key: string): Promise<void>;
  didUpdate(count: bigint | undefined): boolean;
  createIndex(
    db: SqlDatabase,
    name: string,
    table: string,
    columns: string[],
    unique?: boolean,
  ): Promise<void>;
  insertIfAbsent(
    db: SqlDatabase,
    table: string,
    values: SqlValues,
    key?: string,
  ): Promise<boolean>;
  upsert(db: SqlDatabase, table: string, values: SqlValues): Promise<void>;
  /**
   * Optional: drop an index if it exists. Engines without `DROP INDEX IF EXISTS` (MySQL)
   * provide this; others fall back to the schema builder.
   */
  dropIndex?(db: SqlDatabase, name: string, table: string): Promise<void>;
  /**
   * Optional: add `rows` to the counter columns of existing rows or insert them, in one
   * statement. Engines whose conflict syntax differs from `ON CONFLICT ... DO UPDATE` (MySQL)
   * provide this; others use the shared ON CONFLICT code in the store.
   */
  incrementCounters?(
    db: SqlDatabase,
    table: string,
    rows: SqlValues[],
    counters: string[],
  ): Promise<void>;
  /**
   * Optional: run the whole migration while holding a lock on one dedicated connection. For
   * engines whose DDL commits implicitly (MySQL), where a transaction-scoped lock cannot span
   * the migration. `run` receives a handle bound to that connection.
   */
  withMigrationLock?<T>(
    db: SqlDatabase,
    run: (db: SqlDatabase) => Promise<T>,
  ): Promise<T>;
}

/** Both SQLite and Postgres support IF NOT EXISTS; other engines can implement their own DDL. */
export async function createIndexIfAbsent(
  db: SqlDatabase,
  name: string,
  table: string,
  columns: string[],
  unique = false,
): Promise<void> {
  let index = db.schema
    .createIndex(name)
    .ifNotExists()
    .on(table)
    .columns(columns);
  if (unique) index = index.unique();
  await index.execute();
}
