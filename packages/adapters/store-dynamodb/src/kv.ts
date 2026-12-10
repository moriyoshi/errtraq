import type { Clock, KV } from "@moriyoshi/errtraq-core";
import {
  InvalidCounterError,
  KVAccessDeniedError,
  KVError,
  KVInvalidKeyError,
  KVThrottledError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import {
  DynamoStoreAccessDeniedError,
  DynamoStoreError,
  DynamoStoreThrottledError,
  DynamoStoreUnavailableError,
} from "./errors.js";

type Data = Record<string, unknown>;
type Row = {
  value: string;
  revision: string;
  counter?: number;
  expiresMs?: number;
};
const obj = (value: unknown): Data | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Data)
    : undefined;
const decimal = (value: string): boolean =>
  /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));
/** Partition-key prefix of the durable KV items; the store's IAM grants name it (`KV|*`). */
export const KV_PREFIX = "KV|";

export interface DynamoStoreKvOptions {
  table: string;
  request(action: string, input: Data): Promise<Data>;
  clock?: Clock;
}
/**
 * The durable KV facet over the store's own table. An item is `{PK: "KV|<key>", SK: "DATA",
 * value, revision, counter?, counterActive?, expiresMs?, ttlEpoch?}`; `ttlEpoch` (epoch seconds)
 * is the table's TTL attribute, so DynamoDB removes expired items up to a day late and every
 * read compares `expiresMs` to the clock. `increment` is a revision-guarded update whose counter
 * moves with an atomic `ADD`; a live counter keeps its original expiry. Failures are mapped to
 * the KV error family.
 */
export class DynamoStoreKV implements KV {
  constructor(private readonly options: DynamoStoreKvOptions) {}
  private now(): number {
    const time = this.options.clock
      ? Date.parse(this.options.clock.now())
      : Date.now();
    if (!Number.isFinite(time)) throw new Error("Invalid KV clock");
    return time;
  }
  private key(key: string) {
    const bytes =
      typeof key === "string"
        ? new TextEncoder().encode(`${KV_PREFIX}${key}`)
        : new Uint8Array();
    if (
      typeof key !== "string" ||
      !key ||
      bytes.length > 2048 ||
      new TextDecoder().decode(bytes) !== `${KV_PREFIX}${key}`
    )
      throw new KVInvalidKeyError("Invalid DynamoDB KV key");
    return { PK: { S: `${KV_PREFIX}${key}` }, SK: { S: "DATA" } };
  }
  private expiry(ttlSec?: number): { ms: number; seconds: number } | undefined {
    if (ttlSec === undefined) return undefined;
    if (!Number.isFinite(ttlSec) || ttlSec < 0)
      throw new RangeError("Invalid KV TTL");
    const ms = Math.ceil(this.now() + ttlSec * 1000);
    if (
      !Number.isSafeInteger(ms) ||
      !Number.isSafeInteger(Math.ceil(ms / 1000))
    )
      throw new RangeError("Invalid KV TTL");
    return { ms, seconds: Math.ceil(ms / 1000) };
  }
  private async send(action: string, input: Data): Promise<Data> {
    try {
      return await this.options.request(action, input);
    } catch (error) {
      if (!(error instanceof DynamoStoreError)) throw error;
      const args = [
        error.message,
        error.providerCode,
        error.ambiguous,
      ] as const;
      let mapped: KVError;
      if (error instanceof DynamoStoreAccessDeniedError)
        mapped = new KVAccessDeniedError(...args);
      else if (error instanceof DynamoStoreThrottledError)
        mapped = new KVThrottledError(...args);
      else if (error instanceof DynamoStoreUnavailableError)
        mapped = new KVUnavailableError(...args);
      else mapped = new KVError(...args);
      Object.defineProperty(mapped, "cause", { value: error });
      throw mapped;
    }
  }

  private async read(key: string): Promise<Row | undefined> {
    const result = await this.send("GetItem", {
      TableName: this.options.table,
      Key: this.key(key),
      ConsistentRead: true,
    });
    if (result.Item === undefined) return undefined;
    const item = obj(result.Item),
      value = obj(item?.value)?.S,
      revision = obj(item?.revision)?.S,
      counter = obj(item?.counter)?.N,
      active = obj(item?.counterActive)?.BOOL,
      expires = obj(item?.expiresMs)?.N;
    if (
      typeof value !== "string" ||
      typeof revision !== "string" ||
      (counter !== undefined &&
        (typeof counter !== "string" || !decimal(counter))) ||
      (active !== undefined && typeof active !== "boolean") ||
      (active === true && typeof counter !== "string") ||
      (expires !== undefined &&
        (typeof expires !== "string" || !decimal(expires)))
    )
      throw new KVError("Invalid DynamoDB KV item");
    return {
      value:
        active === true && typeof counter === "string"
          ? String(Number(counter))
          : value,
      revision,
      ...(typeof counter === "string" ? { counter: Number(counter) } : {}),
      ...(typeof expires === "string" ? { expiresMs: Number(expires) } : {}),
    };
  }
  async get(key: string): Promise<string | null> {
    const row = await this.read(key);
    return !row || (row.expiresMs !== undefined && row.expiresMs <= this.now())
      ? null
      : row.value;
  }
  async put(
    key: string,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<void> {
    const Key = this.key(key),
      expiry = this.expiry(options?.ttlSec);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    await this.send("PutItem", {
      TableName: this.options.table,
      Item: {
        ...Key,
        value: { S: value },
        revision: { S: crypto.randomUUID() },
        ...(decimal(value) ? { counter: { N: String(Number(value)) } } : {}),
        ...(expiry
          ? {
              expiresMs: { N: String(expiry.ms) },
              ttlEpoch: { N: String(expiry.seconds) },
            }
          : {}),
      },
    });
  }
  /**
   * Compare-and-swap on the item's revision: read (consistent), compare the live value with
   * `expected`, then PutItem conditioned on the revision just read (or on the item not existing).
   * A concurrent writer changes the revision, the condition fails and the loop re-reads, so the
   * outcome is decided by the winner's value. An expired item the TTL sweep has not removed is
   * replaced by its revision. Needs only `PutItem`, which every KV write role already holds.
   */
  async putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean> {
    const Key = this.key(key);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    if (expected !== null && typeof expected !== "string")
      throw new TypeError("KV expected value must be a string or null");
    this.expiry(options?.ttlSec); // validate before any request
    for (let attempt = 0; attempt < 128; attempt++) {
      const observed = await this.read(key);
      const live =
        observed &&
        (observed.expiresMs === undefined || observed.expiresMs > this.now())
          ? observed
          : undefined;
      if ((live?.value ?? null) !== expected) return false;
      const revision = crypto.randomUUID(),
        expiry = this.expiry(options?.ttlSec);
      const values: Data = { ":previous": { S: observed?.revision ?? "" } };
      try {
        await this.send("PutItem", {
          TableName: this.options.table,
          Item: {
            ...Key,
            value: { S: value },
            revision: { S: revision },
            ...(decimal(value)
              ? { counter: { N: String(Number(value)) } }
              : {}),
            ...(expiry
              ? {
                  expiresMs: { N: String(expiry.ms) },
                  ttlEpoch: { N: String(expiry.seconds) },
                }
              : {}),
          },
          ConditionExpression: observed
            ? "#r = :previous"
            : "attribute_not_exists(PK)",
          ...(observed
            ? {
                ExpressionAttributeNames: { "#r": "revision" },
                ExpressionAttributeValues: values,
              }
            : {}),
        });
        return true;
      } catch (error) {
        if (
          !(error instanceof KVError) ||
          error.providerCode !== "ConditionalCheckFailedException"
        )
          throw error;
        if (error.ambiguous) {
          const after = await this.read(key);
          if (after?.revision === revision) return true;
          throw new KVUnavailableError(
            "DynamoDB putIf outcome is ambiguous",
            undefined,
            true,
          );
        }
      }
    }
    throw new KVUnavailableError("DynamoDB putIf contention limit reached");
  }
  async delete(key: string): Promise<void> {
    await this.send("DeleteItem", {
      TableName: this.options.table,
      Key: this.key(key),
    });
  }
  async increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number> {
    const Key = this.key(key);
    if (!Number.isSafeInteger(by))
      throw new InvalidCounterError("Increment must be a safe integer");
    // Validate TTL before any request; its value is recomputed only on actual creation.
    this.expiry(options?.ttlSec);
    for (let attempt = 0; attempt < 128; attempt++) {
      const observed = await this.read(key),
        live =
          observed &&
          (observed.expiresMs === undefined || observed.expiresMs > this.now())
            ? observed
            : undefined;
      if (live && !decimal(live.value))
        throw new InvalidCounterError("Counter must be decimal");
      const next = Number(live?.value ?? "0") + by;
      if (!Number.isSafeInteger(next))
        throw new InvalidCounterError("Counter must be a safe integer");
      const revision = crypto.randomUUID(),
        expiry = !live ? this.expiry(options?.ttlSec) : undefined;
      const names: Record<string, string> = {
        "#v": "value",
        "#r": "revision",
        "#c": "counter",
        "#active": "counterActive",
      };
      const values: Data = {
        ":value": { S: String(next) },
        ":revision": { S: revision },
        ":active": { BOOL: true },
      };
      let update = "SET #v = :value, #r = :revision, #active = :active";
      if (live?.counter !== undefined) {
        values[":by"] = { N: String(by) };
      } else if (!observed) {
        values[":by"] = { N: String(by) };
      } else {
        values[":counter"] = { N: String(next) };
        update += ", #c = :counter";
      }
      if (!live && expiry) {
        names["#ms"] = "expiresMs";
        names["#ttl"] = "ttlEpoch";
        values[":ms"] = { N: String(expiry.ms) };
        values[":ttl"] = { N: String(expiry.seconds) };
        update += observed
          ? ", #ms = :ms, #ttl = :ttl"
          : ", #ms = if_not_exists(#ms, :ms), #ttl = if_not_exists(#ttl, :ttl)";
      }
      if (!live && observed && !expiry) {
        names["#ms"] = "expiresMs";
        names["#ttl"] = "ttlEpoch";
        update += " REMOVE #ms, #ttl";
      }
      if (values[":by"]) update += " ADD #c :by";
      const condition = observed
        ? "#r = :previous"
        : "attribute_not_exists(PK)";
      if (observed) values[":previous"] = { S: observed.revision };
      try {
        const result = await this.send("UpdateItem", {
          TableName: this.options.table,
          Key,
          ConditionExpression: condition,
          UpdateExpression: update,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
        });
        const actual = obj(obj(result.Attributes)?.counter)?.N;
        if (typeof actual !== "string" || !decimal(actual))
          throw new KVError("Invalid DynamoDB counter update response");
        return Number(actual);
      } catch (error) {
        if (
          !(error instanceof KVError) ||
          error.providerCode !== "ConditionalCheckFailedException"
        )
          throw error;
        if (error.ambiguous) {
          const after = await this.read(key);
          if (after?.revision === revision) return next;
          throw new KVUnavailableError(
            "DynamoDB increment outcome is ambiguous",
            undefined,
            true,
          );
        }
      }
    }
    throw new KVUnavailableError("DynamoDB increment contention limit reached");
  }
}
