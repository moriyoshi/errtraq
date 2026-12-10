import type { Clock, CreateContext, KV } from "@moriyoshi/errtraq-core";
import { UnsupportedSchemaVersionError } from "@moriyoshi/errtraq-core";
import {
  InvalidCounterError,
  KVInvalidKeyError,
} from "@moriyoshi/errtraq-core/kv";
import { configSchema, D1_KV_BINDING, type D1KvConfig } from "./stack.js";

/** The subset of the Workers `D1Database` binding this adapter uses. */
export interface D1KvResult<Row = Record<string, unknown>> {
  results: Row[];
}
export interface D1KvStatement {
  bind(...values: unknown[]): D1KvStatement;
  all<Row = Record<string, unknown>>(): Promise<D1KvResult<Row>>;
}
export interface D1KvBinding {
  prepare(sql: string): D1KvStatement;
  batch(statements: D1KvStatement[]): Promise<D1KvResult[]>;
}

const TABLE = "errtraq_kv";
const MAX_SAFE = "9007199254740991";
/** Expired rows removed per write; bounded so a write never turns into a cleanup job. */
const SWEEP_LIMIT = 16;
/** Default and largest number of expired rows one `sweepExpired` call removes. */
const SWEEP_DEFAULT = 500;
const SWEEP_MAX = 1000;
const MAX_KEY_BYTES = 2048;

// A stored counter is the decimal text /^-?\d+$/ whose value is a safe integer. SQLite has no
// regular expressions: strip one leading '-', then require a non-empty run of ASCII digits. A text
// longer than int64 saturates in CAST, which still lands outside the safe range.
const DIGITS = `(CASE WHEN substr(${TABLE}.value,1,1)='-' THEN substr(${TABLE}.value,2) ELSE ${TABLE}.value END)`;
const VALID_COUNTER = `(${DIGITS}<>'' AND ${DIGITS} NOT GLOB '*[^0-9]*' AND abs(CAST(${TABLE}.value AS INTEGER))<=${MAX_SAFE})`;
const EXPIRED = `(${TABLE}.expires_ms IS NOT NULL AND ${TABLE}.expires_ms<=?4)`;
/**
 * One statement does the whole increment. Without a row, or over a row past its logical expiry,
 * the counter starts at `by` and takes the new TTL (a live row keeps its own expiry). Over a live
 * row the guard admits only a valid counter whose sum stays a safe integer; otherwise the
 * conflict update is skipped, nothing is written and RETURNING yields no row.
 * ?1 key, ?2 by (text), ?3 expiry ms or NULL, ?4 now ms.
 */
const INCREMENT = `INSERT INTO ${TABLE} (key,value,expires_ms) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=CASE WHEN ${EXPIRED} THEN excluded.value ELSE CAST(CAST(${TABLE}.value AS INTEGER)+CAST(?2 AS INTEGER) AS TEXT) END, expires_ms=CASE WHEN ${EXPIRED} THEN excluded.expires_ms ELSE ${TABLE}.expires_ms END WHERE ${EXPIRED} OR (${VALID_COUNTER} AND abs(CAST(${TABLE}.value AS INTEGER)+CAST(?2 AS INTEGER))<=${MAX_SAFE}) RETURNING value`;
const PUT = `INSERT INTO ${TABLE} (key,value,expires_ms) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_ms=excluded.expires_ms`;
/**
 * Compare-and-swap, one statement each, so D1 needs no transaction. Over a live value: an UPDATE
 * guarded on the value and on the row not being expired. From absent: an INSERT whose conflict
 * update fires only over a row past its logical expiry. RETURNING yields a row only when written.
 * ?1 key, ?2 new value, ?3 expiry ms or NULL, ?4 now ms, ?5 expected value.
 */
const PUT_IF_VALUE = `UPDATE ${TABLE} SET value=?2, expires_ms=?3 WHERE key=?1 AND value=?5 AND (expires_ms IS NULL OR expires_ms>?4) RETURNING key`;
const PUT_IF_ABSENT = `INSERT INTO ${TABLE} (key,value,expires_ms) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_ms=excluded.expires_ms WHERE ${EXPIRED} RETURNING key`;
const GET = `SELECT value FROM ${TABLE} WHERE key=?1 AND (expires_ms IS NULL OR expires_ms>?2)`;
const DELETE = `DELETE FROM ${TABLE} WHERE key=?1`;
const SWEEP = `DELETE FROM ${TABLE} WHERE key IN (SELECT key FROM ${TABLE} WHERE expires_ms IS NOT NULL AND expires_ms<=?1 ORDER BY expires_ms LIMIT ${SWEEP_LIMIT})`;
const SWEEP_BOUNDED = `DELETE FROM ${TABLE} WHERE key IN (SELECT key FROM ${TABLE} WHERE expires_ms IS NOT NULL AND expires_ms<=?1 ORDER BY expires_ms LIMIT ?2) RETURNING key`;

export class D1KV implements KV {
  constructor(
    private readonly db: D1KvBinding,
    private readonly clock?: Clock,
  ) {}
  private now(): number {
    const time = this.clock ? Date.parse(this.clock.now()) : Date.now();
    if (!Number.isFinite(time)) throw new Error("Invalid KV clock");
    return time;
  }
  private key(key: string): string {
    if (typeof key !== "string" || !key)
      throw new KVInvalidKeyError("Invalid D1 KV key");
    const bytes = new TextEncoder().encode(key);
    if (bytes.length > MAX_KEY_BYTES || new TextDecoder().decode(bytes) !== key)
      throw new KVInvalidKeyError("Invalid D1 KV key");
    return key;
  }
  private expiry(now: number, ttlSec?: number): number | null {
    if (ttlSec === undefined) return null;
    if (!Number.isFinite(ttlSec) || ttlSec < 0)
      throw new RangeError("Invalid KV TTL");
    const ms = Math.ceil(now + ttlSec * 1000);
    if (!Number.isSafeInteger(ms)) throw new RangeError("Invalid KV TTL");
    return ms;
  }
  /** Create or upgrade the schema; only the bootstrap role calls this, never a cold start. */
  async migrate(): Promise<void> {
    await migrateD1Kv(this.db);
  }
  /**
   * Remove expired rows, at most `limit` (default 500, capped at 1000) so one cron run stays
   * bounded; returns how many were removed. A result equal to `limit` means more may remain.
   * Writes already remove 16 each; this is the sweep that needs no writer.
   */
  async sweepExpired(limit: number = SWEEP_DEFAULT): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1)
      throw new RangeError("Invalid sweep limit");
    const result = await this.db
      .prepare(SWEEP_BOUNDED)
      .bind(this.now(), Math.min(limit, SWEEP_MAX))
      .all();
    return result.results.length;
  }
  async get(key: string): Promise<string | null> {
    const k = this.key(key);
    const result = await this.db
      .prepare(GET)
      .bind(k, this.now())
      .all<{ value: string }>();
    return result.results[0]?.value ?? null;
  }
  async put(
    key: string,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<void> {
    const k = this.key(key);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    const now = this.now();
    const expires = this.expiry(now, options?.ttlSec);
    await this.db.batch([
      this.db.prepare(SWEEP).bind(now),
      this.db.prepare(PUT).bind(k, value, expires),
    ]);
  }
  async putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean> {
    const k = this.key(key);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    if (expected !== null && typeof expected !== "string")
      throw new TypeError("KV expected value must be a string or null");
    const now = this.now();
    const expires = this.expiry(now, options?.ttlSec);
    const [, result] = await this.db.batch([
      this.db.prepare(SWEEP).bind(now),
      expected === null
        ? this.db.prepare(PUT_IF_ABSENT).bind(k, value, expires, now)
        : this.db.prepare(PUT_IF_VALUE).bind(k, value, expires, now, expected),
    ]);
    return (result?.results.length ?? 0) > 0;
  }
  async delete(key: string): Promise<void> {
    await this.db.prepare(DELETE).bind(this.key(key)).all();
  }
  async increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number> {
    const k = this.key(key);
    if (!Number.isSafeInteger(by))
      throw new InvalidCounterError("Increment must be a safe integer");
    const now = this.now();
    const expires = this.expiry(now, options?.ttlSec);
    const [, result] = await this.db.batch([
      this.db.prepare(SWEEP).bind(now),
      this.db.prepare(INCREMENT).bind(k, String(by), expires, now),
    ]);
    const value = (result?.results[0] as { value?: unknown } | undefined)
      ?.value;
    // No row back: the guard refused a live value that is not a counter or would overflow.
    if (value === undefined)
      throw new InvalidCounterError("Counter must be a safe integer");
    const next = Number(value);
    if (typeof value !== "string" || !Number.isSafeInteger(next))
      throw new InvalidCounterError("Counter must be a safe integer");
    return next;
  }
}

/** Schema steps; each one is applied as a single atomic batch guarded against a stale version. */
const STEPS: string[][] = [
  [
    `CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, expires_ms INTEGER)`,
    `CREATE INDEX IF NOT EXISTS ${TABLE}_expiry ON ${TABLE} (expires_ms) WHERE expires_ms IS NOT NULL`,
  ],
];
export async function migrateD1Kv(db: D1KvBinding): Promise<void> {
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS errtraq_kv_schema_version (version INTEGER PRIMARY KEY)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS errtraq_kv_migration_guard (expected INTEGER NOT NULL)",
    ),
    db.prepare(
      "CREATE TRIGGER IF NOT EXISTS errtraq_kv_migration_guard_check BEFORE INSERT ON errtraq_kv_migration_guard WHEN NEW.expected <> (SELECT coalesce(max(version),0) FROM errtraq_kv_schema_version) BEGIN SELECT RAISE(ABORT,'D1 KV migration version changed'); END",
    ),
  ]);
  const row = await db
    .prepare(
      "SELECT coalesce(max(version),0) AS version FROM errtraq_kv_schema_version",
    )
    .all<{ version: number }>();
  const initial = Number(row.results[0]?.version ?? 0);
  if (initial > STEPS.length)
    throw new UnsupportedSchemaVersionError(
      `Unsupported KV schema version ${initial}`,
    );
  for (let version = initial + 1; version <= STEPS.length; version++)
    await db.batch([
      db
        .prepare("INSERT INTO errtraq_kv_migration_guard (expected) VALUES (?)")
        .bind(version - 1),
      ...(STEPS[version - 1] ?? []).map((sql) => db.prepare(sql)),
      db
        .prepare("INSERT INTO errtraq_kv_schema_version (version) VALUES (?)")
        .bind(version),
      db.prepare("DELETE FROM errtraq_kv_migration_guard"),
    ]);
}

function isD1Binding(value: unknown): value is D1KvBinding {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return ["prepare", "batch"].every(
    (name) => typeof candidate[name] === "function",
  );
}
function isClock(value: unknown): value is Clock {
  return (
    typeof value === "object" &&
    value !== null &&
    "now" in value &&
    typeof value.now === "function"
  );
}
/**
 * Build the KV over the delivered `D1Database` binding. Nothing touches the database here: the
 * schema is created by `migrate()`, which only the bootstrap role calls (never a cold start).
 * The Workers platform's bootstrap (`POST /_errtraq/migrate`) calls it before the first KV use.
 */
export function create({
  config,
  bindings,
}: CreateContext<D1KvConfig, Record<string, unknown>>): D1KV {
  configSchema.parse(config);
  const binding = bindings[D1_KV_BINDING];
  if (!isD1Binding(binding))
    throw new Error(`Missing D1 binding ${D1_KV_BINDING}`);
  return new D1KV(
    binding,
    isClock(bindings.clock) ? bindings.clock : undefined,
  );
}
