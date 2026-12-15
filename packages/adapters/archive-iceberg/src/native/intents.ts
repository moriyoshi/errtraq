/**
 * Intent records: the write-ahead half of the orphan sweep (design note
 * `.agents-docs/ARCHIVE_SWEEP_BOUND_DESIGN.md`, option B). Workers-safe.
 *
 * Every write path that puts objects into the warehouse (append, deletion-vector commit, physical
 * erasure) declares the names of the objects of one phase in a small JSON object BEFORE it uploads
 * them. The per-tick sweep then lists only the intent prefix, never `data/` and `metadata/`, and
 * decides from the loaded table metadata alone whether the operation committed.
 *
 * Layout (outside `data/` and `metadata/`, which the catalog owns, so neither the catalog, DuckDB
 * nor the full sweep ever sees it; the erasure records live in the sibling `errtraq/erasures/`):
 *
 *   <table location>/errtraq/intents/<op>/<seq>.json     one object per phase of one operation
 *   <table location>/errtraq/intent-state/full-sweep.json       when the full sweep last ran
 *   <table location>/errtraq/intent-state/expiries/<cutoff>-<uuid>.json  one per expiry (see below)
 *   <table location>/errtraq/intents-corrupt/...          unreadable operations, moved aside
 *
 * `<op>` is `objectNonce(now)` (`<12 hex digits of epoch ms>-<uuid>`): its time is the age the
 * sweep uses, and listings come back in ascending key order, so the oldest operation is first.
 * `<seq>` is a four digit counter within the operation. One object per phase (never a rewrite of
 * one object) keeps clear of R2's one-write-per-second-per-key limit.
 *
 * Record (`v` 1): `{ v, op, createdAt, data, manifests, lists }`, all names being BlobStore keys.
 * `data` are data files, deletion vectors and rewritten Parquet files; `manifests` are manifest
 * files; each of `lists` is one manifest list (the commit witness: only a committed snapshot names
 * it) with the manifests and data files of this operation that it makes reachable.
 *
 * Sweep decision for one operation (union of its records), from the loaded metadata only:
 * - a snapshot names one of its lists: that attempt committed. Keep that list, the manifests and
 *   the data it names; delete every other object of the operation (the losing attempts), then the
 *   records;
 * - no snapshot names a list: delete every object of the operation, then the records.
 * Never decided (kept and reported, so an operator sees them): an operation older than the
 * snapshot retention window minus a margin (its snapshot may have been expired, which would make a
 * committed operation look uncommitted), an operation whose witness is missing while an expiry has
 * removed snapshots committed after it began (an `expiries/` marker, one immutable object per expiry written by `expire.ts`
 * before it removes any snapshot), a record that does not parse or has an unknown version, and an
 * object named outside the table's `data/` and `metadata/` or off the nonce scheme. The full sweep
 * (`sweep.ts`), which reads reachability from the manifests, is the authority for those.
 */
import type { BlobStore, Cursor } from "@moriyoshi/errtraq-core";
import type { TableMetadata } from "../catalog/types.js";
import { type LocationMapper, readAllBytes } from "./blob-io.js";
import { nonceTimestamp, objectNonce } from "./names.js";

export const INTENT_VERSION = 1;
/** Operations handled per sweep call (an append names a handful of objects). */
export const DEFAULT_MAX_INTENTS = 50;
/** An operation this close to the retention window is never decided (fail closed). */
export const DEFAULT_RETENTION_MARGIN_MS = 24 * 60 * 60 * 1000;
/** Clock skew allowed between a writer's clock and the expiring writer's cutoff. */
const EXPIRY_SKEW_MS = 60_000;
const LIST_PAGE = 1000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const INTENT_KEY =
  /\/errtraq\/intents\/(([0-9a-f]{12})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(\d{4})\.json$/;

export interface IntentRecord {
  v: typeof INTENT_VERSION;
  op: string;
  createdAt: number;
  data: string[];
  manifests: string[];
  lists: Array<{ key: string; manifests: string[]; data: string[] }>;
}

function root(tableLocation: string): string {
  return tableLocation.replace(/\/+$/, "");
}

function keyUnder(
  locations: LocationMapper,
  tableLocation: string,
  path: string,
): string {
  return locations.toKey(`${root(tableLocation)}/${path}`);
}

function prefixOf(
  locations: LocationMapper,
  tableLocation: string,
  path: string,
): string {
  return locations.toKey(`${root(tableLocation)}/${path}x`).slice(0, -1);
}

// ------------------------------------------------------------ the writer side

export interface IntentDeclaration {
  /** Data files, deletion vectors and rewritten files about to be uploaded (locations). */
  data?: readonly string[];
  /** Manifests about to be uploaded (locations). */
  manifests?: readonly string[];
  /** A manifest list about to be uploaded, with what it names of this operation (locations). */
  list?: {
    path: string;
    manifests: readonly string[];
    data: readonly string[];
  };
}

/** The intents of one write operation. */
export interface IntentLog {
  /**
   * Put one intent object naming the objects of the next phase. It resolves only once the intent
   * is durable, and throws when it cannot be put: the caller must then upload nothing.
   */
  declare(tableLocation: string, declaration: IntentDeclaration): Promise<void>;
  /**
   * The commit of `committedList` succeeded. Deletes the intents when everything the operation
   * declared is reachable through that one list (the common single-attempt case); otherwise the
   * intents stay and the sweep deletes the losing attempts' objects. A failed delete never fails
   * the operation: the sweep resolves a leftover intent as committed. `gone` are declared objects
   * the writer knows do not exist (never uploaded, or deleted by it), which need no list.
   */
  finish(committedList: string, gone?: readonly string[]): Promise<void>;
}

export function openIntentLog(options: {
  blobs: BlobStore;
  locations: LocationMapper;
  now: () => number;
}): IntentLog {
  const { blobs, locations } = options;
  const createdAt = options.now();
  const op = objectNonce(createdAt);
  let seq = 0;
  let tableLocation: string | undefined;
  const intentKeys: string[] = [];
  const data = new Set<string>();
  const manifests = new Set<string>();
  const lists: IntentRecord["lists"] = [];
  let listKey: string | undefined;
  const key = (location: string) => locations.toKey(location);
  return {
    async declare(location, declaration) {
      tableLocation = location;
      const record: IntentRecord = {
        v: INTENT_VERSION,
        op,
        createdAt,
        data: (declaration.data ?? []).map(key),
        manifests: (declaration.manifests ?? []).map(key),
        lists: declaration.list
          ? [
              {
                key: key(declaration.list.path),
                manifests: declaration.list.manifests.map(key),
                data: declaration.list.data.map(key),
              },
            ]
          : [],
      };
      if (
        record.data.length + record.manifests.length + record.lists.length ===
        0
      )
        return;
      const intentKey = keyUnder(
        locations,
        location,
        `errtraq/intents/${op}/${String(++seq).padStart(4, "0")}.json`,
      );
      const bytes = encoder.encode(JSON.stringify(record));
      await blobs.put(intentKey, bytes, {
        contentType: "application/json",
        size: bytes.byteLength,
      });
      intentKeys.push(intentKey);
      if (record.lists.length > 0) listKey = intentKey;
      for (const k of record.data) data.add(k);
      for (const k of record.manifests) manifests.add(k);
      lists.push(...record.lists);
    },
    async finish(committedList, gone = []) {
      if (tableLocation === undefined || intentKeys.length === 0) return;
      const committed = key(committedList);
      const only = lists[0];
      if (lists.length !== 1 || !only || only.key !== committed) return;
      const named = new Set([
        ...only.manifests,
        ...only.data,
        ...gone.map(key),
      ]);
      for (const k of [...data, ...manifests]) if (!named.has(k)) return;
      // The record that names the committed list goes last (and a failed delete stops the rest),
      // so what is left always includes the witness: records without it would read as "never
      // committed" and the sweep would delete live objects.
      const witness = listKey;
      const ordered = [
        ...intentKeys.filter((k) => k !== witness),
        ...intentKeys.filter((k) => k === witness),
      ];
      for (const intentKey of ordered) {
        try {
          await blobs.delete(intentKey);
        } catch {
          return; // the sweep resolves it
        }
      }
    },
  };
}

// ------------------------------------------------------------ small state objects

const EXPIRY_KEY =
  /\/errtraq\/intent-state\/expiries\/([0-9a-f]{12})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
/** Expiry markers pruned per sweep call. */
const MAX_PRUNED_MARKERS = 10;

/**
 * Note that an expiry is about to remove snapshots committed up to `cutoffMs`: one new immutable
 * object per expiry, named by the cutoff (`expiries/<12 hex digits of cutoffMs>-<uuid>.json`).
 * Expiries of different projects run concurrently under different leases, so a marker is never
 * read-modify-written: the effective cutoff is the maximum over the names, and no writer can
 * lower it.
 */
export async function recordExpiry(
  blobs: BlobStore,
  locations: LocationMapper,
  tableLocation: string,
  cutoffMs: number,
): Promise<void> {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0)
    throw new Error(`Invalid expiry cutoff ${cutoffMs}`);
  const key = keyUnder(
    locations,
    tableLocation,
    `errtraq/intent-state/expiries/${objectNonce(cutoffMs)}.json`,
  );
  const bytes = encoder.encode(JSON.stringify({ v: 1, cutoffMs }));
  await blobs.put(key, bytes, {
    contentType: "application/json",
    size: bytes.byteLength,
  });
}

/**
 * The effective expiry cutoff: the maximum over the marker names, `undefined` with none,
 * `"corrupt"` when any name does not parse (treated as an expiry reaching back for ever).
 */
async function readExpiries(
  blobs: BlobStore,
  prefix: string,
): Promise<{
  cutoff: number | undefined | "corrupt";
  markers: Array<{ key: string; cutoffMs: number }>;
}> {
  const markers: Array<{ key: string; cutoffMs: number }> = [];
  let corrupt = false;
  let cursor: Cursor | undefined;
  do {
    const page = await blobs.list(prefix, cursor, LIST_PAGE);
    for (const key of page.items) {
      const match = EXPIRY_KEY.exec(key);
      if (match)
        markers.push({
          key,
          cutoffMs: Number.parseInt(match[1] as string, 16),
        });
      else corrupt = true;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  if (corrupt) return { cutoff: "corrupt", markers };
  return {
    cutoff: markers.length
      ? Math.max(...markers.map((m) => m.cutoffMs))
      : undefined,
    markers,
  };
}

export async function readFullSweepAt(
  blobs: BlobStore,
  locations: LocationMapper,
  tableLocation: string,
): Promise<number | undefined> {
  const body = await blobs.get(
    keyUnder(locations, tableLocation, "errtraq/intent-state/full-sweep.json"),
  );
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(decoder.decode(await readAllBytes(body))) as {
      v?: unknown;
      at?: unknown;
    };
    if (parsed.v === 1 && Number.isFinite(parsed.at))
      return parsed.at as number;
  } catch {
    // an unreadable marker means "due"
  }
  return undefined;
}

export async function writeFullSweepAt(
  blobs: BlobStore,
  locations: LocationMapper,
  tableLocation: string,
  at: number,
): Promise<void> {
  const bytes = encoder.encode(JSON.stringify({ v: 1, at }));
  await blobs.put(
    keyUnder(locations, tableLocation, "errtraq/intent-state/full-sweep.json"),
    bytes,
    { contentType: "application/json", size: bytes.byteLength },
  );
}

// ------------------------------------------------------------ reading records

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : undefined;
}

/** A record, or undefined for anything unparseable or of another version. */
export function parseIntent(bytes: Uint8Array): IntentRecord | undefined {
  try {
    const raw = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
    if (raw.v !== INTENT_VERSION || typeof raw.op !== "string")
      return undefined;
    if (!Number.isSafeInteger(raw.createdAt)) return undefined;
    const data = strings(raw.data);
    const manifests = strings(raw.manifests);
    if (!data || !manifests || !Array.isArray(raw.lists)) return undefined;
    const lists: IntentRecord["lists"] = [];
    for (const entry of raw.lists as Array<Record<string, unknown>>) {
      const m = strings(entry?.manifests);
      const d = strings(entry?.data);
      if (typeof entry?.key !== "string" || !m || !d) return undefined;
      lists.push({ key: entry.key, manifests: m, data: d });
    }
    return {
      v: INTENT_VERSION,
      op: raw.op,
      createdAt: raw.createdAt as number,
      data,
      manifests,
      lists,
    };
  } catch {
    return undefined;
  }
}

interface OperationKeys {
  op: string;
  createdAt: number;
  intentKeys: string[];
}

/**
 * The operations under the intent prefix, oldest first. With `stopAtLive` the walk ends at the
 * first operation younger than `graceMs` (every later one is younger still), and with `max` after
 * that many operations, so the per-tick path reads a bounded part of the listing.
 */
async function listOperations(
  blobs: BlobStore,
  prefix: string,
  options: { now: number; graceMs: number; max?: number; stopAtLive: boolean },
): Promise<{ operations: OperationKeys[]; unparsed: string[] }> {
  const operations = new Map<string, OperationKeys>();
  const unparsed: string[] = [];
  let cursor: Cursor | undefined;
  outer: do {
    const page = await blobs.list(prefix, cursor, LIST_PAGE);
    for (const key of page.items) {
      const match = INTENT_KEY.exec(key);
      if (!match) {
        unparsed.push(key);
        continue;
      }
      const op = match[1] as string;
      const createdAt = Number.parseInt(match[2] as string, 16);
      if (options.stopAtLive && options.now - createdAt < options.graceMs)
        break outer;
      let entry = operations.get(op);
      if (!entry) {
        if (options.max !== undefined && operations.size >= options.max)
          break outer;
        entry = { op, createdAt, intentKeys: [] };
        operations.set(op, entry);
      }
      entry.intentKeys.push(key);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { operations: [...operations.values()], unparsed };
}

async function readRecords(
  blobs: BlobStore,
  operation: OperationKeys,
): Promise<Array<{ key: string; record: IntentRecord }> | undefined> {
  const records: Array<{ key: string; record: IntentRecord }> = [];
  for (const key of operation.intentKeys) {
    const body = await blobs.get(key);
    if (!body) continue; // deleted meanwhile
    const record = parseIntent(await readAllBytes(body));
    if (!record || record.op !== operation.op) return undefined;
    records.push({ key, record });
  }
  return records;
}

function keysOf(entries: ReadonlyArray<{ record: IntentRecord }>): {
  data: Set<string>;
  manifests: Set<string>;
  lists: Set<string>;
} {
  const data = new Set<string>();
  const manifests = new Set<string>();
  const lists = new Set<string>();
  for (const { record } of entries) {
    for (const k of record.data) data.add(k);
    for (const k of record.manifests) manifests.add(k);
    for (const list of record.lists) {
      lists.add(list.key);
      for (const k of list.data) data.add(k);
      for (const k of list.manifests) manifests.add(k);
    }
  }
  return { data, manifests, lists };
}

// ------------------------------------------------------------ the per-tick sweep

/**
 * Move an operation's records aside (`errtraq/intents-corrupt/`) once it has been reported, so
 * unreadable operations cannot fill the per-tick budget. Best effort: a failure leaves them in
 * place, to be reported again.
 */
async function quarantine(
  blobs: BlobStore,
  prefix: string,
  quarantinePrefix: string,
  operation: OperationKeys,
): Promise<void> {
  try {
    for (const key of operation.intentKeys) {
      const body = await blobs.get(key);
      if (body) {
        const bytes = await readAllBytes(body);
        await blobs.put(quarantinePrefix + key.slice(prefix.length), bytes, {
          contentType: "application/json",
          size: bytes.byteLength,
        });
      }
      await blobs.delete(key);
    }
  } catch {
    // reported again next call
  }
}

export interface IntentSweepOptions {
  blobs: BlobStore;
  locations: LocationMapper;
  metadata: TableMetadata;
  /** Minimum age of an operation (from its id); the caller's grace exceeds the lease timeout. */
  graceMs: number;
  /** Snapshot retention of the table's expiry. */
  retentionMs: number;
  retentionMarginMs?: number;
  /** Operations handled per call. */
  maxIntents?: number;
  now: () => number;
}

export interface IntentSweepResult {
  /** Operations resolved (their intents deleted). */
  resolved: number;
  /** Of those, operations whose commit was found in the metadata. */
  committed: number;
  /** Warehouse keys deleted. */
  deleted: string[];
  /** Operations left alone because they are older than the retention window minus the margin. */
  expired: string[];
  /** Operations whose witness is missing while an expiry may have removed it. */
  undecided: string[];
  /** Intent keys that are unreadable, of another version, or name foreign objects. */
  corrupt: string[];
  /** Operations whose deletes failed; retried by the next call. */
  failed: string[];
}

function keyOfLocation(
  locations: LocationMapper,
  location: string,
): string | undefined {
  try {
    return locations.toKey(location);
  } catch {
    return undefined;
  }
}

export async function sweepIntents(
  options: IntentSweepOptions,
): Promise<IntentSweepResult> {
  const { blobs, locations, metadata } = options;
  if (!metadata.location) throw new Error("Table metadata has no location");
  const now = options.now();
  const result: IntentSweepResult = {
    resolved: 0,
    committed: 0,
    deleted: [],
    expired: [],
    undecided: [],
    corrupt: [],
    failed: [],
  };
  const dataPrefix = prefixOf(locations, metadata.location, "data/");
  const metadataPrefix = prefixOf(locations, metadata.location, "metadata/");
  const prefix = prefixOf(locations, metadata.location, "errtraq/intents/");
  const quarantinePrefix = prefixOf(
    locations,
    metadata.location,
    "errtraq/intents-corrupt/",
  );
  const { operations, unparsed } = await listOperations(blobs, prefix, {
    now,
    graceMs: options.graceMs,
    max: options.maxIntents ?? DEFAULT_MAX_INTENTS,
    stopAtLive: true,
  });
  result.corrupt.push(...unparsed);
  const horizon =
    options.retentionMs -
    (options.retentionMarginMs ?? DEFAULT_RETENTION_MARGIN_MS);
  // The effective cutoff is the maximum over the marker names. A marker older than the horizon
  // (plus the skew) can no longer change a decision, because every operation that old is
  // reported `expired` first: those are pruned, a few per call.
  const expiries = await readExpiries(
    blobs,
    prefixOf(locations, metadata.location, "errtraq/intent-state/expiries/"),
  );
  const cutoff = expiries.cutoff;
  let pruned = 0;
  for (const marker of expiries.markers) {
    if (pruned >= MAX_PRUNED_MARKERS) break;
    if (marker.cutoffMs < now - horizon - EXPIRY_SKEW_MS) {
      try {
        await blobs.delete(marker.key);
        pruned++;
      } catch {
        // retried by the next call
      }
    }
  }
  if (operations.length === 0) return result;

  const witnesses = new Set<string>();
  for (const snapshot of metadata.snapshots ?? []) {
    const path = snapshot["manifest-list"];
    const key = path ? keyOfLocation(locations, path) : undefined;
    if (key !== undefined) witnesses.add(key);
  }

  for (const operation of operations) {
    try {
      const records = await readRecords(blobs, operation);
      if (!records) {
        result.corrupt.push(...operation.intentKeys);
        await quarantine(blobs, prefix, quarantinePrefix, operation);
        continue;
      }
      if (now - operation.createdAt >= horizon) {
        result.expired.push(operation.op);
        continue;
      }
      const { data, manifests, lists } = keysOf(records);
      const all = [...data, ...manifests, ...lists];
      const foreign = all.some(
        (key) =>
          !(key.startsWith(dataPrefix) || key.startsWith(metadataPrefix)) ||
          nonceTimestamp(key) === undefined,
      );
      if (foreign) {
        result.corrupt.push(...operation.intentKeys);
        await quarantine(blobs, prefix, quarantinePrefix, operation);
        continue;
      }
      const keep = new Set<string>();
      let committed = false;
      /** The records naming a committed list: the last to go (a partial delete must keep them). */
      const witnessRecords = new Set<string>();
      for (const { key: recordKey, record } of records)
        for (const list of record.lists)
          if (witnesses.has(list.key)) {
            committed = true;
            witnessRecords.add(recordKey);
            keep.add(list.key);
            for (const k of list.manifests) keep.add(k);
            for (const k of list.data) keep.add(k);
          }
      if (!committed) {
        // An expiry cutoff at or after the operation's start may have removed its snapshot.
        if (
          cutoff === "corrupt" ||
          (cutoff !== undefined &&
            cutoff >= operation.createdAt - EXPIRY_SKEW_MS)
        ) {
          result.undecided.push(operation.op);
          continue;
        }
      }
      for (const key of all) {
        if (keep.has(key)) continue;
        await blobs.delete(key);
        result.deleted.push(key);
      }
      for (const key of operation.intentKeys)
        if (!witnessRecords.has(key)) await blobs.delete(key);
      for (const key of witnessRecords) await blobs.delete(key);
      result.resolved++;
      if (committed) result.committed++;
    } catch {
      result.failed.push(operation.op);
    }
  }
  return result;
}

// ------------------------------------------------------------ for the full sweep

export interface IntentView {
  /** Keys named by an operation younger than the grace: the full sweep never touches them. */
  live: Set<string>;
  /** Valid operations past the grace: their keys and their intent objects. */
  old: Array<{ keys: string[]; intentKeys: string[] }>;
}

/** Every operation's keys, for the full sweep (a whole listing of the intent prefix). */
export async function viewIntents(options: {
  blobs: BlobStore;
  locations: LocationMapper;
  tableLocation: string;
  graceMs: number;
  now: number;
}): Promise<IntentView> {
  const { blobs, locations } = options;
  const { operations } = await listOperations(
    blobs,
    prefixOf(locations, options.tableLocation, "errtraq/intents/"),
    { now: options.now, graceMs: options.graceMs, stopAtLive: false },
  );
  const view: IntentView = { live: new Set(), old: [] };
  for (const operation of operations) {
    const records = await readRecords(blobs, operation);
    if (!records) continue; // left alone, as the per-tick sweep does
    const { data, manifests, lists } = keysOf(records);
    const keys = [...data, ...manifests, ...lists];
    if (options.now - operation.createdAt < options.graceMs)
      for (const key of keys) view.live.add(key);
    else view.old.push({ keys, intentKeys: operation.intentKeys });
  }
  return view;
}
