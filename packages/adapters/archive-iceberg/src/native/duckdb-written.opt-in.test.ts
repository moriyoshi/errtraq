// Opt-in: the native readers decode the manifests, manifest lists and Puffin deletion vectors that
// DuckDB (the iceberg extension) writes on a real Lakekeeper table (v2 and v3), as M4l did.
//
//   docker compose -p errtraq-archive -f docker/archive/compose.yaml \
//     -f docker/archive/compose.ports.yaml up -d --build --wait
//   docker compose -p errtraq-archive -f docker/archive/compose.yaml exec -T runner node bootstrap.mjs
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog pnpm exec vitest run \
//     packages/adapters/archive-iceberg/src/native/duckdb-written
//   docker compose -p errtraq-archive -f docker/archive/compose.yaml down -v
//
// ERRTRAQ_LAKEKEEPER_WAREHOUSE (default `errtraq`), ERRTRAQ_ARCHIVE_S3_ENDPOINT (default
// 127.0.0.1:15555) and ERRTRAQ_DUCKDB_HOME are as for `duckdb/lakekeeper.opt-in.test.ts`.
import type {
  Day,
  ErasureId,
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  create,
  createS3ObjectStorage,
  type DuckDbArchiveStore,
} from "../duckdb/index.js";
import { configSchema } from "../stack.js";
import { readAvroContainer } from "./avro.js";
import { readManifest, readManifestList } from "./manifest.js";
import { decodeDeletionVector, readPuffin } from "./puffin.js";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const duck = await import("@duckdb/node-api").catch(() => undefined);
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const s3Endpoint = process.env.ERRTRAQ_ARCHIVE_S3_ENDPOINT ?? "127.0.0.1:15555";
const stores: DuckDbArchiveStore[] = [];

function config(namespace: string, formatVersion: 2 | 3) {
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
const t = (n: number) =>
  `2024-01-01T00:00:${String(n).padStart(2, "0")}.000Z` as Timestamp;
const event = (id: string, n: number, email?: string): StoredEvent => ({
  projectId: "1" as ProjectId,
  eventId: id as EventId,
  issueId: "issue" as IssueId,
  timestamp: t(n),
  receivedAt: t(n),
  level: "error",
  tags: {},
  payload: { id },
  ...(email ? { user: { email } } : {}),
});
afterAll(async () => {
  await Promise.all(stores.map((store) => store.close()));
});

describe.skipIf(!uri || !duck)(
  "native readers decode DuckDB-written metadata",
  () => {
    for (const version of [2, 3] as const) {
      it(`v${version} table: manifest lists, manifests and ${version === 3 ? "deletion vectors" : "delete files"}`, async () => {
        const namespace = `m6k1_${version}_${Date.now().toString(36)}`;
        const parsed = config(namespace, version);
        const store = create({
          config: parsed,
          bindings: {},
          dependencies: {},
          environment: {
            AWS_ACCESS_KEY_ID: "test",
            AWS_SECRET_ACCESS_KEY: "test",
          },
        });
        stores.push(store);
        await store.ensureTable();
        const day = "2024-01-01" as Day;
        await store.append({
          batchId: "b1",
          dayRange: [day, day],
          rows: [
            event("a", 2, "subject@example.org"),
            event("b", 3, "subject@example.org"),
            event("c", 4),
          ],
        });
        await store.append({
          batchId: "b2",
          dayRange: [day, day],
          rows: [event("d", 5)],
        });
        const erased = await store.deleteWhere({
          erasureId: "m6k1" as ErasureId,
          projectId: "1" as ProjectId,
          selector: {
            kind: "reduced",
            keys: [
              {
                field: "email",
                version: "identity",
                digest: "subject@example.org",
              },
            ],
          },
          before: t(10),
        });
        expect(erased.rowsDeleted).toBe(2);

        const storage = createS3ObjectStorage({
          engine: parsed.engine,
          region: "us-east-1",
          credentials: async () => ({
            accessKeyId: "test",
            secretAccessKey: "test",
          }),
        });
        const location = (await store.tableInfo()).location;
        const objects = (await storage.list(location)).map((o) => o.uri);
        const avros = objects.filter((u) => u.endsWith(".avro"));
        const puffins = objects.filter((u) => u.endsWith(".puffin"));
        const lists = avros.filter((u) => /\/snap-/.test(u));
        const manifests = avros.filter((u) => !/\/snap-/.test(u));
        expect(lists.length).toBeGreaterThanOrEqual(3);
        expect(manifests.length).toBeGreaterThanOrEqual(2);

        const codecs = new Set<string>();
        const decodedManifests = new Map<
          string,
          Awaited<ReturnType<typeof readManifest>>
        >();
        for (const uriOfManifest of manifests) {
          const bytes = await storage.get(uriOfManifest);
          codecs.add(
            (await readAvroContainer(bytes)).metadata.get("avro.codec") ??
              "null",
          );
          decodedManifests.set(uriOfManifest, await readManifest(bytes));
        }
        const referenced = new Set<string>();
        for (const listUri of lists) {
          const list = await readManifestList(await storage.get(listUri));
          for (const m of list.manifests) {
            referenced.add(m.manifestPath);
            if (m.content === 0) expect(m.sequenceNumber).toBeGreaterThan(0n);
          }
        }
        for (const path of referenced) expect(manifests).toContain(path);
        const files = [...decodedManifests.values()].flatMap((m) => m.entries);
        const dataFiles = files.filter((e) => e.dataFile.content === 0);
        expect(dataFiles.length).toBeGreaterThanOrEqual(2);
        for (const entry of dataFiles) {
          expect(entry.dataFile.fileFormat.toLowerCase()).toBe("parquet");
          expect(entry.dataFile.recordCount).toBeGreaterThan(0n);
          expect(entry.dataFile.lowerBounds?.size ?? 0).toBeGreaterThan(0);
          expect(Object.keys(entry.dataFile.partition)).toHaveLength(1);
        }
        console.log(
          `v${version}: avro codecs ${[...codecs].join(",")}, ${lists.length} lists, ${manifests.length} manifests, ${files.length} entries, ${puffins.length} puffin files`,
        );
        const deletes = files.filter((e) => e.dataFile.content === 1);
        expect(deletes.length).toBeGreaterThan(0);
        if (version === 3) {
          const dvs = deletes.filter(
            (e) => e.dataFile.fileFormat.toLowerCase() === "puffin",
          );
          expect(dvs.length).toBeGreaterThan(0);
          let total = 0n;
          for (const entry of dvs) {
            const f = entry.dataFile;
            expect(f.referencedDataFile).toBeTruthy();
            expect(
              dataFiles.some(
                (d) => d.dataFile.filePath === f.referencedDataFile,
              ),
            ).toBe(true);
            const puffin = readPuffin(await storage.get(f.filePath));
            const blob = puffin.metadata.blobs.find(
              (b) => b.offset === Number(f.contentOffset),
            );
            expect(blob).toBeDefined();
            expect(blob?.length).toBe(Number(f.contentSizeInBytes));
            expect(blob?.type).toBe("deletion-vector-v1");
            expect(blob?.properties?.["referenced-data-file"]).toBe(
              f.referencedDataFile,
            );
            const vector = decodeDeletionVector(
              puffin.blob(puffin.metadata.blobs.indexOf(blob as never)),
            );
            expect(BigInt(vector.cardinality)).toBe(f.recordCount);
            expect(String(vector.cardinality)).toBe(
              blob?.properties?.cardinality,
            );
            total += f.recordCount;
          }
          expect(total).toBe(2n);
        }
      });
    }
  },
);
