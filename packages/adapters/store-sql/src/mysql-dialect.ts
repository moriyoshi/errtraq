import { UnsupportedQueryError } from "@moriyoshi/errtraq-core";
import { CompiledQuery, MysqlDialect, sql } from "kysely";
import mysql from "mysql2";
import type { SqlStoreDialect, SqlTextSearch, SqlValues } from "./dialect.js";
import type { SqlDatabase } from "./schema.js";

/**
 * MySQL 8.4 (and the 9.x `lts` tag). Choices that are not obvious from the other dialects:
 *
 * - Keys are `varbinary(255)`: the shared rule bounds indexed text at 255 UTF-8 bytes, so the
 *   column bound is the byte bound, comparison is by byte (no collation, no PAD SPACE: `'a '` and
 *   `'a'` differ) and an over-long value is an error under strict mode instead of a truncation.
 *   The driver returns such columns as text through `typeCast`.
 * - JSON documents are `longtext` with `utf8mb4_0900_bin` (NO PAD, byte-wise): the issue update
 *   compares the stored document for equality, which a case- or accent-insensitive collation
 *   would blur. `text` (64 KB) is too small for event documents.
 * - The connection runs `READ COMMITTED` (no gap locks on duplicate probes, every statement sees
 *   the committed state) with `CLIENT_FOUND_ROWS` pinned, so an `UPDATE` reports the rows that
 *   matched rather than the rows that changed.
 */

/** Rows of the lock table; a key hashes to one of them. */
export const LOCK_BUCKETS = 1024;
export const LOCK_TABLE = "errtraq_locks";
const MIGRATION_LOCK = sql`sha2(concat('errtraq:schema:', database()), 256)`;
const MIGRATION_LOCK_SECONDS = 60;

interface TypeCastField {
  type: string;
  string(): string | null;
  buffer(): Buffer | null;
}

/** Text for byte-string keys, safe integers for BIGINT; everything else as the driver decodes it. */
export function mysqlTypeCast(
  field: TypeCastField,
  next: () => unknown,
): unknown {
  // A binary column is decoded by the driver as latin1; its bytes are UTF-8 text.
  if (field.type === "VAR_STRING" || field.type === "STRING")
    return field.buffer()?.toString("utf8") ?? null;
  if (field.type === "LONGLONG") {
    const text = field.string();
    if (text === null) return null;
    const value = Number(text);
    if (!Number.isSafeInteger(value))
      throw new RangeError("SQL integer exceeds safe range");
    return value;
  }
  return next();
}

export interface MysqlPoolOptions {
  /** Report matched rows for `UPDATE` (the default); `false` reports changed rows. Tests only. */
  foundRows?: boolean;
  /** Server-side lock wait and statement bounds, in milliseconds. */
  statementTimeoutMs?: number;
}

/** Pool settings; the connection is a `mysql://user:password@host:port/database` URI or options. */
export function mysqlPoolConfig(
  connection: string | mysql.PoolOptions,
  options: MysqlPoolOptions = {},
): mysql.PoolOptions {
  return {
    ...(typeof connection === "string" ? { uri: connection } : connection),
    connectionLimit: 4,
    waitForConnections: true,
    // Fail fast instead of queueing without bound behind a stalled database.
    queueLimit: 64,
    connectTimeout: 5000,
    idleTimeout: 10000,
    ...mysqlWireOptions(options),
  };
}

/** How values travel and what a result means; shared by every way of connecting. */
export function mysqlWireOptions(options: MysqlPoolOptions = {}) {
  return {
    multipleStatements: false,
    flags: [options.foundRows === false ? "-FOUND_ROWS" : "+FOUND_ROWS"],
    typeCast: mysqlTypeCast,
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: true,
    // Pinned so a server default cannot change what the migration and statements mean.
    charset: "utf8mb4",
  };
}

/** Session settings applied to every new connection. */
export function mysqlSessionStatement(statementTimeoutMs = 30000): string {
  const seconds = Math.max(1, Math.ceil(statementTimeoutMs / 1000));
  return `set session transaction_isolation = 'READ-COMMITTED', sql_mode = concat(@@sql_mode, ',STRICT_ALL_TABLES'), innodb_lock_wait_timeout = ${seconds}, max_execution_time = ${Math.floor(statementTimeoutMs)}`;
}

/** A small pool is reused across warm invocations and can be closed on shutdown. */
export function mysqlDialect(
  connection: string | mysql.PoolOptions,
  options: MysqlPoolOptions = {},
): MysqlDialect {
  return new MysqlDialect({
    pool: mysql.createPool(mysqlPoolConfig(connection, options)),
    onCreateConnection: async (conn) => {
      await conn.executeQuery(
        CompiledQuery.raw(mysqlSessionStatement(options.statementTimeoutMs)),
      );
    },
  });
}

/** The InnoDB full-text index over the issues' title and culprit (migration step 11). */
export const ISSUE_SEARCH_COLUMN = "search_text";
export const ISSUE_SEARCH_INDEX = "issues_search";
/** `innodb_ft_min_token_size` default: a shorter word is not indexed, so it cannot be searched. */
const FULLTEXT_MIN_WORD = 3;
/**
 * InnoDB's built-in stop words (`INFORMATION_SCHEMA.INNODB_FT_DEFAULT_STOPWORD`, 8.4); a stop word
 * is not indexed either. Those shorter than the minimum word length are covered by it.
 */
const FULLTEXT_STOPWORDS = new Set([
  "about",
  "are",
  "com",
  "for",
  "from",
  "how",
  "that",
  "the",
  "this",
  "was",
  "what",
  "when",
  "where",
  "who",
  "will",
  "with",
  "und",
  "www",
]);

/**
 * Free-text search over `title` and `culprit` with a FULLTEXT index on a stored generated column
 * that concatenates them from the issue document, so no writer has to keep it in step (and a
 * document edited by another tool cannot drift from it). The column has a case- and
 * accent-insensitive collation, unlike the byte-wise collation of the document itself.
 *
 * The query is `MATCH ... AGAINST (? IN BOOLEAN MODE)` with `+word*` for each word: every word
 * must be present, as a word or the start of one. Boolean-mode operators cannot be injected: the
 * words come from `issueSearchWords` (letters, digits and underscores only), and the text is a
 * bound parameter besides. A word InnoDB cannot index (shorter than three characters, or a stop
 * word) is rejected, because it would silently match nothing.
 */
export const mysqlTextSearch: SqlTextSearch = {
  async createIndex(db) {
    const count = async (query: { rows: { n: number }[] }) =>
      Number(query.rows[0]?.n ?? 0) > 0;
    const hasColumn = async () =>
      count(
        await sql<{
          n: number;
        }>`select count(*) as n from information_schema.columns where table_schema = database() and table_name = 'issues' and column_name = ${ISSUE_SEARCH_COLUMN}`.execute(
          db,
        ),
      );
    const hasIndex = async () =>
      count(
        await sql<{
          n: number;
        }>`select count(*) as n from information_schema.statistics where table_schema = database() and table_name = 'issues' and index_name = ${ISSUE_SEARCH_INDEX}`.execute(
          db,
        ),
      );
    if (!(await hasColumn()))
      // STORED, not VIRTUAL: InnoDB cannot put a FULLTEXT index on a virtual column. Adding it
      // rebuilds the table (ALGORITHM=COPY) and fills every existing row.
      await sql
        .raw(
          `alter table \`issues\` add column \`${ISSUE_SEARCH_COLUMN}\` longtext character set utf8mb4 collate utf8mb4_0900_ai_ci generated always as (concat_ws(' ', json_unquote(json_extract(\`data\`, '$.title')), json_unquote(json_extract(\`data\`, '$.culprit')))) stored`,
        )
        .execute(db);
    if (!(await hasIndex()))
      await sql
        .raw(
          `create fulltext index \`${ISSUE_SEARCH_INDEX}\` on \`issues\` (\`${ISSUE_SEARCH_COLUMN}\`)`,
        )
        .execute(db);
  },
  predicate(words) {
    for (const word of words)
      if ([...word].length < FULLTEXT_MIN_WORD || FULLTEXT_STOPWORDS.has(word))
        throw new UnsupportedQueryError(
          `Search word "${word}" cannot be searched (words need at least ${FULLTEXT_MIN_WORD} characters and must not be common words)`,
        );
    const against = words.map((word) => `+${word}*`).join(" ");
    return sql<boolean>`match(${sql.ref(ISSUE_SEARCH_COLUMN)}) against (${against} in boolean mode)`;
  },
};

function bucketOf(key: string): number {
  // FNV-1a over UTF-16 code units: stable across processes, which is all a lock bucket needs.
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % LOCK_BUCKETS;
}

const quote = (identifier: string) => `\`${identifier.replaceAll("`", "``")}\``;

function duplicateOn(error: unknown, table: string): boolean {
  const e = error as { code?: string; errno?: number; sqlMessage?: string };
  return (
    (e.code === "ER_DUP_ENTRY" || e.errno === 1062) &&
    // MySQL 8.0.19+ names the key as `table.index`.
    new RegExp(`for key '(?:[^'.]+\\.)?${table}\\.PRIMARY'`).test(
      e.sqlMessage ?? "",
    )
  );
}

async function updateRow(
  db: SqlDatabase,
  table: string,
  values: SqlValues,
): Promise<boolean> {
  const { pk, ...rest } = values;
  const result = await db
    .updateTable(table)
    .set(rest)
    .where("pk", "=", pk as string)
    .executeTakeFirst();
  // CLIENT_FOUND_ROWS is pinned on every pool this dialect builds, so this counts matches.
  return mysqlStoreDialect.didUpdate(result.numUpdatedRows);
}

export const mysqlStoreDialect: SqlStoreDialect = {
  kind: "mysql",
  // The text protocol has no 65535-placeholder limit, but statements stay small like Postgres.
  maxParameters: 1000,
  textSearch: mysqlTextSearch,
  keyType: sql`varbinary(255)`,
  jsonType: sql`longtext character set utf8mb4 collate utf8mb4_0900_bin`,
  integerType: "bigint",
  // With CLIENT_FOUND_ROWS an UPDATE affects the rows that matched, even if unchanged.
  didUpdate: (count) => count === 1n,
  /**
   * A transaction-scoped lock: an exclusive row lock on one of a fixed set of pre-created rows,
   * held until commit or rollback (`GET_LOCK` is session-scoped and survives the transaction).
   */
  async lock(db, key) {
    await sql`select n from ${sql.table(LOCK_TABLE)} where bucket = ${bucketOf(key)} for update`.execute(
      db,
    );
  },
  async createIndex(db, name, table, columns, unique = false) {
    const existing = await sql<{
      n: number;
    }>`select count(*) as n from information_schema.statistics where table_schema = database() and table_name = ${table} and index_name = ${name}`.execute(
      db,
    );
    if (Number(existing.rows[0]?.n ?? 0) > 0) return;
    const parts = columns.map((column) => {
      const match = /^(\S+)(?:\s+(asc|desc))?$/i.exec(column.trim());
      if (!match?.[1]) throw new Error(`Invalid index column ${column}`);
      return `${quote(match[1])}${match[2] ? ` ${match[2].toLowerCase()}` : ""}`;
    });
    await sql
      .raw(
        `create ${unique ? "unique " : ""}index ${quote(name)} on ${quote(table)} (${parts.join(", ")})`,
      )
      .execute(db);
  },
  async dropIndex(db, name, table) {
    const existing = await sql<{
      n: number;
    }>`select count(*) as n from information_schema.statistics where table_schema = database() and table_name = ${table} and index_name = ${name}`.execute(
      db,
    );
    if (Number(existing.rows[0]?.n ?? 0) === 0) return;
    await sql.raw(`drop index ${quote(name)} on ${quote(table)}`).execute(db);
  },
  async insertIfAbsent(db, table, values) {
    try {
      await db.insertInto(table).values(values).execute();
      return true;
    } catch (error) {
      // Only the primary key means "already there"; a natural-key clash stays an error.
      if (duplicateOn(error, table)) return false;
      throw error;
    }
  },
  /**
   * Update, then insert. `ON DUPLICATE KEY UPDATE` would update whichever unique key matched
   * and so could rewrite another row that owns the natural key; this form leaves such a clash
   * as the duplicate-key error the store maps to a conflict, as the other dialects do.
   */
  async upsert(db, table, values) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await updateRow(db, table, values)) return;
      try {
        await db.insertInto(table).values(values).execute();
        return;
      } catch (error) {
        // A concurrent writer inserted the same primary key first: update it.
        if (!duplicateOn(error, table)) throw error;
      }
    }
    throw new Error(`Cannot upsert into ${table}`);
  },
  async incrementCounters(db, table, rows, counters) {
    const first = rows[0];
    if (!first) return;
    const columns = Object.keys(first);
    const alias = "incoming";
    // `VALUES(col)` is deprecated; the row alias form needs 8.0.19 or later.
    await sql`insert into ${sql.table(table)} (${sql.join(columns.map((c) => sql.ref(c)))}) values ${sql.join(
      rows.map(
        (row) =>
          sql`(${sql.join(columns.map((c) => sql.val(row[c] ?? null)))})`,
      ),
    )} as ${sql.id(alias)} on duplicate key update ${sql.join(
      counters.map(
        (c) =>
          sql`${sql.ref(c)} = ${sql.ref(`${table}.${c}`)} + ${sql.ref(`${alias}.${c}`)}`,
      ),
    )}`.execute(db);
  },
  async withMigrationLock(db, run) {
    // DDL commits implicitly, so no transaction can hold the lock across the migration. A named
    // lock is session-scoped, which is what is wanted here: one dedicated connection takes it,
    // runs every step on that connection and releases it; if the process dies the server drops
    // the session and with it the lock. The name carries the database, as locks are server-wide.
    return db.connection().execute(async (conn) => {
      const got = await sql<{
        ok: number | null;
      }>`select get_lock(${MIGRATION_LOCK}, ${sql.lit(MIGRATION_LOCK_SECONDS)}) as ok`.execute(
        conn,
      );
      if (Number(got.rows[0]?.ok) !== 1)
        throw new Error("Timed out waiting for the schema migration lock");
      try {
        await ensureLockTable(conn);
        return await run(conn);
      } finally {
        await sql`select release_lock(${MIGRATION_LOCK})`
          .execute(conn)
          .catch(() => undefined);
      }
    });
  },
};

/** The lock rows are created ahead of use so no lock ever races an insert. */
async function ensureLockTable(db: SqlDatabase): Promise<void> {
  await db.schema
    .createTable(LOCK_TABLE)
    .ifNotExists()
    .addColumn("bucket", "integer", (c) => c.primaryKey())
    .addColumn("n", "integer", (c) => c.notNull())
    .execute();
  const present = await sql<{
    n: number;
  }>`select count(*) as n from ${sql.table(LOCK_TABLE)}`.execute(db);
  if (Number(present.rows[0]?.n ?? 0) >= LOCK_BUCKETS) return;
  await sql`insert ignore into ${sql.table(LOCK_TABLE)} (bucket, n) values ${sql.join(
    Array.from({ length: LOCK_BUCKETS }, (_, i) => sql`(${i}, 0)`),
  )}`.execute(db);
}
