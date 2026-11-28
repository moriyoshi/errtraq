// Opt-in: the native write path over winterbaume (the S3 lane): the archive contract, and host
// DuckDB reading what the Workers code wrote. Same stack as `commit.opt-in.test.ts`.
//
//   export WINTERBAUME_BINARY=<linux winterbaume-server>   # see scripts/archive-local/smoke.mjs
//   docker compose -p errtraq-m6k3 -f docker/archive/compose.yaml -f docker/archive/compose.ports.yaml \
//     up -d --build --wait
//   docker compose -p errtraq-m6k3 -f docker/archive/compose.yaml exec -T runner node bootstrap.mjs
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog pnpm exec vitest run \
//     packages/adapters/archive-iceberg/src/native/store.opt-in
//   docker compose -p errtraq-m6k3 -f docker/archive/compose.yaml down -v
//
// ERRTRAQ_LAKEKEEPER_WAREHOUSE (default `errtraq`), ERRTRAQ_ARCHIVE_S3_ENDPOINT (default
// 127.0.0.1:15555), ERRTRAQ_ARCHIVE_BUCKET (default `errtraq-archive`) and ERRTRAQ_DUCKDB_HOME
// are as for the other opt-in tests.
//
// The read, retention and `deleteWhere` cases of `archiveStoreContract` run for real (M6k4, M6l1). The
// cases that reach `hardErase` or `expireSnapshots` (M6l2) get a `TODO(M6l2)` rejection from the store,
// and this file reports each as SKIPPED (vitest's pending mechanism), never passed.
import { awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type {
  ArchiveStore,
  BlobStore,
  Cursor,
  Day,
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { archiveStoreContract } from "@moriyoshi/errtraq-testing";
import { parquetMetadata } from "hyparquet/src/index.js";
import { afterAll, describe, expect, it, TestRunner, vi } from "vitest";
import { IcebergRestCatalog } from "../catalog/client.js";
import { openDuckDbSession } from "../duckdb/index.js";
import type { EngineSession } from "../duckdb/session.js";
import { configSchema } from "../stack.js";
import { mainSnapshotId } from "./append.js";
import { s3LocationMapper } from "./blob-io.js";
import { readManifest, readManifestList } from "./manifest.js";
import { nonceTimestamp, objectNonce } from "./names.js";
import type { ReadEvent } from "./read.js";
import {
  NativeArchiveNotImplementedError,
  NativeArchiveStore,
} from "./store.js";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const duck = await import("@duckdb/node-api").catch(() => undefined);
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const s3Endpoint = process.env.ERRTRAQ_ARCHIVE_S3_ENDPOINT ?? "127.0.0.1:15555";
const bucket = process.env.ERRTRAQ_ARCHIVE_BUCKET ?? "errtraq-archive";
const credentials = { accessKeyId: "test", secretAccessKey: "test" };
const sessions: EngineSession[] = [];
let counter = 0;

/** A `BlobStore` over the S3 API (path style), for the emulator lane. */
export function s3BlobStore(endpoint: string, name: string): BlobStore {
  const url = (key: string) =>
    `http://${endpoint}/${name}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const request = (
    method: string,
    target: string,
    extra: { body?: Uint8Array; headers?: Record<string, string> } = {},
  ) =>
    awsRequest({
      service: "s3",
      region: "us-east-1",
      method,
      url: target,
      protocol: "s3",
      credentials: async () => credentials,
      allowHttpErrors: true,
      ...extra,
    });
  const ok = async (response: Response, what: string) => {
    if (response.status >= 300)
      throw new Error(`${what}: ${response.status} ${await response.text()}`);
  };
  return {
    async put(key, body) {
      const bytes =
        body instanceof Uint8Array
          ? body
          : new Uint8Array(await new Response(body).arrayBuffer());
      await ok(await request("PUT", url(key), { body: bytes }), `put ${key}`);
    },
    async get(key, options) {
      const range = options?.range;
      const response = await request("GET", url(key), {
        ...(range
          ? {
              headers: {
                Range: `bytes=${range.offset}-${range.length === undefined ? "" : range.offset + range.length - 1}`,
              },
            }
          : {}),
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      await ok(response, `get ${key}`);
      return response.body as ReadableStream<Uint8Array>;
    },
    async head(key) {
      const response = await request("HEAD", url(key));
      if (response.status === 404) return null;
      await ok(response, `head ${key}`);
      return { size: Number(response.headers.get("content-length")) };
    },
    async list(prefix, cursor, limit = 1000) {
      const query = new URLSearchParams({
        "list-type": "2",
        prefix,
        "max-keys": String(Math.min(limit, 1000)),
      });
      if (cursor) query.set("continuation-token", String(cursor));
      const response = await request(
        "GET",
        `http://${endpoint}/${name}?${query.toString()}`,
      );
      const text = await response.text();
      if (response.status >= 300) throw new Error(`list: ${text}`);
      const items = [...text.matchAll(/<Key>([^<]*)<\/Key>/g)].map(
        (m) => m[1] as string,
      );
      const next = /<NextContinuationToken>([^<]*)</.exec(text)?.[1];
      return { items, nextCursor: (next ?? null) as Cursor | null };
    },
    async delete(key) {
      await ok(await request("DELETE", url(key)), `delete ${key}`);
    },
  };
}

/** The contract's cases that need `hardErase` or `expireSnapshots` (M6l2) are pending, not passed. */
export function honestPending(store: NativeArchiveStore): ArchiveStore {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        try {
          return await value.apply(target, args);
        } catch (error) {
          if (error instanceof NativeArchiveNotImplementedError) {
            const test = TestRunner.getCurrentTest();
            if (test) test.context.skip(error.message);
          }
          throw error;
        }
      };
    },
  }) as unknown as ArchiveStore;
}

const day = "2024-03-01" as Day;
const t = (n: number) =>
  `2024-03-01T00:00:${String(n).padStart(2, "0")}.000Z` as Timestamp;
const event = (
  id: string,
  n: number,
  extra: Partial<StoredEvent> = {},
): StoredEvent => ({
  projectId: "1" as ProjectId,
  eventId: id as EventId,
  issueId: "issue" as IssueId,
  timestamp: t(n),
  receivedAt: t(n),
  level: "error",
  tags: { k: `v-${id}` },
  payload: { id },
  ...extra,
});

function parsedConfig(namespace: string, version: 2 | 3) {
  return configSchema.parse({
    catalog: { uri: uri ?? "", warehouse },
    namespace,
    engine: {
      formatVersion: version,
      homeDirectory:
        process.env.ERRTRAQ_DUCKDB_HOME ?? "/tmp/errtraq-duckdb-test",
      s3: {
        endpoint: s3Endpoint,
        urlStyle: "path",
        useSsl: false,
        region: "us-east-1",
      },
    },
  });
}

async function open(version: 2 | 3 = 3, trace?: (event: ReadEvent) => void) {
  const namespace = `m6k3_${Date.now().toString(36)}_${(counter++).toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const blobs = s3BlobStore(s3Endpoint, bucket);
  const catalog = new IcebergRestCatalog({ uri: uri ?? "", warehouse });
  const store = new NativeArchiveStore({
    catalog,
    namespace: [namespace],
    blobs,
    locations: s3LocationMapper({ bucket }),
    formatVersion: version,
    ...(trace ? { trace } : {}),
  });
  expect((await store.ensureTable()).created).toBe(true);
  return { namespace, blobs, catalog, store };
}

afterAll(() => {
  for (const session of sessions) session.close();
});

describe.skipIf(!uri || !duck)("native write path over winterbaume", () => {
  describe("archive contract (hardErase and expireSnapshots cases pending until M6l2)", () => {
    archiveStoreContract(async () => honestPending((await open()).store), {
      rowDelete: "deletion-vector",
    });
  });

  for (const version of [3, 2] as const)
    it(`the native reader reads DuckDB-written files and honours DuckDB's v${version} deletes`, async () => {
      const reads: ReadEvent[] = [];
      const { namespace, store } = await open(version, (e) => reads.push(e));
      await store.append({
        batchId: "n1",
        dayRange: [day, day],
        rows: [
          event("e1", 10),
          event("e2", 20),
          event("e3", 30),
          event("e4", 40),
        ],
      });
      const config = parsedConfig(namespace, version);
      const duckSession = await openDuckDbSession({
        catalog: config.catalog,
        engine: config.engine,
        credentials: async () => credentials,
        region: "us-east-1",
      });
      sessions.push(duckSession);
      const table = `lake."${namespace}".events`;
      const insert = (id: string, n: number) =>
        duckSession.run(
          `INSERT INTO ${table} VALUES ('1','${id}','issue',TIMESTAMPTZ '2024-03-01 00:01:${String(n).padStart(2, "0")}+00',TIMESTAMPTZ '2024-03-01 00:01:${String(n).padStart(2, "0")}+00','error',NULL,NULL,MAP {},NULL,NULL,NULL,NULL,'${JSON.stringify(
            event(id, 0, {
              receivedAt:
                `2024-03-01T00:01:${String(n).padStart(2, "0")}.000Z` as Timestamp,
              timestamp:
                `2024-03-01T00:01:${String(n).padStart(2, "0")}.000Z` as Timestamp,
              tags: {},
            }),
          )}','duck-${id}')`,
        );
      await insert("duck1", 1);
      await insert("duck2", 2);
      const ids = async (order: "asc" | "desc") => {
        const out: string[] = [];
        let cursor: Cursor | undefined;
        for (let i = 0; i < 50; i++) {
          const page = await store.query({
            projectId: "1" as ProjectId,
            order,
            limit: 2,
            ...(cursor ? { cursor } : {}),
          });
          out.push(...page.items.map((e) => e.eventId));
          if (!page.hasMore) break;
          cursor = page.nextCursor as Cursor;
        }
        return out;
      };
      // DuckDB-written data files are read, including their Parquet statistics and codec.
      expect(await ids("asc")).toEqual([
        "e1",
        "e2",
        "e3",
        "e4",
        "duck1",
        "duck2",
      ]);
      expect(
        await store.getEvent(
          "1" as ProjectId,
          "duck1" as EventId,
          `2024-03-01T00:01:01.000Z` as Timestamp,
        ),
      ).toMatchObject({
        eventId: "duck1",
        payload: { id: "duck1" },
      });
      // DuckDB's DELETE writes a deletion vector (v3) or a positional delete file (v2).
      await duckSession.run(
        `DELETE FROM ${table} WHERE event_id IN ('e2', 'duck2')`,
      );
      expect(await ids("asc")).toEqual(["e1", "e3", "e4", "duck1"]);
      expect(await ids("desc")).toEqual(["duck1", "e4", "e3", "e1"]);
      expect(
        await store.getEvent("1" as ProjectId, "e2" as EventId),
      ).toBeNull();
      expect(
        await store.getEvent("1" as ProjectId, "duck2" as EventId),
      ).toBeNull();
      expect(
        await store.getEvent("1" as ProjectId, "e3" as EventId),
      ).toMatchObject({ eventId: "e3" });
      expect(reads.some((r) => r.kind === "delete-file")).toBe(true);
      // DuckDB agrees on what remains.
      const remaining = await duckSession.all(
        `SELECT event_id FROM ${table} ORDER BY received_at, event_id`,
      );
      expect(remaining.map((r) => r.event_id)).toEqual([
        "e1",
        "e3",
        "e4",
        "duck1",
      ]);
      // A range no file overlaps opens no data file.
      reads.length = 0;
      expect(
        (
          await store.query({
            projectId: "1" as ProjectId,
            from: "2030-01-01T00:00:00.000Z" as Timestamp,
          })
        ).items,
      ).toEqual([]);
      expect(reads.filter((r) => r.kind === "data-file")).toHaveLength(0);
      expect(reads.filter((r) => r.kind === "manifest-list")).toHaveLength(1);
    });

  it("host DuckDB honours the deletion vectors the native committer writes, and vectors merge across engines", async () => {
    const reads: ReadEvent[] = [];
    const { namespace, blobs, catalog, store } = await open(3, (e) =>
      reads.push(e),
    );
    const subject = (id: string, n: number, who: string) =>
      event(id, n, { user: { email: who } });
    await store.append({
      batchId: "dv-1",
      dayRange: [day, day],
      rows: [
        subject("e1", 1, "s@example.org"),
        subject("e2", 2, "other@example.org"),
        subject("e3", 3, "s@example.org"),
        subject("e4", 4, "other@example.org"),
        subject("e5", 5, "s@example.org"),
        subject("e6", 6, "other@example.org"),
      ],
    });
    const config = parsedConfig(namespace, 3);
    const duckSession = await openDuckDbSession({
      catalog: config.catalog,
      engine: config.engine,
      credentials: async () => credentials,
      region: "us-east-1",
    });
    sessions.push(duckSession);
    const table = `lake."${namespace}".events`;
    const duckIds = async () =>
      (
        await duckSession.all(
          `SELECT event_id FROM ${table} ORDER BY received_at, event_id`,
        )
      ).map((r) => String(r.event_id));
    const nativeIds = async () =>
      (
        await store.query({
          projectId: "1" as ProjectId,
          order: "asc",
          limit: 100,
        })
      ).items.map((e) => e.eventId);
    const request = (
      erasureId: string,
      selector: Parameters<ArchiveStore["deleteWhere"]>[0]["selector"],
    ) => ({
      erasureId: erasureId as never,
      projectId: "1" as ProjectId,
      selector,
      before: t(59),
    });
    // Native DV first: DuckDB honours it.
    const first = await store.deleteWhere(
      request("dv-a", {
        kind: "reduced",
        keys: [
          { field: "email", version: "identity", digest: "s@example.org" },
        ],
      }),
    );
    expect(first.rowsDeleted).toBe(3);
    expect(await duckIds()).toEqual(["e2", "e4", "e6"]);
    expect(await nativeIds()).toEqual(["e2", "e4", "e6"]);
    // DuckDB deletes one more row of the same data file: its DV merges ours.
    await duckSession.run(`DELETE FROM ${table} WHERE event_id = 'e2'`);
    expect(await duckIds()).toEqual(["e4", "e6"]);
    expect(await nativeIds()).toEqual(["e4", "e6"]);
    // The native committer merges into DuckDB's DV, and DuckDB agrees on the result.
    const second = await store.deleteWhere(
      request("dv-b", { kind: "eventIds", eventIds: ["e4" as EventId] }),
    );
    expect(second.rowsDeleted).toBe(1);
    expect(await duckIds()).toEqual(["e6"]);
    expect(await nativeIds()).toEqual(["e6"]);
    // At most one live DV per data file, whichever engine wrote it.
    const loaded = await catalog.loadTable([namespace], "events", {
      snapshots: "all",
    });
    const head = loaded.metadata.snapshots?.find(
      (x) => String(x["snapshot-id"]) === mainSnapshotId(loaded.metadata),
    );
    const bytes = async (location: string) => {
      const body = await blobs.get(location.replace(`s3://${bucket}/`, ""));
      return new Uint8Array(
        await new Response(body as ReadableStream).arrayBuffer(),
      );
    };
    const list = await readManifestList(
      await bytes(head?.["manifest-list"] as string),
    );
    const live = new Map<string, number>();
    for (const manifest of list.manifests.filter((m) => m.content === 1))
      for (const entry of (
        await readManifest(await bytes(manifest.manifestPath))
      ).entries)
        if (entry.status !== 2)
          live.set(
            entry.dataFile.referencedDataFile as string,
            (live.get(entry.dataFile.referencedDataFile as string) ?? 0) + 1,
          );
    expect(live.size).toBeGreaterThan(0);
    expect([...live.values()].every((n) => n === 1)).toBe(true);
    // A repeated erasure id is a no-op that returns the first result.
    expect(
      await store.deleteWhere(
        request("dv-a", {
          kind: "reduced",
          keys: [
            { field: "email", version: "identity", digest: "s@example.org" },
          ],
        }),
      ),
    ).toEqual(first);
    expect(await duckIds()).toEqual(["e6"]);
  });

  for (const version of [3, 2] as const)
    it(`host DuckDB reads the Workers-written v${version} table, and the files carry no PII statistics`, async () => {
      const { namespace, blobs, catalog, store } = await open(version);
      const rows = [
        event("e3", 30, {
          user: {
            id: "u-secret",
            email: "secret@example.org",
            username: "name",
            ipAddress: "10.1.2.3",
          },
          release: "release-1.2.3-with-a-long-suffix",
          environment: "prod",
          tags: { a: "1", "k 2": "v 2" },
        }),
        event("e1", 10),
        event("e2", 20),
        // a second UTC day in the same batch
        event("n1", 5, {
          receivedAt: "2024-03-02T00:00:05.000Z" as Timestamp,
          timestamp: "2024-03-02T00:00:05.000Z" as Timestamp,
        }),
      ];
      const first = await store.append({
        batchId: "native-1",
        dayRange: [day, "2024-03-02" as Day],
        rows,
      });
      expect(first.rowCount).toBe(4);
      expect(
        await store.append({
          batchId: "native-1",
          dayRange: [day, "2024-03-02" as Day],
          rows,
        }),
      ).toEqual(first);
      expect(await store.hasBatch("native-1", [day, day])).toBe(true);
      expect(
        await store.hasBatch("native-1", [
          "2024-03-03" as Day,
          "2024-03-03" as Day,
        ]),
      ).toBe(false);
      expect(
        [
          ...(await store.batchEventIds("1" as ProjectId, "native-1", [
            day,
            day,
          ])),
        ].sort(),
      ).toEqual(["e1", "e2", "e3"]);

      const config = parsedConfig(namespace, version);
      const reader = await openDuckDbSession({
        catalog: config.catalog,
        engine: config.engine,
        credentials: async () => credentials,
        region: "us-east-1",
      });
      sessions.push(reader);
      const select = (sql: string) => reader.all(sql);
      const table = `lake."${namespace}".events`;
      const got = await select(
        `SELECT event_id, project_id, issue_id, epoch_us(received_at) AS us, user_email, release, tags, archive_batch, typeof(received_at) AS ty FROM ${table} ORDER BY received_at, event_id`,
      );
      expect(got.map((r) => r.event_id)).toEqual(["e1", "e2", "e3", "n1"]);
      expect(got[2]).toMatchObject({
        project_id: "1",
        user_email: "secret@example.org",
        release: "release-1.2.3-with-a-long-suffix",
        archive_batch: "native-1",
      });
      expect(String(got[0]?.ty)).toMatch(/TIME ZONE|WITH TIME ZONE/i);
      expect(Number(got[2]?.us)).toBe(Date.parse(t(30)) * 1000);
      const tags = got[2]?.tags as unknown;
      expect(JSON.stringify(tags)).toContain("k 2");
      expect(JSON.stringify(tags)).toContain("v 2");
      const [{ c }] = (await select(
        `SELECT count(*) AS c FROM ${table} WHERE received_at >= TIMESTAMPTZ '2024-03-02 00:00:00+00'`,
      )) as [{ c: unknown }];
      expect(Number(c)).toBe(1);
      const [{ s }] = (await select(
        `SELECT count(*) AS s FROM iceberg_snapshots(${table})`,
      )) as [{ s: unknown }];
      expect(Number(s)).toBe(1);

      // The data files: field ids are the table's, and no statistics exist on PII or event.
      const loaded = await catalog.loadTable([namespace], "events", {
        snapshots: "all",
      });
      const location = String(loaded.metadata.location).replace(/\/+$/, "");
      const prefix = `${location.replace(`s3://${bucket}/`, "")}/data/`;
      const keys = (await blobs.list(prefix, undefined, 100)).items.filter(
        (k) => k.endsWith(".parquet"),
      );
      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(nonceTimestamp(key)).toBeDefined();
        const body = await blobs.get(key);
        const bytes = new Uint8Array(
          await new Response(body as ReadableStream).arrayBuffer(),
        );
        const footer = parquetMetadata(
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ) as ArrayBuffer,
        );
        expect(
          footer.schema.find((s) => s.name === "project_id")?.field_id,
        ).toBe(1);
        for (const group of footer.row_groups)
          for (const chunk of group.columns) {
            const name = chunk.meta_data?.path_in_schema[0] as string;
            const stats = chunk.meta_data?.statistics;
            if (
              [
                "user_id",
                "user_email",
                "user_name",
                "user_ip",
                "event",
                "tags",
              ].includes(name)
            ) {
              expect(stats?.min_value ?? stats?.min, name).toBeUndefined();
              expect(stats?.max_value ?? stats?.max, name).toBeUndefined();
            }
          }
        // DuckDB's own view of the footer agrees.
        const meta = await select(
          `SELECT path_in_schema, stats_min, stats_max FROM parquet_metadata('s3://${bucket}/${key}')`,
        );
        for (const row of meta) {
          const path = String(row.path_in_schema);
          if (/^(user_|event$|tags)/.test(path)) {
            expect(row.stats_min, path).toBeNull();
            expect(row.stats_max, path).toBeNull();
          }
        }
      }
      // Manifest bounds hold nothing for those columns either: DuckDB's metadata view.
      const bounds = await select(`SELECT * FROM iceberg_metadata(${table})`);
      expect(bounds.length).toBeGreaterThan(0);
      expect(
        JSON.stringify(bounds, (_k, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      ).not.toContain("secret@example.org");

      // DuckDB appends on top, the Workers store appends on top of that, and the totals agree.
      await reader.run(
        `INSERT INTO ${table} VALUES ('1','duck1','issue',TIMESTAMPTZ '2024-03-01 00:01:00+00',TIMESTAMPTZ '2024-03-01 00:01:00+00','error',NULL,NULL,MAP {},NULL,NULL,NULL,NULL,'{"id":"duck1"}','duck-1')`,
      );
      const second = await store.append({
        batchId: "native-2",
        dayRange: [day, day],
        rows: [event("e4", 40)],
      });
      expect(second.snapshotId).not.toBe(first.snapshotId);
      expect(await store.hasBatch("duck-1", [day, day])).toBe(true); // found by archive_batch bounds
      expect(
        await store.batchEventIds("1" as ProjectId, "duck-1", [day, day]),
      ).toEqual(["duck1"]);
      const [{ total }] = (await reader.all(
        `SELECT count(*) AS total FROM ${table}`,
      )) as [{ total: unknown }];
      expect(Number(total)).toBe(6);

      // The orphan sweep over a real listing: an aged orphan goes, every referenced file stays.
      const orphan = `${prefix}received_at_day=2024-03-01/${objectNonce(Date.now() - 2 * 3_600_000)}.parquet`;
      await blobs.put(orphan, new Uint8Array([1, 2, 3]));
      const swept = await store.sweepOrphans();
      expect(swept.deleted).toEqual([orphan]);
      expect(await blobs.head(orphan)).toBeNull();
      const [{ after }] = (await reader.all(
        `SELECT count(*) AS after FROM ${table}`,
      )) as [{ after: unknown }];
      expect(Number(after)).toBe(6);
    });
});
