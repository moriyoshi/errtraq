// Opt-in: the full ArchiveStore contract against the DuckDB engine, Lakekeeper and winterbaume.
//
//   export WINTERBAUME_BINARY=<linux winterbaume-server>   # see scripts/archive-local/smoke.mjs
//   docker compose -p errtraq-archive -f docker/archive/compose.yaml \
//     -f docker/archive/compose.ports.yaml up -d --build --wait
//   docker compose -p errtraq-archive -f docker/archive/compose.yaml exec -T runner node bootstrap.mjs
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog pnpm exec vitest run duckdb/lakekeeper.opt-in
//   docker compose -p errtraq-archive -f docker/archive/compose.yaml down -v
//
// Needs `@duckdb/node-api` to load (it is skipped otherwise, like without ERRTRAQ_LAKEKEEPER_URL).
// ERRTRAQ_LAKEKEEPER_WAREHOUSE defaults to `errtraq`; ERRTRAQ_ARCHIVE_S3_ENDPOINT is where DuckDB
// reaches winterbaume (default 127.0.0.1:15555, published by compose.ports.yaml; use
// `winterbaume:5555` when the tests run inside the compose network). The erasure cases stay
// run too: a v3 table (deletion vectors; DuckDB cannot rewrite it, so `hardErase` awaits catalog
// maintenance) and a v2 table (positional deletes; DuckDB rewrites, then expiry and orphan removal
// leave nothing of the subject under the table location, checked by decoding every object). The
// M4j erasure ledger suite runs against the v2 engine. Running next to another stack: use `-p errtraq-m4h` and your own port
// override file, then point ERRTRAQ_LAKEKEEPER_URL and ERRTRAQ_ARCHIVE_S3_ENDPOINT at it.

import { awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type { ProjectId, StoredEvent } from "@moriyoshi/errtraq-core";
import {
  archiveStoreContract,
  erasureScenario,
  erasureSuite,
  hmacTestReducer,
  MemoryActiveStore,
} from "@moriyoshi/errtraq-testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { configSchema } from "../stack.js";
import {
  create,
  createS3ObjectStorage,
  openDuckDbSession,
  scanForSubject,
} from "./index.js";
import { DuckDbArchiveStore } from "./store.js";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const duck = await import("@duckdb/node-api").catch(() => undefined);
const enabled = Boolean(uri && duck);

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const s3Endpoint = process.env.ERRTRAQ_ARCHIVE_S3_ENDPOINT ?? "127.0.0.1:15555";
const stores: DuckDbArchiveStore[] = [];
const namespaces = new WeakMap<
  DuckDbArchiveStore,
  { namespace: string; formatVersion: 2 | 3 }
>();
let counter = 0;

function config(namespace: string, formatVersion: 2 | 3 = 3) {
  return configSchema.parse({
    catalog: { uri: uri ?? "", warehouse },
    namespace,
    engine: {
      formatVersion,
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
function open(namespace: string, formatVersion: 2 | 3 = 3): DuckDbArchiveStore {
  const store = create({
    config: config(namespace, formatVersion),
    bindings: {},
    dependencies: {},
    environment: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
  });
  stores.push(store);
  namespaces.set(store, { namespace, formatVersion });
  return store;
}
/** Decode everything under the table location and report where `needle` still appears. */
async function scan(
  store: DuckDbArchiveStore,
  needles: string[],
): Promise<Awaited<ReturnType<typeof scanForSubject>>> {
  const known = namespaces.get(store);
  if (!known) throw new Error("unknown store");
  const parsed = config(known.namespace, known.formatVersion);
  const credentials = async () => ({
    accessKeyId: "test",
    secretAccessKey: "test",
  });
  const session = await openDuckDbSession({
    catalog: parsed.catalog,
    engine: parsed.engine,
    credentials,
    region: "us-east-1",
  });
  try {
    return await scanForSubject({
      all: session.all,
      storage: createS3ObjectStorage({
        engine: parsed.engine,
        region: "us-east-1",
        credentials,
      }),
      location: (await store.tableInfo()).location,
      needles,
    });
  } finally {
    session.close();
  }
}
const scanPlaces = async (store: ArchiveStoreLike, needle: string) => {
  const report = await scan(store as DuckDbArchiveStore, [needle]);
  expect(report.unscanned).toEqual([]);
  return report.hits.map((hit) => `${hit.uri}: ${hit.where}`);
};
type ArchiveStoreLike = object;
const unique = () =>
  `m4f_${Date.now().toString(36)}_${(counter++).toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

afterAll(async () => {
  await Promise.all(stores.map((store) => store.close()));
});

describe.skipIf(!enabled)("DuckDB engine against Lakekeeper", () => {
  describe("v3 table (deletion vectors)", () => {
    archiveStoreContract(
      async () => {
        const store = open(unique());
        expect(await store.ensureTable()).toEqual({ created: true });
        return store;
      },
      {
        rowDelete: "deletion-vector",
        hardErase: "awaits-maintenance",
        scan: scanPlaces,
      },
    );
  });

  describe("v2 table (positional deletes)", () => {
    archiveStoreContract(
      async () => {
        const store = open(unique(), 2);
        expect(await store.ensureTable()).toEqual({ created: true });
        return store;
      },
      { rowDelete: "position-delete", scan: scanPlaces },
    );
    erasureSuite(async () => new MemoryActiveStore(), {
      archive: async () => {
        const store = open(unique(), 2);
        await store.ensureTable();
        return store;
      },
    });
    // The identity reducer makes every digest equal the stored plaintext, which hid that a raw
    // field was never matched; with HMAC only the raw values can find the rows.
    describe("with an HMAC reducer and raw storage", () => {
      erasureSuite(async () => new MemoryActiveStore(), {
        archive: async () => {
          const store = open(unique(), 2);
          await store.ensureTable();
          return store;
        },
        reducer: hmacTestReducer(),
      });
    });
  });

  it("streams a result chunk by chunk and frees the connection after a callback throws", async () => {
    const parsed = config(unique());
    const session = await openDuckDbSession({
      catalog: parsed.catalog,
      engine: parsed.engine,
      credentials: async () => ({
        accessKeyId: "test",
        secretAccessKey: "test",
      }),
      region: "us-east-1",
    });
    try {
      const sizes: number[] = [];
      let last: unknown;
      await session.each(
        "SELECT CAST(i AS BIGINT) AS i FROM range(100000) t(i)",
        undefined,
        (rows) => {
          sizes.push(rows.length);
          last = rows.at(-1)?.i;
        },
      );
      expect(sizes.length).toBeGreaterThan(1);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(2048);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(100000);
      expect(last).toBe("99999");
      // an unfinished streaming result would block the next statement on this connection
      await expect(
        session.each("SELECT i FROM range(100000) t(i)", undefined, () => {
          throw new Error("stop");
        }),
      ).rejects.toThrow("stop");
      expect(await session.all("SELECT 1 AS one")).toEqual([{ one: 1 }]);
    } finally {
      session.close();
    }
  });

  it("creates the table once with the configured format, partition, sort order and delete mode", async () => {
    const namespace = unique();
    const store = open(namespace);
    expect(await store.ensureTable()).toEqual({ created: true });
    expect(await store.ensureTable()).toEqual({ created: false });
    const response = await fetch(
      `${(uri ?? "").replace(/\/catalog$/, "")}/management/v1/warehouse`,
    );
    const warehouses = (await response.json()) as {
      warehouses: { id: string; name: string }[];
    };
    const id = warehouses.warehouses.find((w) => w.name === warehouse)?.id;
    const table = (await (
      await fetch(`${uri}/v1/${id}/namespaces/${namespace}/tables/events`)
    ).json()) as { metadata: Record<string, unknown> };
    const metadata = table.metadata as {
      "format-version": number;
      properties: Record<string, string>;
      "default-spec-id": number;
      "default-sort-order-id": number;
      "partition-specs": {
        "spec-id": number;
        fields: { name: string; transform: string }[];
      }[];
      "sort-orders": { "order-id": number; fields: { transform: string }[] }[];
    };
    // Lakekeeper lists specs and sort orders in no particular order (the unpartitioned spec 0 and
    // the empty order 0 can come last), so select the default ones by id, never by position.
    const spec = metadata["partition-specs"].find(
      (s) => s["spec-id"] === metadata["default-spec-id"],
    );
    const order = metadata["sort-orders"].find(
      (o) => o["order-id"] === metadata["default-sort-order-id"],
    );
    expect(metadata["format-version"]).toBe(3);
    expect(metadata.properties["write.delete.mode"]).toBe("merge-on-read");
    expect(spec?.fields.map((f) => f.transform)).toEqual(["day"]);
    expect(order?.fields).toHaveLength(3);
  });

  it("sees batches committed by another session and survives concurrent writers", async () => {
    const namespace = unique();
    const first = open(namespace);
    await first.ensureTable();
    const second = open(namespace);
    const event = (id: string, second: number) => ({
      projectId: "p" as never,
      eventId: id as never,
      issueId: "i" as never,
      timestamp:
        `2024-03-01T10:00:${String(second).padStart(2, "0")}.000Z` as never,
      receivedAt:
        `2024-03-01T10:00:${String(second).padStart(2, "0")}.000Z` as never,
      level: "error" as const,
      tags: {},
      payload: { id },
    });
    const day = ["2024-03-01", "2024-03-01"] as never;
    await first.append({ batchId: "x", dayRange: day, rows: [event("a", 1)] });
    expect(await second.hasBatch("x", day)).toBe(true);
    const writers = [first, second, open(namespace), open(namespace)];
    const results = await Promise.all(
      writers.map((store, index) =>
        store.append({
          batchId: `c${index}`,
          dayRange: day,
          rows: [event(`w${index}`, 10 + index)],
        }),
      ),
    );
    expect(results).toHaveLength(4);
    const page = await first.query({
      projectId: "p" as never,
      limit: 50,
      order: "asc",
    });
    expect(page.items.map((e) => e.eventId)).toEqual([
      "a",
      "w0",
      "w1",
      "w2",
      "w3",
    ]);
  });

  it("renews the S3 secret of a session whose credentials are about to expire", async () => {
    const namespace = unique();
    await open(namespace).ensureTable();
    let resolved = 0;
    const store = create({
      config: config(namespace),
      bindings: {
        awsCredentials: () => {
          resolved++;
          return {
            accessKeyId: "test",
            secretAccessKey: "test",
            expiration: new Date(Date.now() + 60_000), // inside the refresh skew
          };
        },
      },
      dependencies: {},
      environment: {},
    });
    stores.push(store);
    const day = ["2024-03-01", "2024-03-01"] as never;
    expect(await store.hasBatch("none", day)).toBe(false);
    const afterOpen = resolved;
    expect(await store.hasBatch("none", day)).toBe(false);
    expect(await store.hasBatch("none", day)).toBe(false);
    expect(resolved).toBe(afterOpen + 2);
  });

  for (const formatVersion of [2, 3] as const)
    it(`deletes by retention cutoff and by project across day partitions (format v${formatVersion})`, async () => {
      const store = open(unique(), formatVersion);
      await store.ensureTable();
      const row = (project: string, id: string, receivedAt: string) => ({
        projectId: project as never,
        eventId: id as never,
        issueId: "i" as never,
        timestamp: receivedAt as never,
        receivedAt: receivedAt as never,
        level: "error" as const,
        tags: {},
        payload: { id },
      });
      const days = ["2024-03-01", "2024-03-02", "2024-03-03"];
      for (const [index, d] of days.entries())
        await store.append({
          batchId: `h${index}`,
          dayRange: [d, d] as never,
          rows: [
            row("p", `p${index}a`, `${d}T10:00:00.000Z`),
            row("p", `p${index}b`, `${d}T23:00:00.000Z`),
            row("q", `q${index}`, `${d}T10:00:00.000Z`),
          ],
        });
      const ids = async (project: string) =>
        (
          await store.query({
            projectId: project as never,
            limit: 50,
            order: "asc",
          })
        ).items.map((e) => e.eventId);
      // whole day partitions below the cutoff plus a boundary row inside a partition
      expect(
        await store.deleteOlderThan(
          "p" as never,
          "2024-03-03T00:00:00.000Z" as never,
        ),
      ).toEqual({ rowsDeleted: 4 });
      expect(await ids("p")).toEqual(["p2a", "p2b"]);
      expect(await ids("q")).toEqual(["q0", "q1", "q2"]);
      expect(
        await store.deleteOlderThan(
          "p" as never,
          "2024-03-03T00:00:00.000Z" as never,
        ),
      ).toEqual({ rowsDeleted: 0 });
      expect(
        await store.deleteOlderThan(
          "p" as never,
          "2024-03-03T10:00:00.000Z" as never,
        ),
      ).toEqual({ rowsDeleted: 0 });
      expect(
        await store.deleteOlderThan(
          "p" as never,
          "2024-03-03T12:00:00.000Z" as never,
        ),
      ).toEqual({ rowsDeleted: 1 });
      expect(await store.deleteProject("q" as never)).toEqual({
        rowsDeleted: 3,
      });
      expect(await ids("q")).toEqual([]);
      expect(await ids("p")).toEqual(["p2b"]);
      expect(await store.deleteProject("q" as never)).toEqual({
        rowsDeleted: 0,
      });
      // a repeated batch id still finds nothing after its rows were all deleted: the lease
      // discipline (no housekeeping against an in-flight batch) is what keeps archival correct.
      expect(
        await store.hasBatch("h0", ["2024-03-01", "2024-03-01"] as never),
      ).toBe(false);
    });

  describe("engine erasure", () => {
    const SUBJECT = "subject@example.org";
    const row = (id: string, at: string, email: string | undefined) =>
      ({
        projectId: "p" as ProjectId,
        eventId: id,
        issueId: "i",
        timestamp: at,
        receivedAt: at,
        level: "error",
        tags: {},
        ...(email ? { user: { email } } : {}),
        payload: { note: `by ${email ?? "nobody"}` },
      }) as unknown as StoredEvent;
    const seed = async (formatVersion: 2 | 3) => {
      const store = open(unique(), formatVersion);
      await store.ensureTable();
      const day = ["2024-03-01", "2024-03-01"] as never;
      await store.append({
        batchId: "b1",
        dayRange: day,
        rows: [
          row("s1", "2024-03-01T10:00:00.000Z", SUBJECT),
          row("s2", "2024-03-01T10:01:00.000Z", SUBJECT),
          row("o1", "2024-03-01T10:02:00.000Z", "other@example.org"),
        ],
      });
      return store;
    };
    const selector = {
      kind: "reduced" as const,
      keys: [{ field: "email" as const, version: "identity", digest: SUBJECT }],
    };
    const erase = (store: DuckDbArchiveStore, erasureId: string) =>
      store.deleteWhere({
        erasureId: erasureId as never,
        projectId: "p" as ProjectId,
        selector,
        before: "2024-03-02T00:00:00.000Z" as never,
      });
    const snapshotsOf = async (store: DuckDbArchiveStore) => {
      const known = namespaces.get(store);
      if (!known) throw new Error("unknown store");
      const parsed = config(known.namespace, known.formatVersion);
      const session = await openDuckDbSession({
        catalog: parsed.catalog,
        engine: parsed.engine,
        credentials: async () => ({
          accessKeyId: "test",
          secretAccessKey: "test",
        }),
        region: "us-east-1",
      });
      try {
        const table = `lake."${known.namespace}"."events"`;
        return {
          snapshots: await session.all(
            `SELECT CAST(snapshot_id AS VARCHAR) AS id, operation, to_json(summary) AS summary FROM iceberg_snapshots(${table}) ORDER BY sequence_number`,
          ),
          entries: await session
            .all(
              `SELECT CAST(data_sequence_number AS VARCHAR) AS seq, status, content, file_format FROM iceberg_metadata(${table}) m JOIN iceberg_files(${table}) f USING (file_path) ORDER BY 1`,
            )
            .catch(() => []),
          metadata: await session.all(
            `SELECT CAST(data_sequence_number AS VARCHAR) AS seq, status, content, regexp_replace(file_path, '.*/', '') AS file FROM iceberg_metadata(${table}) ORDER BY 1`,
          ),
        };
      } finally {
        session.close();
      }
    };

    it("commits Puffin deletion vectors and rewrites no data file on a v3 table (Verification Erasure b)", async () => {
      const store = await seed(3);
      const result = await erase(store, "dv");
      expect(result.rowsDeleted).toBe(2);
      expect(result.snapshotId).not.toBeNull();
      expect(result.files).toHaveLength(1);
      const { snapshots, metadata } = await snapshotsOf(store);
      const last = snapshots.at(-1) as {
        id: string;
        operation: string;
        summary: string;
      };
      expect(last.id).toBe(result.snapshotId);
      expect(last.operation).toBe("delete");
      const summary = JSON.parse(last.summary) as Record<string, string>;
      const value = (key: string) => Number(summary[key] ?? 0);
      expect(value("added-dvs")).toBeGreaterThan(0);
      expect(value("added-data-files")).toBe(0);
      const added = metadata.filter((entry) => entry.seq === "2");
      expect(added.length).toBeGreaterThan(0);
      expect(added.every((entry) => entry.content === "POSITION_DELETES")).toBe(
        true,
      );
      expect(
        added.every((entry) => String(entry.file).endsWith(".puffin")),
      ).toBe(true);
    });

    it("leaves the subject only in the data file of a v3 table, never in the metadata (the D3 gap)", async () => {
      const store = await seed(3);
      const result = await erase(store, "gap");
      await expect(
        store.hardErase({ erasureId: "gap" as never, files: result.files }),
      ).rejects.toThrow(/cannot rewrite an Iceberg v3 table/);
      await store.expireSnapshots(new Date().toISOString() as never);
      const report = await scan(store, [SUBJECT]);
      expect(report.unscanned).toEqual([]);
      expect(report.hits.length).toBeGreaterThan(0);
      // the rows are masked and only the data file holds them: no manifest, delete file or
      // table metadata carries a column bound or any other copy of the value
      expect(
        report.hits.every(
          (hit) => hit.uri.endsWith(".parquet") && hit.uri.includes("/data/"),
        ),
      ).toBe(true);
    });

    it("removes everything of the subject from a v2 table once it is erased and expired", async () => {
      const store = await seed(2);
      const result = await erase(store, "v2");
      await store.hardErase({ erasureId: "v2" as never, files: result.files });
      const count = async () => (await snapshotsOf(store)).snapshots.length;
      const before = await count();
      expect(before).toBeGreaterThanOrEqual(3);
      // expiry keeps snapshots newer than the bound, whatever the host's time zone
      await store.expireSnapshots(
        new Date(Date.now() - 3_600_000).toISOString() as never,
      );
      expect(await count()).toBe(before);
      await store.expireSnapshots(new Date().toISOString() as never);
      expect(await count()).toBe(1);
      const report = await scan(store, [SUBJECT]);
      expect(report.unscanned).toEqual([]);
      expect(report.hits).toEqual([]);
      expect(report.scanned.length).toBeGreaterThan(3);
      expect(
        (await store.query({ projectId: "p" as ProjectId })).items.map(
          (e) => e.eventId,
        ),
      ).toEqual(["o1"]);
    });

    it("returns the first result when another process repeats an erasure id", async () => {
      const first = await seed(2);
      const done = await erase(first, "twice");
      expect(done.rowsDeleted).toBe(2);
      const known = namespaces.get(first);
      const second = open(known?.namespace ?? "", 2);
      expect(await erase(second, "twice")).toEqual(done);
      const nothing = await erase(second, "again");
      expect(nothing).toMatchObject({
        rowsDeleted: 0,
        snapshotId: null,
        files: [],
      });
    });

    it("deletes unreferenced files only once they age past the grace", async () => {
      const store = await seed(2);
      const known = namespaces.get(store);
      if (!known) throw new Error("unknown store");
      const parsed = config(known.namespace, 2);
      const credentials = async () => ({
        accessKeyId: "test",
        secretAccessKey: "test",
      });
      const storage = createS3ObjectStorage({
        engine: parsed.engine,
        region: "us-east-1",
        credentials,
      });
      const { location } = await store.tableInfo();
      // a copy of a live data file stands in for an upload whose commit has not landed
      const source = (await storage.list(`${location}/data/`))[0]?.uri;
      expect(source).toBeDefined();
      const bytes = await storage.get(source as string);
      const stray = `${location}/data/stray-${Date.now()}.parquet`;
      await (
        await awsRequest({
          service: "s3",
          region: "us-east-1",
          method: "PUT",
          url: `http://${s3Endpoint}/${stray.slice("s3://".length)}`,
          body: bytes,
          protocol: "s3",
          credentials,
        })
      ).body?.cancel();
      const listed = async () =>
        (await storage.list(`${location}/data/`)).map((o) => o.uri);
      await store.expireSnapshots(new Date().toISOString() as never);
      expect(await listed()).toContain(stray);
      const later = new DuckDbArchiveStore({
        namespace: known.namespace,
        engine: parsed.engine,
        openSession: () =>
          openDuckDbSession({
            catalog: parsed.catalog,
            engine: parsed.engine,
            credentials,
            region: "us-east-1",
          }),
        objects: storage,
        now: () => Date.now() + 2 * 3_600_000,
      });
      stores.push(later);
      await later.expireSnapshots(new Date().toISOString() as never);
      const remaining = await listed();
      expect(remaining).not.toContain(stray);
      // the live data file is still there and readable
      expect(remaining).toContain(source);
      expect(
        (await later.query({ projectId: "p" as ProjectId })).items,
      ).toHaveLength(3);
    });

    it("sees an email in a manifest column bound when the column is indexed (the scan is not blind)", async () => {
      const store = open(unique(), 2);
      await store.ensureTable();
      const known = namespaces.get(store);
      const parsed = config(known?.namespace ?? "", 2);
      const session = await openDuckDbSession({
        catalog: parsed.catalog,
        engine: parsed.engine,
        credentials: async () => ({
          accessKeyId: "test",
          secretAccessKey: "test",
        }),
        region: "us-east-1",
      });
      try {
        await session.run(
          `ALTER TABLE lake."${known?.namespace}"."events" SET ('write.metadata.metrics.column.user_email' = 'full')`,
        );
      } finally {
        session.close();
      }
      await store.append({
        batchId: "b",
        dayRange: ["2024-03-01", "2024-03-01"] as never,
        rows: [row("s1", "2024-03-01T10:00:00.000Z", SUBJECT)],
      });
      const report = await scan(store, [SUBJECT]);
      expect(report.hits.some((hit) => hit.where === "avro entries")).toBe(
        true,
      );
    });

    it("keeps a v3 erasure request waiting in archive-masked, never done (Verification Erasure, D3)", async () => {
      const archive = open(unique(), 3);
      await archive.ensureTable();
      const e = await erasureScenario(async () => new MemoryActiveStore(), {
        archive,
      });
      const created = await e.service.request("1" as ProjectId, {
        kind: "email",
        value: SUBJECT,
      });
      const worker = e.worker();
      for (let i = 0; i < 4; i++) await worker.run().catch(() => undefined);
      const state = (await e.request(created.id)).state;
      expect(["archive-masked"]).toContain(state);
      expect(e.logs.join("\n")).toMatch(/Iceberg v3/);
    });
  });
});
