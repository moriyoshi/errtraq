// SQL generation for the DuckDB engine. Pure functions, no DuckDB import, so the statements can be
// unit-tested as plain strings. Every value goes through a bound parameter (`?`); the only text
// interpolated into a statement is (a) identifiers, which must match a strict pattern, (b)
// snapshot ids validated as integers, and (c) literals in DDL and ATTACH/SECRET statements, where
// DuckDB accepts no parameters and the values are operator configuration (never event data).
import {
  type ArchiveErasureSelector,
  archiveRow,
  type Day,
  type EventId,
  type EventPosition,
  type EventQuery,
  type ProjectId,
  type StoredEvent,
  type SubjectField,
  type Timestamp,
} from "@moriyoshi/errtraq-core";

export interface Statement {
  sql: string;
  params: unknown[];
}

/** Name the catalog is ATTACHed under inside the DuckDB instance. */
export const CATALOG_ALIAS = "lake";
export const EVENTS_TABLE = "events";
/** Append-only record of erasure requests the engine has served (idempotency per erasure id). */
export const ERASURES_TABLE = "erasures";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function quoteIdentifier(name: string): string {
  if (!IDENTIFIER.test(name))
    throw new TypeError(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  return `"${name}"`;
}

/** A single-quoted DuckDB string literal. Only for DDL, ATTACH and SECRET (no parameters there). */
export function quoteLiteral(value: string): string {
  if (value.includes("\0"))
    throw new TypeError("SQL literal contains a NUL byte");
  return `'${value.replaceAll("'", "''")}'`;
}

export function tableRef(namespace: string, table = EVENTS_TABLE): string {
  return `${CATALOG_ALIAS}.${quoteIdentifier(namespace)}.${quoteIdentifier(table)}`;
}

/**
 * The events table columns: the promoted columns of `archiveRow` plus `event` (the full
 * StoredEvent JSON) and `archive_batch`. Timestamps are microsecond `timestamptz`.
 */
export const EVENT_COLUMNS = [
  ["project_id", "VARCHAR"],
  ["event_id", "VARCHAR"],
  ["issue_id", "VARCHAR"],
  ["timestamp", "TIMESTAMPTZ"],
  ["received_at", "TIMESTAMPTZ"],
  ["level", "VARCHAR"],
  ["release", "VARCHAR"],
  ["environment", "VARCHAR"],
  ["tags", "MAP(VARCHAR, VARCHAR)"],
  ["user_id", "VARCHAR"],
  ["user_email", "VARCHAR"],
  ["user_name", "VARCHAR"],
  ["user_ip", "VARCHAR"],
  ["event", "VARCHAR"],
  ["archive_batch", "VARCHAR"],
] as const;

/** D13: files are sorted so project and issue reads prune well. */
export const SORT_ORDER = ["project_id", "issue_id", "received_at"] as const;
export const PARTITION_EXPRESSION = "day(received_at)";

/**
 * Columns that carry (or contain) subject data. No Iceberg column bounds are written for them
 * (`write.metadata.metrics.column.* = none`), so a manifest never holds an email, a user id, an
 * address or an event prefix; a data file that was physically erased leaves nothing behind in the
 * metadata that outlives it. Parquet statistics inside the data files cannot be switched off in
 * DuckDB; they go away with the file.
 */
export const UNINDEXED_COLUMNS = [
  "user_id",
  "user_email",
  "user_name",
  "user_ip",
  "event",
] as const;

export function tableExistsStatement(
  namespace: string,
  table: string = EVENTS_TABLE,
): Statement {
  return {
    sql: "SELECT count(*) AS c FROM duckdb_tables() WHERE database_name = ? AND schema_name = ? AND table_name = ?",
    params: [CATALOG_ALIAS, namespace, table],
  };
}

/**
 * The DDL statements that bootstrap the table, in order. They must run in a session of their own
 * before the first INSERT (the partition spec and the sort order only apply to later writes).
 */
export function ensureTableStatements(
  namespace: string,
  formatVersion: 2 | 3,
): string[] {
  const table = tableRef(namespace);
  const columns = EVENT_COLUMNS.map(
    ([name, type]) => `${quoteIdentifier(name)} ${type}`,
  ).join(", ");
  return [
    `CREATE SCHEMA IF NOT EXISTS ${CATALOG_ALIAS}.${quoteIdentifier(namespace)}`,
    `CREATE TABLE ${table} (${columns}) WITH ('format-version' = ${formatVersion})`,
    `ALTER TABLE ${table} SET PARTITIONED BY (${PARTITION_EXPRESSION})`,
    `ALTER TABLE ${table} SET SORTED BY (${SORT_ORDER.join(", ")})`,
    `ALTER TABLE ${table} SET ('write.delete.mode' = 'merge-on-read')`,
    ...UNINDEXED_COLUMNS.map(
      (name) =>
        `ALTER TABLE ${table} SET ('write.metadata.metrics.column.${name}' = 'none')`,
    ),
  ];
}

export const ERASURE_COLUMNS = [
  ["erasure_id", "VARCHAR"],
  ["state", "VARCHAR"],
  ["snapshot_id", "VARCHAR"],
  ["rows_deleted", "BIGINT"],
  ["files", "VARCHAR"],
] as const;

/** The erasure record table: unpartitioned, no subject data (opaque ids and file paths only). */
export function ensureErasureTableStatement(
  namespace: string,
  formatVersion: 2 | 3,
): string {
  const columns = ERASURE_COLUMNS.map(
    ([name, type]) => `${quoteIdentifier(name)} ${type}`,
  ).join(", ");
  return `CREATE TABLE ${tableRef(namespace, ERASURES_TABLE)} (${columns}) WITH ('format-version' = ${formatVersion})`;
}

export type ErasureRecord = {
  erasureId: string;
  state: "pending" | "done";
  snapshotId: string | null;
  rowsDeleted: number;
  files: string[];
};

export function erasureRecordStatement(
  namespace: string,
  record: ErasureRecord,
): Statement {
  return {
    sql: `INSERT INTO ${tableRef(namespace, ERASURES_TABLE)} VALUES (?, ?, ?, ?, ?)`,
    params: [
      record.erasureId,
      record.state,
      record.snapshotId,
      record.rowsDeleted,
      JSON.stringify(record.files),
    ],
  };
}

/** `done` rows sort before `pending` ones (`state` ascending), so the first row is the best record. */
export function erasureLookupStatement(
  namespace: string,
  erasureId: string,
): Statement {
  return {
    sql: `SELECT state, snapshot_id, CAST(rows_deleted AS VARCHAR) AS rows_deleted, files FROM ${tableRef(namespace, ERASURES_TABLE)} WHERE erasure_id = ? ORDER BY state ASC LIMIT 1`,
    params: [erasureId],
  };
}

const SUBJECT_COLUMN = {
  userId: "user_id",
  email: "user_email",
  username: "user_name",
  ipAddress: "user_ip",
} as const;

/**
 * The candidate rows of a `raw` selector value: the project's rows up to the bound whose subject
 * column is set, with that column, for `rawSubjectMatches` to normalize in TypeScript (SQL cannot
 * reproduce `normalizeSubjectValue`). The plaintext never enters the SQL.
 */
export function rawSubjectCandidatesStatement(
  namespace: string,
  projectId: ProjectId,
  field: SubjectField,
  before: Timestamp,
): Statement {
  const column = SUBJECT_COLUMN[field];
  return {
    sql: `SELECT event_id, ${column} AS subject FROM ${tableRef(namespace)} WHERE project_id = ? AND received_at <= CAST(? AS TIMESTAMPTZ) AND ${column} IS NOT NULL`,
    params: [projectId, before],
  };
}

/**
 * The WHERE clause of an erasure: one project, rows received at or before the bound, and either
 * rows whose subject column equals a reduced digest or whose event id a `raw` value resolved to
 * (`rawEventIds`, from `rawSubjectCandidatesStatement`), or explicit event ids. An empty selector
 * matches nothing.
 */
export function erasurePredicate(
  projectId: ProjectId,
  selector: ArchiveErasureSelector,
  before: Timestamp,
  rawEventIds: readonly string[] = [],
): { where: string; params: unknown[] } {
  const base = `project_id = ? AND received_at <= CAST(? AS TIMESTAMPTZ)`;
  const params: unknown[] = [projectId, before];
  if (selector.kind === "eventIds") {
    if (selector.eventIds.length === 0) return { where: "FALSE", params: [] };
    params.push(...selector.eventIds);
    return {
      where: `${base} AND event_id IN (${selector.eventIds.map(() => "?").join(", ")})`,
      params,
    };
  }
  if (selector.keys.length === 0 && rawEventIds.length === 0)
    return { where: "FALSE", params: [] };
  const terms = selector.keys.map((key) => {
    params.push(key.digest);
    return `${SUBJECT_COLUMN[key.field]} = ?`;
  });
  if (rawEventIds.length) {
    params.push(...rawEventIds);
    terms.push(`event_id IN (${rawEventIds.map(() => "?").join(", ")})`);
  }
  return { where: `${base} AND (${terms.join(" OR ")})`, params };
}

export function erasureDeleteStatement(
  namespace: string,
  predicate: { where: string; params: unknown[] },
): Statement {
  return {
    sql: `DELETE FROM ${tableRef(namespace)} WHERE ${predicate.where}`,
    params: predicate.params,
  };
}

/** The data files holding rows the predicate matches (the intent recorded before the DELETE). */
export function matchingFilesStatement(
  namespace: string,
  predicate: { where: string; params: unknown[] },
): Statement {
  return {
    sql: `SELECT DISTINCT filename AS file FROM ${tableRef(namespace)} WHERE ${predicate.where} ORDER BY 1`,
    params: predicate.params,
  };
}

export function matchingCountStatement(
  namespace: string,
  predicate: { where: string; params: unknown[] },
): Statement {
  return {
    sql: `SELECT CAST(count(*) AS VARCHAR) AS n FROM ${tableRef(namespace)} WHERE ${predicate.where}`,
    params: predicate.params,
  };
}

/** Snapshots with their sequence numbers and operations, oldest first. */
export function snapshotDetailsStatement(namespace: string): Statement {
  return {
    sql: `SELECT CAST(snapshot_id AS VARCHAR) AS snapshot_id, CAST(sequence_number AS VARCHAR) AS sequence_number, operation FROM iceberg_snapshots(${tableRef(namespace)}) ORDER BY sequence_number`,
    params: [],
  };
}

const SEQUENCE_NUMBER = /^\d{1,15}$/;
/**
 * The data files the delete entries added by the given snapshots point at (a v3 deletion vector
 * or a v2 positional delete file names the one data file it applies to).
 */
export function deletedFilesStatement(
  namespace: string,
  sequenceNumbers: readonly string[],
): Statement {
  for (const sequence of sequenceNumbers)
    if (!SEQUENCE_NUMBER.test(sequence))
      throw new TypeError("Invalid sequence number");
  const table = tableRef(namespace);
  return {
    sql: `SELECT DISTINCT f.referenced_data_file AS file FROM iceberg_files(${table}) f JOIN iceberg_metadata(${table}) m ON m.file_path = f.file_path WHERE f.content = 1 AND m.status = 'ADDED' AND m.data_sequence_number IN (${sequenceNumbers.length ? sequenceNumbers.join(", ") : "NULL"}) AND f.referenced_data_file IS NOT NULL ORDER BY 1`,
    params: [],
  };
}

export function currentDataFilesStatement(namespace: string): Statement {
  return {
    sql: `SELECT file_path AS file FROM iceberg_files(${tableRef(namespace)}) WHERE content = 0`,
    params: [],
  };
}

/** Apply the delete files and merge small files; v2 only (DuckDB refuses a v3 table). */
export function rewriteStatement(namespace: string): Statement {
  return {
    sql: `CALL iceberg_rewrite_data_files(${tableRef(namespace)}, min_input_files := 1)`,
    params: [],
  };
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
/**
 * Drop every snapshot older than the bound (the current one always stays). DuckDB's expiry only
 * edits the table metadata; it deletes no file. The bound is a validated UTC instant: DuckDB
 * takes a literal here.
 */
export function expireSnapshotsStatement(
  namespace: string,
  olderThan: Timestamp,
): Statement {
  if (!ISO_TIMESTAMP.test(olderThan))
    throw new TypeError(`Invalid timestamp: ${JSON.stringify(olderThan)}`);
  const literal = olderThan.replace("T", " ").replace("Z", "");
  return {
    sql: `CALL iceberg_expire_snapshots(${tableRef(namespace)}, older_than := TIMESTAMP '${literal}')`,
    params: [],
  };
}

/** The table's location and format version as the catalog reports them. */
export function tableInfoStatement(namespace: string): Statement {
  return {
    sql: `SELECT iceberg_load_table_response.metadata.location AS location, CAST(iceberg_load_table_response.metadata."format-version" AS VARCHAR) AS format_version FROM iceberg_load_table_response(${tableRef(namespace)})`,
    params: [],
  };
}

/** Every manifest list of every retained snapshot. */
export function manifestListsStatement(namespace: string): Statement {
  return {
    sql: `SELECT manifest_list FROM iceberg_snapshots(${tableRef(namespace)})`,
    params: [],
  };
}

/** The manifests one manifest list names. The path comes from the catalog's own metadata. */
export function manifestsOfListStatement(manifestList: string): Statement {
  return {
    sql: `SELECT manifest_path FROM read_avro(${quoteLiteral(manifestList)})`,
    params: [],
  };
}

/** The entries of one manifest: status 2 is a file the snapshot removed. */
export function manifestEntriesStatement(manifest: string): Statement {
  return {
    sql: `SELECT status, data_file.file_path AS file FROM read_avro(${quoteLiteral(manifest)})`,
    params: [],
  };
}

const STRUCT_SPEC = JSON.stringify([
  Object.fromEntries(EVENT_COLUMNS.map(([name, type]) => [name, type])),
]);

/**
 * One INSERT for the whole batch. The rows travel as a single JSON array parameter that DuckDB
 * unnests into typed columns, so no row data is ever part of the SQL text.
 */
export function appendStatement(
  namespace: string,
  batchId: string,
  rows: readonly StoredEvent[],
): Statement {
  const json = JSON.stringify(rows.map((row) => archiveRow(batchId, row)));
  const columns = EVENT_COLUMNS.map(([name]) => `r.${quoteIdentifier(name)}`);
  return {
    sql: `INSERT INTO ${tableRef(namespace)} SELECT ${columns.join(", ")} FROM (SELECT unnest(from_json(CAST(? AS JSON), ${quoteLiteral(STRUCT_SPEC)})) AS r)`,
    params: [json],
  };
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
function dayStartMs(day: Day): number {
  const ms = DAY_PATTERN.test(day) ? Date.parse(`${day}T00:00:00.000Z`) : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day)
    throw new TypeError(`Invalid day: ${JSON.stringify(day)}`);
  return ms;
}
/** `[start, end)` UTC timestamps covering the inclusive day range. */
export function dayRangeBounds(range: [Day, Day]): [Timestamp, Timestamp] {
  const start = dayStartMs(range[0]);
  const end = dayStartMs(range[1]) + 86_400_000;
  if (end <= start) throw new TypeError("Day range is reversed");
  return [
    new Date(start).toISOString() as Timestamp,
    new Date(end).toISOString() as Timestamp,
  ];
}

const RANGE_PREDICATE =
  "received_at >= CAST(? AS TIMESTAMPTZ) AND received_at < CAST(? AS TIMESTAMPTZ)";

export function hasBatchStatement(
  namespace: string,
  batchId: string,
  range: [Day, Day],
  options: { snapshotId?: string } = {},
): Statement {
  return {
    sql: `SELECT 1 AS found FROM ${tableRef(namespace)}${versionClause(options.snapshotId)} WHERE archive_batch = ? AND ${RANGE_PREDICATE} LIMIT 1`,
    params: [batchId, ...dayRangeBounds(range)],
  };
}

export function batchEventIdsStatement(
  namespace: string,
  projectId: ProjectId,
  batchId: string,
  range: [Day, Day],
): Statement {
  return {
    sql: `SELECT event_id FROM ${tableRef(namespace)} WHERE project_id = ? AND archive_batch = ? AND ${RANGE_PREDICATE} ORDER BY event_id`,
    params: [projectId, batchId, ...dayRangeBounds(range)],
  };
}

export function snapshotsStatement(namespace: string): Statement {
  return {
    sql: `SELECT CAST(snapshot_id AS VARCHAR) AS snapshot_id FROM iceberg_snapshots(${tableRef(namespace)}) ORDER BY sequence_number`,
    params: [],
  };
}

const SNAPSHOT_ID = /^-?\d{1,19}$/;
/** Time travel to a snapshot id. DuckDB takes a literal here; the id is validated as an integer. */
function versionClause(snapshotId: string | undefined): string {
  if (snapshotId === undefined) return "";
  if (!SNAPSHOT_ID.test(snapshotId)) throw new TypeError("Invalid snapshot id");
  return ` AT (VERSION => ${snapshotId})`;
}

/**
 * Keyset SQL for `ArchiveStore.query`: `ORDER BY received_at, event_id` (binary string order, the
 * same as the other stores), exclusive `boundary`, and `limit + 1` rows so the caller can derive
 * `hasMore`.
 */
export function queryStatement(
  namespace: string,
  query: Pick<EventQuery, "projectId" | "issueId" | "from" | "to" | "order">,
  boundary: EventPosition | undefined,
  limit: number,
): Statement {
  const descending = query.order !== "asc";
  const where = ["project_id = ?"];
  const params: unknown[] = [query.projectId];
  if (query.issueId) {
    where.push("issue_id = ?");
    params.push(query.issueId);
  }
  if (query.from) {
    where.push("received_at >= CAST(? AS TIMESTAMPTZ)");
    params.push(query.from);
  }
  if (query.to) {
    where.push("received_at < CAST(? AS TIMESTAMPTZ)");
    params.push(query.to);
  }
  if (boundary) {
    where.push(
      `(received_at, event_id) ${descending ? "<" : ">"} (CAST(? AS TIMESTAMPTZ), ?)`,
    );
    params.push(boundary.receivedAt, boundary.eventId);
  }
  const direction = descending ? "DESC" : "ASC";
  params.push(limit + 1);
  return {
    sql: `SELECT event FROM ${tableRef(namespace)} WHERE ${where.join(" AND ")} ORDER BY received_at ${direction}, event_id ${direction} LIMIT ?`,
    params,
  };
}

/** Point lookup; with a hint it prunes to the hint's UTC day. */
export function getEventStatement(
  namespace: string,
  projectId: ProjectId,
  eventId: EventId,
  hintDay?: Day,
): Statement {
  const params: unknown[] = [projectId, eventId];
  let sql = `SELECT event FROM ${tableRef(namespace)} WHERE project_id = ? AND event_id = ?`;
  if (hintDay) {
    sql += ` AND ${RANGE_PREDICATE}`;
    params.push(...dayRangeBounds([hintDay, hintDay]));
  }
  return { sql: `${sql} LIMIT 1`, params };
}

/**
 * Housekeeping retention: one project's rows strictly older than the cutoff. DuckDB answers a
 * DELETE with one row holding the affected count (`Count`).
 */
export function deleteOlderThanStatement(
  namespace: string,
  projectId: ProjectId,
  cutoff: Timestamp,
): Statement {
  return {
    sql: `DELETE FROM ${tableRef(namespace)} WHERE project_id = ? AND received_at < CAST(? AS TIMESTAMPTZ)`,
    params: [projectId, cutoff],
  };
}

/** Housekeeping project deletion: every row of one project. */
export function deleteProjectStatement(
  namespace: string,
  projectId: ProjectId,
): Statement {
  return {
    sql: `DELETE FROM ${tableRef(namespace)} WHERE project_id = ?`,
    params: [projectId],
  };
}
