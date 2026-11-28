// Opt-in: the native write path inside workerd (Miniflare), over a Miniflare R2 bucket through
// the real `blob-r2-binding` adapter (the Workers lane), against Lakekeeper for the catalog.
// The Worker runs `NativeArchiveStore`; this file drives it over fetch and runs
// `archiveStoreContract` through that proxy. It also measures memory and CPU of one append at
// 8, 16 and 32 MiB batches (written to `.agents-workspace/tmp/m6k3-measure.json`).
//
// Data files in this lane live in Miniflare R2, which no host DuckDB can read: it verifies the
// binding code path and the contract, not interoperability (that is `store.opt-in.test.ts`).
//
//   (stack up as in store.opt-in.test.ts)
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog ERRTRAQ_WORKERD_CHECK=1 \
//     pnpm exec vitest run packages/adapters/archive-iceberg/src/native/store.r2.opt-in
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ArchiveStore, Day } from "@moriyoshi/errtraq-core";
import { archiveStoreContract } from "@moriyoshi/errtraq-testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const enabled = Boolean(uri && process.env.ERRTRAQ_WORKERD_CHECK);
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../../../../../", import.meta.url));

const WORKER = `
import { NativeArchiveStore } from "./store.ts";
import { s3LocationMapper as mapper } from "./blob-io.ts";
import { archiveTableRequest } from "./table.ts";
import { tableLayout } from "./append.ts";
import { writeArchiveParquet } from "./parquet.ts";
import { archiveRow } from "@moriyoshi/errtraq-core";
import { IcebergRestCatalog } from "../catalog/client.ts";
import { R2BlobStore } from ${JSON.stringify(`${root}packages/adapters/blob-r2-binding/src/runtime.ts`)};

const open = (env, namespace, options = {}) =>
  new NativeArchiveStore({
    catalog: new IcebergRestCatalog({ uri: env.LAKEKEEPER_URL, warehouse: env.WAREHOUSE }),
    namespace: [namespace],
    blobs: new R2BlobStore({ bucket: env.BUCKET, allowedPrefixes: [""] }),
    locations: mapper({ bucket: "errtraq-archive" }),
    ...options,
  });

// Deterministic pseudo-random text so compression is not unrealistically good.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const WORDS = "request handler timeout connection refused undefined null cannot read property of resolve render component mount effect fetch parse token invalid unexpected state store reducer dispatch cache queue worker".split(" ");
function realisticEvent(random, index, receivedAt) {
  const pick = () => WORDS[Math.floor(random() * WORDS.length)];
  const hex = (n) => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join("");
  const frames = Array.from({ length: 24 }, (_, i) => ({
    filename: "/app/src/" + pick() + "/" + pick() + "-" + Math.floor(random() * 300) + ".js",
    function: pick() + "_" + pick() + (random() < 0.3 ? "_" + hex(6) : ""),
    lineno: Math.floor(random() * 4000),
    colno: Math.floor(random() * 120),
    context_line: "  " + pick() + "(" + pick() + ", " + hex(12) + "); // " + pick() + " " + pick(),
    pre_context: [pick() + " " + pick() + " " + hex(10), pick() + " " + hex(16)],
    post_context: [pick() + " " + pick() + " " + hex(10)],
  }));
  return {
    projectId: "1",
    eventId: hex(32),
    issueId: "issue-" + (index % 50),
    timestamp: receivedAt,
    receivedAt,
    level: "error",
    release: "web@1.2." + (index % 30),
    environment: "production",
    tags: { browser: "Chrome " + (100 + (index % 20)), os: "macOS", url: "/" + pick() + "/" + pick() },
    payload: {
      message: pick() + " " + pick() + " " + pick() + " " + hex(8),
      exception: { values: [{ type: "TypeError", value: pick() + " " + pick() + " " + hex(10), stacktrace: { frames } }] },
      breadcrumbs: Array.from({ length: 12 }, () => ({ category: pick(), message: pick() + " " + pick() + " " + hex(10), timestamp: receivedAt })),
      request: { url: "https://example.test/" + pick() + "/" + hex(12), headers: { "user-agent": "Mozilla/5.0 " + hex(24) } },
    },
    user: { id: "u-" + hex(10), email: hex(8) + "@example.org", ipAddress: "10." + Math.floor(random() * 255) + "." + Math.floor(random() * 255) + ".1" },
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/rpc") {
        const { namespace, method, args } = await request.json();
        const store = open(env, namespace);
        if (method === "ensureTable") return Response.json({ result: await store.ensureTable() });
        return Response.json({ result: (await store[method](...args)) ?? null });
      }
      if (url.pathname === "/measure") {
        const mib = Number(url.searchParams.get("mib"));
        const namespace = url.searchParams.get("namespace");
        const mode = url.searchParams.get("mode");
        const run = url.searchParams.get("run") ?? "1";
        const target = mib * 1024 * 1024;
        const random = rng(mib);
        const events = [];
        let bytes = 0;
        while (bytes < target) {
          const e = realisticEvent(random, events.length, "2024-03-01T10:" + String(Math.floor(events.length / 60) % 60).padStart(2, "0") + ":" + String(events.length % 60).padStart(2, "0") + ".000Z");
          bytes += JSON.stringify(e).length + 256;
          events.push(e);
        }
        if (mode === "writer") {
          // The pure write path: rows, Parquet encode and compress, no I/O (isolate memory only).
          const request = archiveTableRequest();
          const layout = tableLayout({
            "format-version": 3, "table-uuid": "x", location: "s3://b/t", "current-schema-id": 0,
            schemas: [request.schema], "default-spec-id": 0, "partition-specs": [request["partition-spec"]],
            "default-sort-order-id": 1, properties: request.properties,
          });
          const written = writeArchiveParquet(events.map((e) => archiveRow("measure", e)), layout);
          return Response.json({ rows: events.length, estimatedBytes: bytes, fileBytes: written.bytes.byteLength });
        }
        const store = open(env, namespace, { batchLimits: { maxRows: 1_000_000, maxBytes: 1024 * 1024 * 1024 } });
        await store.ensureTable();
        const result = await store.append({ batchId: "measure-" + mib + "-" + run, dayRange: ["2024-03-01" as Day, "2024-03-01" as Day], rows: events });
        return Response.json({ rows: events.length, estimatedBytes: bytes, ...result });
      }
      return new Response("not found", { status: 404 });
    } catch (error) {
      return Response.json({ error: { name: error?.name, message: String(error?.message), slice: error?.slice } });
    }
  },
};
`;

class RemoteStore implements ArchiveStore {
  capabilities: ArchiveStore["capabilities"] = { rowDelete: "deletion-vector" };
  constructor(
    private readonly dispatch: (
      path: string,
      init?: RequestInit,
    ) => Promise<Response>,
    private readonly namespace: string,
  ) {}
  private async call(method: string, ...args: unknown[]): Promise<never> {
    const response = await this.dispatch("rpc", {
      method: "POST",
      body: JSON.stringify({ namespace: this.namespace, method, args }),
    });
    const body = (await response.json()) as {
      result?: unknown;
      error?: { name: string; message: string; slice?: string };
    };
    if (body.error) {
      throw new Error(`${body.error.name}: ${body.error.message}`);
    }
    return body.result as never;
  }
  ensureTable = () => this.call("ensureTable");
  append: ArchiveStore["append"] = (b) => this.call("append", b);
  hasBatch: ArchiveStore["hasBatch"] = (...a) => this.call("hasBatch", ...a);
  batchEventIds: ArchiveStore["batchEventIds"] = (...a) =>
    this.call("batchEventIds", ...a);
  query: ArchiveStore["query"] = (q) => this.call("query", q);
  getEvent: ArchiveStore["getEvent"] = (...a) => this.call("getEvent", ...a);
  deleteWhere: ArchiveStore["deleteWhere"] = (r) => this.call("deleteWhere", r);
  hardErase: ArchiveStore["hardErase"] = (r) => this.call("hardErase", r);
  expireSnapshots: ArchiveStore["expireSnapshots"] = (o) =>
    this.call("expireSnapshots", o);
  deleteOlderThan: ArchiveStore["deleteOlderThan"] = (...a) =>
    this.call("deleteOlderThan", ...a);
  deleteProject: ArchiveStore["deleteProject"] = (p) =>
    this.call("deleteProject", p);
  /** Where the needle still appears under the table location, scanned inside the Worker. */
  scanForSubject = (needle: string): Promise<string[]> =>
    this.call("scanForSubject", needle);
}

/** The workerd child processes of this process (Miniflare starts one). */
function workerdPids(): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], {
    encoding: "utf8",
  });
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .filter(
      (m) => Number(m[2]) === process.pid && /workerd/.test(m[3] as string),
    )
    .map((m) => Number(m[1]));
}
function sample(pids: number[]): { rssMiB: number; cpuSec: number } {
  let rss = 0;
  let cpu = 0;
  for (const pid of pids) {
    const out = execFileSync("ps", ["-o", "rss=,time=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    const [kb, time] = out.split(/\s+/);
    rss += Number(kb) / 1024;
    const [minutes, seconds] = (time as string).split(":");
    cpu += Number(minutes) * 60 + Number(seconds);
  }
  return { rssMiB: rss, cpuSec: cpu };
}

describe.skipIf(!enabled)(
  "native write path in workerd over Miniflare R2",
  () => {
    type Mini = {
      dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
      dispose(): Promise<void>;
    };
    let mf: Mini;
    let bundle = "";
    const startWorker = async (): Promise<Mini> => {
      const { Miniflare } = await import("miniflare");
      return new Miniflare({
        modules: true,
        script: bundle,
        compatibilityDate: "2026-01-01",
        cf: false,
        r2Buckets: { BUCKET: "m6k3" },
        bindings: { LAKEKEEPER_URL: uri, WAREHOUSE: warehouse },
      }) as never;
    };
    const dispatch = (path: string, init?: RequestInit) =>
      mf.dispatchFetch(`http://localhost/${path}`, init);
    let counter = 0;
    const unique = () =>
      `m6k3_r2_${Date.now().toString(36)}_${(counter++).toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    beforeAll(async () => {
      const require = createRequire(
        new URL("../../../../cli/package.json", import.meta.url),
      );
      const { build } = require("esbuild") as {
        build: (
          options: Record<string, unknown>,
        ) => Promise<{ outputFiles: Array<{ text: string }> }>;
      };
      const result = await build({
        stdin: {
          contents: WORKER,
          resolveDir: here,
          loader: "ts",
          sourcefile: "m6k3-worker.ts",
        },
        bundle: true,
        platform: "browser",
        format: "esm",
        write: false,
        logLevel: "silent",
        conditions: ["development"],
        target: "es2022",
      });
      bundle = result.outputFiles[0]?.text ?? "";
      expect(bundle).not.toMatch(/from "node:|require\("node:/);
      mf = await startWorker();
    }, 120_000);
    afterAll(async () => {
      await mf?.dispose();
    });

    describe("archive contract through the Worker", () => {
      archiveStoreContract(
        async () => {
          const store = new RemoteStore(dispatch, unique());
          expect(await store.ensureTable()).toEqual({ created: true });
          return store;
        },
        {
          rowDelete: "deletion-vector",
          // the scan runs in the Worker, over the Miniflare R2 objects
          scan: async (store, needle) =>
            (store as RemoteStore).scanForSubject(needle),
        },
      );
    });

    it("pages a multi-row-group file and finds an event through R2 range reads", async () => {
      const store = new RemoteStore(dispatch, unique());
      await store.ensureTable();
      const base = Date.parse("2024-03-01T00:00:00.000Z");
      const rows = Array.from({ length: 5000 }, (_, i) => {
        const at = new Date(base + i).toISOString();
        return {
          projectId: "1",
          eventId: `r${String(i).padStart(5, "0")}`,
          issueId: "issue",
          timestamp: at,
          receivedAt: at,
          level: "error",
          tags: {},
          payload: { i },
        };
      });
      await store.append({
        batchId: "paging",
        dayRange: ["2024-03-01" as Day, "2024-03-01" as Day],
        rows: rows as never,
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const page = await store.query({
          projectId: "1" as never,
          limit: 1000,
          ...(cursor ? { cursor: cursor as never } : {}),
        });
        seen.push(...page.items.map((e) => e.eventId));
        if (!page.hasMore) break;
        cursor = page.nextCursor as string;
      }
      expect(seen).toEqual(rows.map((r) => r.eventId).reverse());
      expect(
        await store.getEvent(
          "1" as never,
          "r03333" as never,
          rows[3333]?.receivedAt as never,
        ),
      ).toMatchObject({ eventId: "r03333", payload: { i: 3333 } });
    }, 120_000);

    it("measures memory and CPU at 8, 16 and 32 MiB batches in cold workerd instances", async () => {
      // A fresh workerd per size and mode: V8 keeps freed heap, so RSS only ever grows inside one
      // instance. `writer` is the pure encode (isolate memory); `append` adds R2 puts, which
      // Miniflare serves from inside the same process, so its RSS includes the R2 simulator.
      const results: Array<Record<string, unknown>> = [];
      for (const mode of ["writer", "append"] as const)
        for (const mib of [8, 16, 32]) {
          const fresh = await startWorker();
          const call = (path: string) =>
            fresh.dispatchFetch(`http://localhost/${path}`);
          try {
            await call("nothing"); // start the runtime
            const pids = workerdPids();
            expect(pids.length).toBeGreaterThan(0);
            for (const run of [1, 2]) {
              const before = sample(pids);
              let peak = before.rssMiB;
              const timer = setInterval(() => {
                try {
                  peak = Math.max(peak, sample(pids).rssMiB);
                } catch {
                  // the process list changed under us
                }
              }, 10);
              const started = performance.now();
              const response = await call(
                `measure?mode=${mode}&mib=${mib}&run=${run}&namespace=${unique()}`,
              );
              const wallMs = performance.now() - started;
              clearInterval(timer);
              const body = (await response.json()) as Record<string, unknown>;
              const after = sample(pids);
              expect(body.error, JSON.stringify(body)).toBeUndefined();
              results.push({
                mode,
                mib,
                run: run === 1 ? "cold" : "warm",
                rows: body.rows,
                fileMiB: body.fileBytes
                  ? Number((Number(body.fileBytes) / 1048576).toFixed(1))
                  : undefined,
                wallMs: Math.round(wallMs),
                cpuSec: Number((after.cpuSec - before.cpuSec).toFixed(2)),
                rssBeforeMiB: Math.round(before.rssMiB),
                rssPeakMiB: Math.round(peak),
                peakGrowthMiB: Math.round(peak - before.rssMiB),
              });
            }
          } finally {
            await fresh.dispose();
          }
        }
      mkdirSync(`${root}.agents-workspace/tmp`, { recursive: true });
      writeFileSync(
        `${root}.agents-workspace/tmp/m6k3-measure.json`,
        JSON.stringify(results, null, 2),
      );
      console.log(JSON.stringify(results));
    });
  },
);
