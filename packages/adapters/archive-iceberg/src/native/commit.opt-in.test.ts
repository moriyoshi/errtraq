// Opt-in: the native metadata builder and REST commit against Lakekeeper + winterbaume, read back by
// host DuckDB. Covers a table the builder created (explicit field ids) and a table DuckDB created.
//
//   docker compose -p errtraq-m6k2 -f docker/archive/compose.yaml -f docker/archive/compose.ports.yaml \
//     up -d --build --wait      # needs WINTERBAUME_BINARY (see scripts/archive-local/smoke.mjs)
//   docker compose -p errtraq-m6k2 -f docker/archive/compose.yaml exec -T runner node bootstrap.mjs
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog pnpm exec vitest run \
//     packages/adapters/archive-iceberg/src/native/commit.opt-in
//   docker compose -p errtraq-m6k2 -f docker/archive/compose.yaml down -v
//
// ERRTRAQ_LAKEKEEPER_WAREHOUSE (default `errtraq`), ERRTRAQ_ARCHIVE_S3_ENDPOINT (default
// 127.0.0.1:15555) and ERRTRAQ_DUCKDB_HOME are as for `duckdb/lakekeeper.opt-in.test.ts`.
// The Parquet data file is written by DuckDB for now; the native Parquet writer is M6k3.
import { awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type {
  Day,
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { IcebergRestCatalog } from "../catalog/client.js";
import {
  create,
  createS3ObjectStorage,
  type DuckDbArchiveStore,
  openDuckDbSession,
} from "../duckdb/index.js";
import type { EngineSession } from "../duckdb/session.js";
import { configSchema } from "../stack.js";
import {
  type AppendFile,
  appendBatch,
  dayOfMicros,
  ensureArchiveTable,
  type MetadataIO,
  tableLayout,
} from "./index.js";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const duck = await import("@duckdb/node-api").catch(() => undefined);
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const s3Endpoint = process.env.ERRTRAQ_ARCHIVE_S3_ENDPOINT ?? "127.0.0.1:15555";
const stores: DuckDbArchiveStore[] = [];
const sessions: EngineSession[] = [];
const credentials = { accessKeyId: "test", secretAccessKey: "test" };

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
const event = (id: string, n: number): StoredEvent => ({
  projectId: "1" as ProjectId,
  eventId: id as EventId,
  issueId: "issue" as IssueId,
  timestamp: t(n),
  receivedAt: t(n),
  level: "error",
  tags: {},
  payload: { id },
});
afterAll(async () => {
  for (const s of sessions) s.close();
  await Promise.all(stores.map((store) => store.close()));
});

function s3Io(parsed: ReturnType<typeof config>): MetadataIO {
  const objects = createS3ObjectStorage({
    engine: parsed.engine,
    region: "us-east-1",
    credentials: async () => credentials,
  });
  return {
    read: (location) => objects.get(location),
    async write(location, bytes) {
      const match = /^s3:\/\/([^/]+)\/(.*)$/.exec(location) as RegExpExecArray;
      const key = (match[2] as string)
        .split("/")
        .map(encodeURIComponent)
        .join("/");
      const response = await awsRequest({
        service: "s3",
        region: "us-east-1",
        method: "PUT",
        url: `http://${s3Endpoint}/${match[1]}/${key}`,
        protocol: "s3",
        credentials: async () => credentials,
        body: bytes,
      });
      await response.body?.cancel();
    },
  };
}

describe.skipIf(!uri || !duck)(
  "native builder commits readable snapshots",
  () => {
    for (const creator of ["builder", "duckdb"] as const) {
      for (const version of [3, 2] as const) {
        it(`${creator}-created v${version} table: DuckDB reads the appended file`, async () => {
          const namespace = `m6k2_${creator}_${version}_${Date.now().toString(36)}`;
          const parsed = config(namespace, version);
          const catalog = new IcebergRestCatalog({ uri: uri ?? "", warehouse });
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
          const day = "2024-01-01" as Day;
          if (creator === "duckdb") {
            await store.ensureTable();
            await store.append({
              batchId: "duck-1",
              dayRange: [day, day],
              rows: [event("d1", 1), event("d2", 2)],
            });
          } else {
            await ensureArchiveTable(catalog, [namespace], {
              formatVersion: version,
            });
          }
          const loaded = await catalog.loadTable([namespace], "events", {
            snapshots: "all",
          });
          const layout = tableLayout(loaded.metadata);
          const id = (name: string) => layout.columns.get(name)?.id as number;
          const location = (loaded.metadata.location as string).replace(
            /\/+$/,
            "",
          );
          const dataPath = `${location}/data/m6k2-${crypto.randomUUID()}.parquet`;
          const tags = layout.columns.get("tags");
          const tagType = tags?.type as {
            "key-id": number;
            "value-id": number;
          };
          const fieldIds = [...layout.columns.keys()]
            .filter((n) => n !== "tags")
            .map((n) => `${n}: ${id(n)}`)
            .concat(
              `tags: {__duckdb_field_id: ${id("tags")}, key: ${tagType["key-id"]}, value: ${tagType["value-id"]}}`,
            )
            .join(", ");
          const session = await openDuckDbSession({
            catalog: parsed.catalog,
            engine: parsed.engine,
            credentials: async () => credentials,
            region: "us-east-1",
          });
          sessions.push(session);
          const micros = (n: number) => BigInt(Date.parse(t(n))) * 1000n;
          await session.run(
            `COPY (SELECT * FROM (VALUES
               ('1', 'n1', 'issue', TIMESTAMPTZ '2024-01-01 00:00:10+00', TIMESTAMPTZ '2024-01-01 00:00:10+00', 'error', NULL, NULL, MAP {'k': 'v'}, NULL, 'x@example.org', NULL, NULL, '{"id":"n1"}', 'native-1'),
               ('1', 'n2', 'issue', TIMESTAMPTZ '2024-01-01 00:00:11+00', TIMESTAMPTZ '2024-01-01 00:00:11+00', 'error', NULL, NULL, MAP {}, NULL, NULL, NULL, NULL, '{"id":"n2"}', 'native-1')
             ) AS v(project_id, event_id, issue_id, "timestamp", received_at, level, release, environment, tags, user_id, user_email, user_name, user_ip, event, archive_batch))
             TO '${dataPath}' (FORMAT parquet, FIELD_IDS {${fieldIds}})`,
          );
          const io = s3Io(parsed);
          const size = BigInt((await io.read(dataPath)).byteLength);
          const file: AppendFile = {
            path: dataPath,
            sizeBytes: size,
            recordCount: 2n,
            partition: { received_at_day: dayOfMicros(micros(10)) },
            columns: {
              project_id: {
                valueCount: 2n,
                nullCount: 0n,
                lower: "1",
                upper: "1",
              },
              event_id: {
                valueCount: 2n,
                nullCount: 0n,
                lower: "n1",
                upper: "n2",
              },
              received_at: {
                valueCount: 2n,
                nullCount: 0n,
                lower: micros(10),
                upper: micros(11),
              },
              user_email: {
                valueCount: 2n,
                nullCount: 1n,
                lower: "x@example.org",
                upper: "x@example.org",
              },
              event: { valueCount: 2n, nullCount: 0n, lower: "{", upper: "{" },
            },
          };
          const run = (batchId: string) =>
            appendBatch({
              catalog,
              namespace: [namespace],
              table: "events",
              io,
              batchId,
              files: [file],
            });
          const first = await run("native-1");
          expect(first.alreadyCommitted).toBe(false);
          // the same batch again (a retry after a lost response) does not add a second snapshot
          expect((await run("native-1")).alreadyCommitted).toBe(true);

          const reader = await openDuckDbSession({
            catalog: parsed.catalog,
            engine: parsed.engine,
            credentials: async () => credentials,
            region: "us-east-1",
          });
          sessions.push(reader);
          const rows = await reader.all(
            `SELECT event_id, project_id, user_email, tags FROM lake."${namespace}".events ORDER BY event_id`,
          );
          const ids = rows.map((r) => r.event_id);
          expect(ids).toEqual(
            creator === "duckdb" ? ["d1", "d2", "n1", "n2"] : ["n1", "n2"],
          );
          const n1 = rows.find((r) => r.event_id === "n1");
          expect(n1).toMatchObject({
            project_id: "1",
            user_email: "x@example.org",
          });
          expect(JSON.stringify(n1?.tags)).toContain("k");
          const [{ c }] = (await reader.all(
            `SELECT count(*) AS c FROM lake."${namespace}".events WHERE received_at >= TIMESTAMPTZ '2024-01-01 00:00:10+00'`,
          )) as [{ c: unknown }];
          expect(Number(c)).toBe(2);

          const after = await catalog.loadTable([namespace], "events", {
            snapshots: "all",
          });
          const tagged = (after.metadata.snapshots ?? []).filter(
            (s) => s.summary?.["errtraq.batch-id"] === "native-1",
          );
          expect(tagged).toHaveLength(1);
          if (version === 3)
            expect(
              Number(after.metadata["next-row-id"]),
            ).toBeGreaterThanOrEqual(2);

          // DuckDB can append on top of the builder's snapshot
          await store.append({
            batchId: "duck-2",
            dayRange: [day, day],
            rows: [event("d3", 3)],
          });
          const [{ c: total }] = (await (
            await openDuckDbSession({
              catalog: parsed.catalog,
              engine: parsed.engine,
              credentials: async () => credentials,
              region: "us-east-1",
            }).then((s) => {
              sessions.push(s);
              return s;
            })
          ).all(`SELECT count(*) AS c FROM lake."${namespace}".events`)) as [
            { c: unknown },
          ];
          expect(Number(total)).toBe(creator === "duckdb" ? 5 : 3);
        });
      }
    }
  },
);
