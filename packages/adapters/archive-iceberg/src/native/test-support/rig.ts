// The wiring of the crash and erasure matrix (M6l3): a `NativeArchiveStore` whose object store and
// catalog wire are instrumented by one `FaultInjector`, so a cell can crash it before or after any
// single object write, object delete, catalog load or catalog commit, on top of the port-level
// operations (`archive.*`, `meta.*`, ...) the archival and erasure workers already expose.
// Test support only: nothing here is part of the package.
//
// Operation names added by the rig (scope `store.` marks the native store's own object IO, apart
// from the workers' `blob.` overflow-payload IO):
//   store.blob.put | get | head | list | delete   objects of the table (data, manifests, Puffin, records)
//   catalog.load                                  GET table
//   catalog.commit                                POST table; "before" drops the request, "after"
//                                                 applies it and then loses the response (unknown outcome)
//
// A rig is a local one (the store runs in this process; `openFakeRig` here, the Lakekeeper lane in
// `matrix.opt-in.test.ts`) or a Worker one (the store runs inside workerd and these controls are
// remote; `matrix.workerd.opt-in.test.ts`). Only a local rig can show what is in the warehouse.
import type { ArchiveStore, BlobStore } from "@moriyoshi/errtraq-core";
import {
  type FakeClock,
  FaultInjector,
  type FaultPlan,
  MemoryBlobStore,
} from "@moriyoshi/errtraq-testing";
import type { IcebergRestCatalog } from "../../catalog/client.js";
import type { TableMetadata } from "../../catalog/types.js";
import { type LocationMapper, s3LocationMapper } from "../blob-io.js";
import type { CommitRetryOptions } from "../commit.js";
import {
  NativeArchiveStore,
  type NativeArchiveStoreOptions,
} from "../store.js";
import { fakeCatalog } from "./fake-catalog.js";
import { injectBlobs, injectCatalogFetch, type RigHooks } from "./inject.js";

export {
  injectBlobs,
  injectCatalogFetch,
  type RigHooks,
} from "./inject.js";

export const MATRIX_RETRY: CommitRetryOptions = {
  sleep: async () => {},
  random: () => 0,
};

/** What the matrix needs of the store: the port, the orphan sweep and the decoding scan. */
export interface RigStore extends ArchiveStore {
  sweepOrphans(options?: {
    graceMs?: number;
    maxDeletes?: number;
    maxIntents?: number;
    fullSweep?: "auto" | "force" | "skip";
  }): Promise<{ deleted: string[] }>;
  scanForSubject(needle: string): Promise<string[]>;
}

/** The injector of the store's own IO, possibly in another isolate. */
export interface FaultControl {
  reset(): Promise<void>;
  arm(plan: FaultPlan): Promise<void>;
  disarm(): Promise<void>;
  calls(): Promise<Record<string, number>>;
  fired(): Promise<number>;
}

export interface NativeRig {
  /** The store under test; its IO is instrumented. */
  store: RigStore;
  /** Port-level injector for the workers (`archive.*`, `meta.*`, ...), always in this process. */
  faults: FaultInjector;
  /** The store's own IO. When `shared`, it is `faults` itself and counts are one set. */
  native: FaultControl;
  shared: boolean;
  /** Local rigs only. */
  hooks?: RigHooks;
  /** The warehouse's objects, unwrapped (a local rig). */
  blobs?: BlobStore;
  /** The key of a table location in `blobs`. */
  keyOf?(location: string): string;
  /** The table's metadata as the catalog holds it now (a local rig). */
  metadata?(): Promise<TableMetadata>;
  /**
   * Another writer on the same table and warehouse, outside the injector. `gate` runs before each
   * of its catalog commits (park it to hold the writer between "files written" and "commit").
   */
  peer?(options?: {
    gate?: (commit: number) => Promise<void>;
    orphanGraceMs?: number;
  }): NativeArchiveStore;
  /** Keys of the warehouse under `prefix` (a local rig). */
  keys?(prefix?: string): Promise<string[]>;
}

export interface RigOptions {
  /** Snapshot and object-name times follow this clock. */
  clock: FakeClock;
  formatVersion?: 3;
  orphanGraceMs?: number;
  fileRows?: number;
  retry?: CommitRetryOptions;
  /** The store's read cache (`read-cache.ts`); absent: none. */
  readCache?: { maxBytes: number; ttlMs: number };
  /** More options of a local rig's store (`intents.test.ts`: alerts, retention, sweep cadence). */
  storeOptions?: Partial<NativeArchiveStoreOptions>;
}

/** A `FaultControl` over a local injector. */
export function localControl(faults: FaultInjector): FaultControl {
  return {
    reset: async () => faults.reset(),
    arm: async (plan) => void faults.arm(plan),
    disarm: async () => faults.disarm(),
    calls: async () => faults.calls(),
    fired: async () => faults.fired.length,
  };
}

export interface LocalParts {
  options: RigOptions;
  /** A client of the REST catalog whose `fetch` is `wrap(<the real one>)`. */
  catalog(wrap: (inner: typeof fetch) => typeof fetch): IcebergRestCatalog;
  blobs: BlobStore;
  locations: LocationMapper;
  namespace: string;
  metadata(): Promise<TableMetadata>;
  /** Defaults to the clock of the options. */
  now?: () => number;
}

/** A rig whose store runs in this process, over any catalog and object store. */
export async function buildLocalRig(parts: LocalParts): Promise<NativeRig> {
  const { options, locations } = parts;
  const faults = new FaultInjector();
  const hooks: RigHooks = {};
  const now = parts.now ?? (() => Date.parse(options.clock.now()));
  const make = (
    catalog: IcebergRestCatalog,
    blobs: BlobStore,
    orphanGraceMs: number | undefined,
  ) =>
    new NativeArchiveStore({
      catalog,
      namespace: [parts.namespace],
      blobs,
      locations,
      now,
      retry: options.retry ?? MATRIX_RETRY,
      ...(options.formatVersion
        ? { formatVersion: options.formatVersion }
        : {}),
      ...(options.fileRows ? { fileRows: options.fileRows } : {}),
      ...(options.readCache ? { readCache: options.readCache } : {}),
      ...(orphanGraceMs === undefined ? {} : { orphanGraceMs }),
      ...options.storeOptions,
    });
  const store = make(
    parts.catalog((inner) => injectCatalogFetch(inner, faults, hooks)),
    injectBlobs(parts.blobs, faults),
    options.orphanGraceMs,
  );
  await store.ensureTable();
  return {
    store,
    faults,
    native: localControl(faults),
    shared: true,
    hooks,
    blobs: parts.blobs,
    keyOf: (location) => locations.toKey(location),
    metadata: parts.metadata,
    peer(peerOptions = {}) {
      let commits = 0;
      const gate = peerOptions.gate;
      return make(
        parts.catalog(
          (inner) =>
            (async (input: string | URL | Request, init?: RequestInit) => {
              const url = new URL(
                typeof input === "string" || input instanceof URL
                  ? input
                  : input.url,
              );
              if (
                gate &&
                (init?.method ?? "GET") === "POST" &&
                /\/tables\/[^/]+$/.test(url.pathname)
              )
                await gate(++commits);
              return inner(input, init);
            }) as typeof fetch,
        ),
        parts.blobs,
        peerOptions.orphanGraceMs ?? options.orphanGraceMs,
      );
    },
    async keys(prefix = "") {
      const out: string[] = [];
      let cursor: Parameters<BlobStore["list"]>[1];
      do {
        const page = await parts.blobs.list(prefix, cursor, 1000);
        out.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return out;
    },
  };
}

/** A fresh native store over the in-memory REST catalog and a memory object store. */
export async function openFakeRig(options: RigOptions): Promise<NativeRig> {
  const fake = fakeCatalog();
  return buildLocalRig({
    options,
    catalog: (wrap) => fake.clientOver(wrap),
    blobs: new MemoryBlobStore(),
    locations: s3LocationMapper({ bucket: "wh" }),
    namespace: "ns",
    metadata: async () => fake.tables.get("ns.events") as TableMetadata,
  });
}
