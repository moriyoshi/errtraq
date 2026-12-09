import {
  type ParquetQueryFilter,
  parquetReadObjects,
} from "hyparquet/src/index.js";
import { parquetWriteBuffer } from "hyparquet-writer/src/index.js";
import { decodeCursor, encodeCursor, pageLimit } from "./cursor.js";
import type {
  Cursor,
  Day,
  Page,
  ProjectId,
  ReducedSubjectKey,
  SubjectEntry,
  SubjectEventRef,
  SubjectManifestRef,
  Timestamp,
} from "./domain.js";
import {
  BlobCorruptError,
  InvalidCursorError,
  SubjectLeaseLostError,
} from "./errors.js";
import type {
  BlobStore,
  MetaRepo,
  ProjectLeaseToken,
  SubjectIndex,
} from "./ports.js";

/** The blob-key prefix of the subject index (the `subject-index` blob purpose). */
export const SUBJECT_INDEX_PREFIX = "subject-index/";
const LAYOUT = `${SUBJECT_INDEX_PREFIX}v1/p/`;
const DEFAULT_SEGMENT_ROWS = 100_000;
const DEFAULT_ROW_GROUP_ROWS = 8192;
const REMOVAL_BATCH = 10_000;
const MANIFEST_VERSION = 1;
const encoder = new TextEncoder();

type Kind = "append" | "compact" | "tombstone" | "manifest";
const KINDS: readonly Kind[] = ["append", "compact", "tombstone", "manifest"];

/** One Parquet row of an append or compact file: a reduced identity field of one event. */
interface Row {
  field: string;
  version: string;
  digest: string;
  receivedAt: string;
  eventId: string;
  issueId: string;
}

interface ManifestBody {
  v: number;
  /** The published compact files of the day (the only compact files lookups read). */
  compact: string[];
  /** The append files the compaction captured (deleted after publication). */
  inputs: string[];
}

interface DayFiles {
  append: string[];
  compact: string[];
  tombstone: string[];
  manifest: string[];
}

export interface ParquetSubjectIndexOptions {
  blobs: BlobStore;
  /** The manifest reference and the archive lease fence (`ArchiveState`). */
  meta: Pick<
    MetaRepo,
    "getArchiveState" | "getSubjectManifest" | "compareAndSetSubjectManifest"
  >;
  /** Rows per compact file; a larger day is split into deterministic segments. */
  compactSegmentRows?: number;
  /** Target rows per row group (the unit of statistics and bloom pruning). */
  rowGroupRows?: number;
  /**
   * Also fetch the per-row-group bloom filters of the digest column on lookup. Default off:
   * compact files are sorted by digest, so row-group statistics already isolate a key, and the
   * reader coalesces bloom reads into one request that spans a small file (measured: no byte
   * saving below roughly 2 MB). The filters are always written; a lookup is exact either way.
   */
  bloomFilters?: boolean;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const rowKey = (row: Row) =>
  [
    row.field,
    row.version,
    row.digest,
    row.receivedAt,
    row.eventId,
    row.issueId,
  ].join("\u0000");
const compareRows = (a: Row, b: Row) =>
  compare(a.digest, b.digest) ||
  compare(a.field, b.field) ||
  compare(a.version, b.version) ||
  compare(a.receivedAt, b.receivedAt) ||
  compare(a.eventId, b.eventId) ||
  compare(a.issueId, b.issueId);
const subjectKey = (key: ReducedSubjectKey) =>
  [key.field, key.version, key.digest].join("\u0000");
const dayOf = (timestamp: string) => timestamp.slice(0, 10) as Day;

async function sha256Hex(parts: readonly string[]): Promise<string> {
  // Length-framed so that no two part lists share a preimage.
  const chunks = parts.map((part) => encoder.encode(part));
  const total = chunks.reduce((sum, chunk) => sum + 4 + chunk.length, 0);
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const chunk of chunks) {
    view.setUint32(offset, chunk.length);
    bytes.set(chunk, offset + 4);
    offset += 4 + chunk.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function canonical(rows: readonly Row[]): Row[] {
  const sorted = [...rows].sort(compareRows);
  const out: Row[] = [];
  let last: string | undefined;
  for (const row of sorted) {
    const key = rowKey(row);
    if (key === last) continue;
    last = key;
    out.push(row);
  }
  return out;
}

/**
 * The Parquet-on-BlobStore `SubjectIndex` (SUBJECT_INDEX_DESIGN.md).
 *
 * Layout under `subject-index/v1/p/<project>/d/<day>/`: immutable `append/` files (one per
 * consumer delivery group, named by delivery batch and content), `compact/` files published by a
 * manifest, `tombstone/` files that mask removed events, and content-addressed `manifest/`
 * bodies. The manifest reference lives in `MetaRepo` and is replaced by a CAS that is fenced by
 * the archive lease; blob puts are whole-object and a name determines its content, so repeating a
 * write is harmless. Lookups read the manifest's compact files plus every append file (a
 * crash between publication and cleanup leaves duplicates, which are deduplicated) and drop
 * tombstoned events; a missing or corrupt object raises rather than counting as empty. Bloom
 * filters and statistics only prune row groups and are never a correctness filter: an
 * unreadable filter falls back to a full read followed by the same exact match.
 */
export class ParquetSubjectIndex implements SubjectIndex {
  private readonly blobs: BlobStore;
  private readonly meta: ParquetSubjectIndexOptions["meta"];
  private readonly segmentRows: number;
  private readonly rowGroupRows: number;
  private readonly bloomFilters: boolean;

  constructor(options: ParquetSubjectIndexOptions) {
    this.blobs = options.blobs;
    this.meta = options.meta;
    this.segmentRows = options.compactSegmentRows ?? DEFAULT_SEGMENT_ROWS;
    this.rowGroupRows = options.rowGroupRows ?? DEFAULT_ROW_GROUP_ROWS;
    this.bloomFilters = options.bloomFilters ?? false;
    for (const value of [this.segmentRows, this.rowGroupRows])
      if (!Number.isSafeInteger(value) || value < 1)
        throw new RangeError("Subject index sizes must be positive integers");
  }

  private projectPrefix(projectId: ProjectId): string {
    return `${LAYOUT}${encodeURIComponent(projectId)}/d/`;
  }
  private dayPrefix(projectId: ProjectId, day: string): string {
    return `${this.projectPrefix(projectId)}${day}/`;
  }

  // ---- append -------------------------------------------------------------------------------

  async append(
    entries: readonly SubjectEntry[],
    deliveryIds: readonly string[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const groups = new Map<string, Row[]>();
    for (const entry of entries) {
      const bucket = `${entry.projectId}\u0000${dayOf(entry.receivedAt)}`;
      const rows = groups.get(bucket) ?? [];
      rows.push({
        field: entry.subject.field,
        version: entry.subject.version,
        digest: entry.subject.digest,
        receivedAt: entry.receivedAt,
        eventId: entry.eventId,
        issueId: entry.issueId,
      });
      groups.set(bucket, rows);
    }
    const batchHash = await sha256Hex([...new Set(deliveryIds)].sort(compare));
    for (const [bucket, rows] of [...groups].sort(([a], [b]) =>
      compare(a, b),
    )) {
      const [projectId, day] = bucket.split("\u0000") as [ProjectId, string];
      const sorted = canonical(rows);
      const contentHash = await sha256Hex(sorted.map(rowKey));
      await this.blobs.put(
        `${this.dayPrefix(projectId, day)}append/${batchHash}-${contentHash}.parquet`,
        this.encodeRows(sorted),
        { contentType: "application/vnd.apache.parquet" },
      );
    }
  }

  // ---- lookup -------------------------------------------------------------------------------

  async lookup(
    projectId: ProjectId,
    keys: readonly ReducedSubjectKey[],
    before: Timestamp,
    options: { lease?: ProjectLeaseToken; cursor?: Cursor; limit?: number },
  ): Promise<Page<SubjectEventRef>> {
    if (options.lease) await this.checkLease(projectId, options.lease);
    const limit = pageLimit(options.limit);
    const wanted = new Set(keys.map(subjectKey));
    const scope = JSON.stringify([
      "subject-index",
      projectId,
      [...wanted].sort(compare),
      before,
    ]);
    const after = decodeCursor(options.cursor, scope);
    if (
      after &&
      (after.length !== 2 ||
        typeof after[0] !== "string" ||
        typeof after[1] !== "string")
    )
      throw new InvalidCursorError("Invalid cursor");
    if (wanted.size === 0) return { items: [], nextCursor: null };
    const digests = [...new Set(keys.map((key) => key.digest))];
    const lastDay = dayOf(before);
    const firstDay = after ? dayOf(after[0] as string) : undefined;
    const days = await this.listDays(projectId);
    const refs: SubjectEventRef[] = [];
    for (const day of [...days.keys()].sort(compare)) {
      if (day > lastDay || (firstDay !== undefined && day < firstDay)) continue;
      const files = days.get(day) as DayFiles;
      const removed = await this.readTombstones(files.tombstone);
      const manifest = await this.readManifest(projectId, day);
      const found = new Map<string, SubjectEventRef>();
      const sources = [...files.append, ...(manifest?.compact ?? [])];
      for (const key of sources)
        for (const row of await this.readRows(key, digests)) {
          if (
            row.receivedAt > before ||
            removed.has(row.eventId) ||
            !wanted.has(subjectKey(row as ReducedSubjectKey))
          )
            continue;
          found.set(row.eventId, {
            projectId,
            issueId: row.issueId as SubjectEventRef["issueId"],
            eventId: row.eventId as SubjectEventRef["eventId"],
            receivedAt: row.receivedAt as Timestamp,
          });
        }
      refs.push(...found.values());
    }
    const ordered = [
      ...new Map(refs.map((ref) => [ref.eventId, ref] as const)).values(),
    ]
      .sort(
        (a, b) =>
          compare(a.receivedAt, b.receivedAt) || compare(a.eventId, b.eventId),
      )
      .filter(
        (ref) =>
          !after ||
          ref.receivedAt > (after[0] as string) ||
          (ref.receivedAt === after[0] && ref.eventId > (after[1] as string)),
      );
    const items = ordered.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        ordered.length > limit && last
          ? encodeCursor(scope, [last.receivedAt, last.eventId])
          : null,
    };
  }

  // ---- remove -------------------------------------------------------------------------------

  async remove(
    projectId: ProjectId,
    refs: readonly SubjectEventRef[],
  ): Promise<void> {
    // A tombstone belongs to the day its event was indexed under, so a day is self-contained.
    const byDay = new Map<string, Set<string>>();
    for (const ref of refs) {
      const set = byDay.get(dayOf(ref.receivedAt)) ?? new Set<string>();
      set.add(ref.eventId);
      byDay.set(dayOf(ref.receivedAt), set);
    }
    for (const [day, ids] of [...byDay].sort(([a], [b]) => compare(a, b))) {
      const sorted = [...ids].sort(compare);
      for (let offset = 0; offset < sorted.length; offset += REMOVAL_BATCH) {
        const batch = sorted.slice(offset, offset + REMOVAL_BATCH);
        const removalHash = await sha256Hex(batch);
        await this.blobs.put(
          `${this.dayPrefix(projectId, day)}tombstone/${removalHash}.parquet`,
          new Uint8Array(
            parquetWriteBuffer({
              columnData: [{ name: "event_id", data: batch, type: "STRING" }],
              createdBy: "errtraq",
            }),
          ),
          { contentType: "application/vnd.apache.parquet" },
        );
      }
    }
  }

  // ---- compact ------------------------------------------------------------------------------

  async compact(
    projectId: ProjectId,
    day: Day,
    lease: ProjectLeaseToken,
  ): Promise<void> {
    await this.checkLease(projectId, lease);
    const files = (await this.listDays(projectId)).get(day);
    if (!files) return;
    const current = await this.meta.getSubjectManifest(projectId, day);
    const old = current ? await this.readManifestBody(current) : null;
    // Capture the completed append files now; later appends stay visible under `append/`.
    const inputs = [...files.append].sort(compare);
    // Nothing appended since the last publication and nothing removed: already compact.
    if (inputs.length === 0 && files.tombstone.length === 0) return;
    const removed = await this.readTombstones(files.tombstone);
    const surviving: Row[] = [];
    let dirty = inputs.length > 0;
    for (const key of [...(old?.compact ?? []), ...inputs])
      for (const row of await this.readRows(key)) {
        if (removed.has(row.eventId)) {
          dirty = true;
          continue;
        }
        surviving.push(row);
      }
    if (!dirty) return;
    const rows = canonical(surviving);
    const compactKeys: string[] = [];
    for (let offset = 0; offset < rows.length; offset += this.segmentRows) {
      const segment = rows.slice(offset, offset + this.segmentRows);
      const key = `${this.dayPrefix(projectId, day)}compact/${await sha256Hex(segment.map(rowKey))}.parquet`;
      await this.blobs.put(key, this.encodeRows(segment), {
        contentType: "application/vnd.apache.parquet",
      });
      compactKeys.push(key);
    }
    const body: ManifestBody = {
      v: MANIFEST_VERSION,
      compact: compactKeys,
      inputs,
    };
    const next = await this.putManifestBody(projectId, day, body);
    // Verify what is about to be published, then publish; a stale holder fails the fence here.
    for (const key of compactKeys)
      if (!(await this.blobs.head(key)))
        throw new BlobCorruptError(
          "A compact file vanished before publication",
        );
    const ref: SubjectManifestRef = {
      projectId,
      day,
      version: current ? current.version + 1 : 0,
      blobKey: next,
    };
    await this.meta.compareAndSetSubjectManifest(
      projectId,
      day,
      current ? current.version : null,
      ref,
      lease,
    );
    // Cleanup deletes only what the published manifest superseded or captured, and stops as soon
    // as the lease or the published reference is no longer ours.
    const superseded = [
      ...inputs,
      ...(old?.compact ?? []).filter((key) => !compactKeys.includes(key)),
      ...(current && current.blobKey !== next ? [current.blobKey] : []),
    ];
    await this.cleanup(projectId, day, ref, lease, superseded);
  }

  private async cleanup(
    projectId: ProjectId,
    day: Day,
    published: SubjectManifestRef,
    lease: ProjectLeaseToken,
    keys: readonly string[],
  ): Promise<void> {
    for (const key of keys) {
      try {
        await this.checkLease(projectId, lease);
      } catch (error) {
        if (error instanceof SubjectLeaseLostError) return;
        throw error;
      }
      const now = await this.meta.getSubjectManifest(projectId, day);
      if (!now || now.version !== published.version) return;
      await this.blobs.delete(key);
    }
  }

  // ---- expire -------------------------------------------------------------------------------

  /** Resolves to the number of days this call expired (a day expired earlier, left with only its empty manifest, does not count). */
  async expire(
    projectId: ProjectId,
    beforeDay: Day,
    lease: ProjectLeaseToken,
  ): Promise<number> {
    await this.checkLease(projectId, lease);
    let expired = 0;
    for (const [day, files] of [...(await this.listDays(projectId))].sort(
      ([a], [b]) => compare(a, b),
    )) {
      if (day >= beforeDay) continue;
      const current = await this.meta.getSubjectManifest(projectId, day);
      const old = current ? await this.readManifestBody(current) : null;
      let keep: string | undefined = current?.blobKey;
      let published: SubjectManifestRef | undefined = current ?? undefined;
      const everything = [
        ...files.append,
        ...files.compact,
        ...files.tombstone,
        ...files.manifest,
      ];
      if (current && old && (old.compact.length > 0 || old.inputs.length > 0)) {
        // Publish an empty manifest first, so that a late append to this day never meets a
        // reference to deleted files.
        keep = await this.putManifestBody(projectId, day, {
          v: MANIFEST_VERSION,
          compact: [],
          inputs: [],
        });
        published = {
          projectId,
          day,
          version: current.version + 1,
          blobKey: keep,
        };
        await this.meta.compareAndSetSubjectManifest(
          projectId,
          day,
          current.version,
          published,
          lease,
        );
      }
      const doomed = everything.filter((key) => key !== keep);
      if (doomed.length === 0) continue;
      if (!published) for (const key of doomed) await this.blobs.delete(key);
      else await this.cleanup(projectId, day, published, lease, doomed);
      expired++;
    }
    return expired;
  }

  /** The UTC days that hold any index file of the project, ascending (for maintenance). */
  async days(projectId: ProjectId): Promise<Day[]> {
    return [...(await this.listDays(projectId)).keys()].sort(compare);
  }

  // ---- helpers ------------------------------------------------------------------------------

  private async checkLease(
    projectId: ProjectId,
    lease: ProjectLeaseToken,
  ): Promise<void> {
    if (lease.projectId !== projectId)
      throw new RangeError("The lease belongs to another project");
    const state = await this.meta.getArchiveState(projectId);
    if (
      !state ||
      state.version !== lease.version ||
      state.lease?.owner !== lease.owner
    )
      throw new SubjectLeaseLostError("The archive lease is no longer current");
  }

  private async listDays(projectId: ProjectId): Promise<Map<Day, DayFiles>> {
    const prefix = this.projectPrefix(projectId);
    const days = new Map<Day, DayFiles>();
    let cursor: Cursor | undefined;
    do {
      const page = await this.blobs.list(prefix, cursor, 1000);
      for (const key of page.items) {
        const [day, kind] = key.slice(prefix.length).split("/");
        if (
          !day ||
          !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
          !KINDS.includes(kind as Kind)
        )
          continue;
        const files = days.get(day as Day) ?? {
          append: [],
          compact: [],
          tombstone: [],
          manifest: [],
        };
        files[kind as Kind].push(key);
        days.set(day as Day, files);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return days;
  }

  private async readManifest(
    projectId: ProjectId,
    day: Day,
  ): Promise<ManifestBody | null> {
    const ref = await this.meta.getSubjectManifest(projectId, day);
    return ref ? this.readManifestBody(ref) : null;
  }

  private async readManifestBody(
    ref: SubjectManifestRef,
  ): Promise<ManifestBody> {
    const body = await this.blobs.get(ref.blobKey);
    if (!body) throw new BlobCorruptError("A subject manifest is missing");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(await readAll(body)));
    } catch {
      throw new BlobCorruptError("A subject manifest is corrupt");
    }
    const parsed = value as Partial<ManifestBody> | null;
    if (
      !parsed ||
      parsed.v !== MANIFEST_VERSION ||
      !Array.isArray(parsed.compact) ||
      !Array.isArray(parsed.inputs) ||
      ![...parsed.compact, ...parsed.inputs].every(
        (key) => typeof key === "string",
      )
    )
      throw new BlobCorruptError("A subject manifest is corrupt");
    return parsed as ManifestBody;
  }

  private async putManifestBody(
    projectId: ProjectId,
    day: Day,
    body: ManifestBody,
  ): Promise<string> {
    const text = JSON.stringify(body);
    const key = `${this.dayPrefix(projectId, day)}manifest/${await sha256Hex([text])}.json`;
    await this.blobs.put(key, encoder.encode(text), {
      contentType: "application/json",
    });
    return key;
  }

  private async readTombstones(keys: readonly string[]): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const key of keys)
      for (const row of await this.readParquet(key))
        ids.add(String(row.event_id));
    return ids;
  }

  /** Every row of a file, or (with `digests`) those whose digest might match, never fewer. */
  private async readRows(key: string, digests?: string[]): Promise<Row[]> {
    const toRow = (raw: Record<string, unknown>): Row => ({
      field: String(raw.field),
      version: String(raw.version),
      digest: String(raw.digest),
      receivedAt: String(raw.received_at),
      eventId: String(raw.event_id),
      issueId: String(raw.issue_id),
    });
    if (digests) {
      try {
        return (
          await this.readParquet(
            key,
            { digest: { $in: digests } },
            this.bloomFilters,
          )
        ).map(toRow);
      } catch {
        // A filter or bloom problem falls back to reading everything; the caller matches exactly.
      }
    }
    return (await this.readParquet(key)).map(toRow);
  }

  private async readParquet(
    key: string,
    filter?: ParquetQueryFilter,
    useBloomFilters = false,
  ): Promise<Record<string, unknown>[]> {
    const head = await this.blobs.head(key);
    if (!head) throw new BlobCorruptError("A subject index file is missing");
    const blobs = this.blobs;
    const file = {
      byteLength: head.size,
      async slice(start: number, end?: number) {
        const stop = Math.min(end ?? head.size, head.size);
        if (stop <= start) return new ArrayBuffer(0);
        const body = await blobs.get(key, {
          range: { offset: start, length: stop - start },
        });
        if (!body) throw new BlobCorruptError("A subject index file vanished");
        const bytes = await readAll(body);
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
      },
    };
    try {
      return (await parquetReadObjects({
        file,
        ...(filter ? { filter, useBloomFilters } : {}),
      })) as Record<string, unknown>[];
    } catch (error) {
      if (filter) throw error;
      throw new BlobCorruptError("A subject index file is corrupt");
    }
  }

  private encodeRows(rows: readonly Row[]): Uint8Array {
    const column = (pick: (row: Row) => string) => rows.map(pick);
    const buffer = parquetWriteBuffer({
      columnData: [
        {
          name: "digest",
          data: column((row) => row.digest),
          type: "STRING",
          bloomFilter: true,
        },
        { name: "field", data: column((row) => row.field), type: "STRING" },
        { name: "version", data: column((row) => row.version), type: "STRING" },
        {
          name: "received_at",
          data: column((row) => row.receivedAt),
          type: "STRING",
        },
        {
          name: "event_id",
          data: column((row) => row.eventId),
          type: "STRING",
        },
        {
          name: "issue_id",
          data: column((row) => row.issueId),
          type: "STRING",
        },
      ],
      rowGroupSize: this.rowGroupRows,
      statisticsTruncateLength: Number.POSITIVE_INFINITY,
      createdBy: "errtraq",
    });
    return new Uint8Array(buffer);
  }
}

/** Builds the Parquet index of a function that touches it (see `SubjectRuntimeOptions.createIndex`). */
export type SubjectIndexFactory = (
  options: ParquetSubjectIndexOptions,
) => ParquetSubjectIndex;

/** The factory a function that appends to, looks up or maintains the index passes to the runtime. */
export const createParquetSubjectIndex: SubjectIndexFactory = (options) =>
  new ParquetSubjectIndex(options);
