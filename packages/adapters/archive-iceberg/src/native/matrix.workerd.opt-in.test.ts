// Opt-in: the M6l3 crash and erasure matrix (`test-support/matrix.ts`, layers 1 and 2; 2d to 5 need a
// local rig and are not registered here) with the
// native store inside workerd (Miniflare), writing its data, manifests and Puffin files to a
// Miniflare R2 bucket through the real `blob-r2-binding` adapter, against Lakekeeper for the
// catalog. The M4 workers, the fault injector at the port and the scenarios run in this process
// and call the Worker over fetch; the injector of the store's own IO (object writes, deletes, loads
// and catalog commits) lives in the Worker and is armed through `/faults`.
//
// What it cannot show: the warehouse is inside Miniflare R2, which this process cannot list, so the
// table-soundness checks and the maintenance-interaction tests (layers 3 to 5) run in the Node
// lanes only. The physical-removal scan runs inside the Worker (`scanForSubject`), over R2.
//
//   (stack up as in matrix.opt-in.test.ts)
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog ERRTRAQ_WORKERD_CHECK=1 \
//     pnpm exec vitest run packages/adapters/archive-iceberg/src/native/matrix.workerd.opt-in
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ArchiveStore } from "@moriyoshi/errtraq-core";
import { FaultInjector, InjectedFault } from "@moriyoshi/errtraq-testing";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import { WORKERS_READ_CACHE } from "../workers.js";
import { registerMatrix } from "./test-support/matrix.js";
import type {
  FaultControl,
  NativeRig,
  RigOptions,
  RigStore,
} from "./test-support/rig.js";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const enabled = Boolean(uri && process.env.ERRTRAQ_WORKERD_CHECK);
vi.setConfig({ testTimeout: 3_600_000, hookTimeout: 300_000 });
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../../../../../", import.meta.url));

const WORKER = `
import { NativeArchiveStore } from "./store.ts";
import { s3LocationMapper as mapper } from "./blob-io.ts";
import { IcebergRestCatalog } from "../catalog/client.ts";
import { injectBlobs, injectCatalogFetch } from "./test-support/inject.ts";
import { FaultInjector } from ${JSON.stringify(`${root}packages/testing/src/faults.ts`)};
import { R2BlobStore } from ${JSON.stringify(`${root}packages/adapters/blob-r2-binding/src/runtime.ts`)};

// One store and one injector per namespace; the clock follows the caller's (a test scenario's).
const states = new Map();
function stateOf(env, namespace) {
  let st = states.get(namespace);
  if (st) return st;
  st = { faults: new FaultInjector(), nowMs: Date.now() };
  st.store = new NativeArchiveStore({
    catalog: new IcebergRestCatalog({
      uri: env.LAKEKEEPER_URL,
      warehouse: env.WAREHOUSE,
      fetch: injectCatalogFetch((input, init) => fetch(input, init), st.faults),
    }),
    namespace: [namespace],
    blobs: injectBlobs(new R2BlobStore({ bucket: env.BUCKET, allowedPrefixes: [""] }), st.faults),
    locations: mapper({ bucket: "errtraq-archive" }),
    now: () => st.nowMs,
    retry: { sleep: async () => {}, random: () => 0 },
    // The production Workers archive shares what lookups read (WORKERS_READ_CACHE).
    readCache: ${JSON.stringify(WORKERS_READ_CACHE)},
  });
  states.set(namespace, st);
  return st;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      const body = await request.json();
      const st = stateOf(env, body.namespace);
      if (typeof body.now === "number") st.nowMs = body.now;
      if (url.pathname === "/rpc") {
        const { method, args } = body;
        return Response.json({ result: (await st.store[method](...args)) ?? null });
      }
      if (url.pathname === "/faults") {
        const f = st.faults;
        switch (body.action) {
          case "reset": f.reset(); return Response.json({ result: null });
          case "arm": f.arm(body.plan); return Response.json({ result: null });
          case "disarm": f.disarm(); return Response.json({ result: null });
          case "calls": return Response.json({ result: f.calls() });
          case "fired": return Response.json({ result: f.fired.length });
        }
      }
      return new Response("not found", { status: 404 });
    } catch (error) {
      return Response.json({ error: { name: error?.name, message: String(error?.message) } });
    }
  },
};
`;

type Dispatch = (path: string, init?: RequestInit) => Promise<Response>;

/** The store as the Worker runs it, called over fetch; faults it meets surface as `InjectedFault`. */
class RemoteStore implements RigStore {
  capabilities: ArchiveStore["capabilities"] = { rowDelete: "deletion-vector" };
  constructor(
    private readonly dispatch: Dispatch,
    private readonly namespace: string,
    private readonly now: () => number,
  ) {}
  async post(path: string, payload: object): Promise<never> {
    const response = await this.dispatch(path, {
      method: "POST",
      body: JSON.stringify({
        namespace: this.namespace,
        now: this.now(),
        ...payload,
      }),
    });
    const body = (await response.json()) as {
      result?: unknown;
      error?: { name: string; message: string };
    };
    if (body.error) {
      // a fault the Worker's injector fired, in whatever the native store wrapped it in
      if (body.error.message.includes("Injected fault"))
        throw new InjectedFault({ op: "worker", nth: 0, when: "after" });
      throw new Error(`${body.error.name}: ${body.error.message}`);
    }
    return body.result as never;
  }
  private call(method: string, ...args: unknown[]): Promise<never> {
    return this.post("rpc", { method, args });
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
  sweepOrphans: RigStore["sweepOrphans"] = (o) =>
    this.call("sweepOrphans", o ?? {});
  scanForSubject = (needle: string): Promise<string[]> =>
    this.call("scanForSubject", needle);
}

describe.skipIf(!enabled)(
  "native crash and erasure matrix inside workerd over Miniflare R2",
  () => {
    type Mini = {
      dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
      dispose(): Promise<void>;
    };
    let mf: Mini;
    const dispatch: Dispatch = (path, init) =>
      mf.dispatchFetch(`http://localhost/${path}`, init);
    let counter = 0;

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
          sourcefile: "m6l3-worker.ts",
        },
        bundle: true,
        platform: "browser",
        format: "esm",
        write: false,
        logLevel: "silent",
        conditions: ["development"],
        target: "es2022",
      });
      const bundle = result.outputFiles[0]?.text ?? "";
      expect(bundle).not.toMatch(/from "node:|require\("node:/);
      const { Miniflare } = await import("miniflare");
      mf = (await new Miniflare({
        modules: true,
        script: bundle,
        compatibilityDate: "2026-01-01",
        cf: false,
        r2Buckets: { BUCKET: "m6l3" },
        bindings: { LAKEKEEPER_URL: uri, WAREHOUSE: warehouse },
      })) as never;
    }, 120_000);
    afterAll(async () => {
      await mf?.dispose();
    });

    const control = (namespace: string): FaultControl => {
      const post = async (payload: object) => {
        const response = await dispatch("faults", {
          method: "POST",
          body: JSON.stringify({ namespace, ...payload }),
        });
        const body = (await response.json()) as {
          result?: unknown;
          error?: { message: string };
        };
        if (body.error) throw new Error(body.error.message);
        return body.result;
      };
      return {
        reset: async () => void (await post({ action: "reset" })),
        arm: async (plan) => void (await post({ action: "arm", plan })),
        disarm: async () => void (await post({ action: "disarm" })),
        calls: async () =>
          (await post({ action: "calls" })) as Record<string, number>,
        fired: async () => (await post({ action: "fired" })) as number,
      };
    };

    async function open(options: RigOptions): Promise<NativeRig> {
      const namespace = `m6l3_r2_${Date.now().toString(36)}_${(counter++).toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const store = new RemoteStore(dispatch, namespace, () =>
        Date.parse(options.clock.now()),
      );
      expect(await store.ensureTable()).toEqual({ created: true });
      return {
        store,
        faults: new FaultInjector(),
        native: control(namespace),
        shared: false,
      };
    }

    registerMatrix({
      name: "workerd, Miniflare R2, Lakekeeper",
      local: false,
      open,
      minCells: { archival: 50, erasure: 100 },
    });
  },
);
