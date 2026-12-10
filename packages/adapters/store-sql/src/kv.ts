import type { Clock, KV } from "@moriyoshi/errtraq-core";
import {
  InvalidCounterError,
  KVInvalidKeyError,
} from "@moriyoshi/errtraq-core/kv";
import type { SqlStoreDialect } from "./dialect.js";
import type { SqlDatabase } from "./schema.js";

/** The table of the durable KV facet (`store.kv`); created by schema version 9. */
export const KV_TABLE = "kv_entries";
/** Largest key, in UTF-16 units; the key column is a 255-unit indexed string on every engine. */
const MAX_KEY_LENGTH = 255;
/** Expired rows removed per write, so a write never turns into a cleanup job. */
const SWEEP_LIMIT = 16;

/** A stored counter is decimal text, `/^-?\d+$/`, whose value is a safe integer. */
export const isCounter = (value: string): boolean =>
  /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));

export function checkKey(key: string): string {
  if (typeof key !== "string" || !key || key.length > MAX_KEY_LENGTH)
    throw new KVInvalidKeyError("Invalid SQL KV key");
  const bytes = new TextEncoder().encode(key);
  if (new TextDecoder().decode(bytes) !== key)
    throw new KVInvalidKeyError("Invalid SQL KV key");
  return key;
}
export function nowMs(clock?: Clock): number {
  const time = clock ? Date.parse(clock.now()) : Date.now();
  if (!Number.isFinite(time)) throw new Error("Invalid KV clock");
  return time;
}
export function expiryMs(now: number, ttlSec?: number): number | null {
  if (ttlSec === undefined) return null;
  if (!Number.isFinite(ttlSec) || ttlSec < 0)
    throw new RangeError("Invalid KV TTL");
  const ms = Math.ceil(now + ttlSec * 1000);
  if (!Number.isSafeInteger(ms)) throw new RangeError("Invalid KV TTL");
  return ms;
}

export interface SqlKvOptions {
  db: SqlDatabase;
  dialect: SqlStoreDialect;
  clock?: Clock;
  /** The store's retry of busy/deadlock failures around one unit of work. */
  retry<T>(operation: () => Promise<T>): Promise<T>;
  /** The store's transaction runner (it retries busy and deadlock failures). */
  transaction<T>(operation: (trx: SqlDatabase) => Promise<T>): Promise<T>;
}

/**
 * The durable KV facet over the store's own database, for the engines that run interactive
 * transactions (Postgres, MySQL, Node SQLite). A row is `(pk, value, expires_at)`; `expires_at`
 * is epoch milliseconds, and an expired row is invisible to every read and is removed by the
 * next writes (a bounded sweep of 16 per write). `put`, `putIf` and `increment` run under the dialect's lock
 * for the key, so concurrent writers of one key serialize; a live counter keeps its original expiry.
 */
export function sqlKv(options: SqlKvOptions): KV {
  const { db, dialect, clock } = options;
  async function sweep(trx: SqlDatabase, now: number): Promise<void> {
    const rows = await trx
      .selectFrom(KV_TABLE)
      .select("pk")
      .where("expires_at", "<=", now)
      .orderBy("expires_at")
      .limit(SWEEP_LIMIT)
      .execute();
    if (rows.length)
      await trx
        .deleteFrom(KV_TABLE)
        .where(
          "pk",
          "in",
          rows.map((row) => String(row.pk)),
        )
        .execute();
  }
  return {
    async get(key) {
      const k = checkKey(key);
      const now = nowMs(clock);
      const row = await options.retry(() =>
        db
          .selectFrom(KV_TABLE)
          .select(["value", "expires_at"])
          .where("pk", "=", k)
          .executeTakeFirst(),
      );
      if (!row) return null;
      if (row.expires_at !== null && Number(row.expires_at) <= now) return null;
      return String(row.value);
    },
    async put(key, value, putOptions) {
      const k = checkKey(key);
      if (typeof value !== "string")
        throw new TypeError("KV value must be a string");
      const now = nowMs(clock);
      const expires = expiryMs(now, putOptions?.ttlSec);
      await options.transaction(async (trx) => {
        // Under the key's lock, so a blind write cannot land between a `putIf` read and write.
        await dialect.lock(trx, `kv:${k}`);
        await dialect.upsert(trx, KV_TABLE, {
          pk: k,
          value,
          expires_at: expires,
        });
        await sweep(trx, now);
      });
    },
    async putIf(key, expected, value, putOptions) {
      const k = checkKey(key);
      if (typeof value !== "string")
        throw new TypeError("KV value must be a string");
      if (expected !== null && typeof expected !== "string")
        throw new TypeError("KV expected value must be a string or null");
      expiryMs(0, putOptions?.ttlSec); // validate before any write
      return options.transaction(async (trx) => {
        // The same per-key lock as `increment`, so the read and the write cannot interleave.
        await dialect.lock(trx, `kv:${k}`);
        const now = nowMs(clock);
        const row = await trx
          .selectFrom(KV_TABLE)
          .select(["value", "expires_at"])
          .where("pk", "=", k)
          .executeTakeFirst();
        const live =
          row && (row.expires_at === null || Number(row.expires_at) > now)
            ? String(row.value)
            : null;
        if (live !== expected) return false;
        await dialect.upsert(trx, KV_TABLE, {
          pk: k,
          value,
          expires_at: expiryMs(now, putOptions?.ttlSec),
        });
        await sweep(trx, now);
        return true;
      });
    },
    async delete(key) {
      const k = checkKey(key);
      await options.retry(() =>
        db.deleteFrom(KV_TABLE).where("pk", "=", k).execute(),
      );
    },
    async increment(key, by, incrementOptions) {
      const k = checkKey(key);
      if (!Number.isSafeInteger(by))
        throw new InvalidCounterError("Increment must be a safe integer");
      expiryMs(0, incrementOptions?.ttlSec); // validate before any write
      return options.transaction(async (trx) => {
        await dialect.lock(trx, `kv:${k}`);
        const now = nowMs(clock);
        const row = await trx
          .selectFrom(KV_TABLE)
          .select(["value", "expires_at"])
          .where("pk", "=", k)
          .executeTakeFirst();
        const live =
          row && (row.expires_at === null || Number(row.expires_at) > now)
            ? row
            : undefined;
        if (live && !isCounter(String(live.value)))
          throw new InvalidCounterError("Counter must be decimal");
        const next = Number(live ? String(live.value) : "0") + by;
        if (!Number.isSafeInteger(next))
          throw new InvalidCounterError("Counter must be a safe integer");
        if (live)
          await trx
            .updateTable(KV_TABLE)
            .set({ value: String(next) })
            .where("pk", "=", k)
            .execute();
        else
          await dialect.upsert(trx, KV_TABLE, {
            pk: k,
            value: String(next),
            expires_at: expiryMs(now, incrementOptions?.ttlSec),
          });
        await sweep(trx, now);
        return next;
      });
    },
  };
}
