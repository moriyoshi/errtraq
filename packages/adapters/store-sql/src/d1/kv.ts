import type { Clock, KV } from "@moriyoshi/errtraq-core";
import { InvalidCounterError } from "@moriyoshi/errtraq-core/kv";
import { checkKey, expiryMs, KV_TABLE, nowMs } from "../kv.js";
import type { D1Binding } from "./kysely.js";

const T = KV_TABLE;
const MAX_SAFE = "9007199254740991";
/** Expired rows removed per write, so a write never turns into a cleanup job. */
const SWEEP_LIMIT = 16;

// A stored counter is the decimal text /^-?\d+$/ whose value is a safe integer. SQLite has no
// regular expressions: strip one leading '-', then require a non-empty run of ASCII digits. A text
// longer than int64 saturates in CAST, which still lands outside the safe range.
const DIGITS = `(CASE WHEN substr(${T}.value,1,1)='-' THEN substr(${T}.value,2) ELSE ${T}.value END)`;
const VALID_COUNTER = `(${DIGITS}<>'' AND ${DIGITS} NOT GLOB '*[^0-9]*' AND abs(CAST(${T}.value AS INTEGER))<=${MAX_SAFE})`;
const EXPIRED = `(${T}.expires_at IS NOT NULL AND ${T}.expires_at<=?4)`;
/**
 * One statement does the whole increment. Without a row, or over a row past its logical expiry,
 * the counter starts at `by` and takes the new TTL (a live row keeps its own expiry). Over a live
 * row the guard admits only a valid counter whose sum stays a safe integer; otherwise the
 * conflict update is skipped, nothing is written and RETURNING yields no row.
 * ?1 key, ?2 by (text), ?3 expiry ms or NULL, ?4 now ms.
 */
const INCREMENT = `INSERT INTO ${T} (pk,value,expires_at) VALUES (?1,?2,?3) ON CONFLICT(pk) DO UPDATE SET value=CASE WHEN ${EXPIRED} THEN excluded.value ELSE CAST(CAST(${T}.value AS INTEGER)+CAST(?2 AS INTEGER) AS TEXT) END, expires_at=CASE WHEN ${EXPIRED} THEN excluded.expires_at ELSE ${T}.expires_at END WHERE ${EXPIRED} OR (${VALID_COUNTER} AND abs(CAST(${T}.value AS INTEGER)+CAST(?2 AS INTEGER))<=${MAX_SAFE}) RETURNING value`;
const PUT = `INSERT INTO ${T} (pk,value,expires_at) VALUES (?1,?2,?3) ON CONFLICT(pk) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at`;
/**
 * Compare-and-swap, one statement each (see the `kv-d1` adapter). ?1 key, ?2 new value, ?3 expiry
 * ms or NULL, ?4 now ms, ?5 expected value.
 */
const PUT_IF_VALUE = `UPDATE ${T} SET value=?2, expires_at=?3 WHERE pk=?1 AND value=?5 AND (expires_at IS NULL OR expires_at>?4) RETURNING pk`;
const PUT_IF_ABSENT = `INSERT INTO ${T} (pk,value,expires_at) VALUES (?1,?2,?3) ON CONFLICT(pk) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at WHERE ${EXPIRED} RETURNING pk`;
const GET = `SELECT value FROM ${T} WHERE pk=?1 AND (expires_at IS NULL OR expires_at>?2)`;
const DELETE = `DELETE FROM ${T} WHERE pk=?1`;
const SWEEP = `DELETE FROM ${T} WHERE pk IN (SELECT pk FROM ${T} WHERE expires_at IS NOT NULL AND expires_at<=?1 ORDER BY expires_at LIMIT ${SWEEP_LIMIT})`;

/**
 * The durable KV facet over a D1 or libSQL binding, which has no interactive transactions: every
 * write is one batch, and `increment` is a single guarded upsert (the same statements as the
 * `kv-d1` adapter, over the `kv_entries` table).
 */
export function d1Kv(db: D1Binding, clock?: Clock): KV {
  return {
    async get(key) {
      const k = checkKey(key);
      const result = await db
        .prepare(GET)
        .bind(k, nowMs(clock))
        .all<{ value: string }>();
      return result.results[0]?.value ?? null;
    },
    async put(key, value, options) {
      const k = checkKey(key);
      if (typeof value !== "string")
        throw new TypeError("KV value must be a string");
      const now = nowMs(clock);
      const expires = expiryMs(now, options?.ttlSec);
      await db.batch([
        db.prepare(SWEEP).bind(now),
        db.prepare(PUT).bind(k, value, expires),
      ]);
    },
    async putIf(key, expected, value, options) {
      const k = checkKey(key);
      if (typeof value !== "string")
        throw new TypeError("KV value must be a string");
      if (expected !== null && typeof expected !== "string")
        throw new TypeError("KV expected value must be a string or null");
      const now = nowMs(clock);
      const expires = expiryMs(now, options?.ttlSec);
      const [, result] = await db.batch([
        db.prepare(SWEEP).bind(now),
        expected === null
          ? db.prepare(PUT_IF_ABSENT).bind(k, value, expires, now)
          : db.prepare(PUT_IF_VALUE).bind(k, value, expires, now, expected),
      ]);
      return (result?.results.length ?? 0) > 0;
    },
    async delete(key) {
      await db.prepare(DELETE).bind(checkKey(key)).all();
    },
    async increment(key, by, options) {
      const k = checkKey(key);
      if (!Number.isSafeInteger(by))
        throw new InvalidCounterError("Increment must be a safe integer");
      const now = nowMs(clock);
      const expires = expiryMs(now, options?.ttlSec);
      const [, result] = await db.batch([
        db.prepare(SWEEP).bind(now),
        db.prepare(INCREMENT).bind(k, String(by), expires, now),
      ]);
      const value = (result?.results[0] as { value?: unknown } | undefined)
        ?.value;
      // No row back: the guard refused a live value that is not a counter or would overflow.
      if (typeof value !== "string")
        throw new InvalidCounterError("Counter must be a safe integer");
      const next = Number(value);
      if (!Number.isSafeInteger(next))
        throw new InvalidCounterError("Counter must be a safe integer");
      return next;
    },
  };
}
