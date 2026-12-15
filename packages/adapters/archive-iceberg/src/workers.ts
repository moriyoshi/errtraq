/**
 * The native archive on Cloudflare Workers (M6k5): `create` builds `NativeArchiveStore` from the
 * bindings the `r2CatalogArchive` descriptor delivers. The warehouse bucket is an R2 binding, the
 * catalog is the account's R2 Data Catalog reached with a bearer token the operator sets as a
 * Worker secret, and no engine runs: the committer, the read path, the erasure writers and the
 * maintenance are `native/`. Workers-safe (Web APIs and the Workers bindings only).
 */
import type {
  ArchiveStore,
  BlobStore,
  CreateContext,
  Day,
} from "@moriyoshi/errtraq-core";
import type { CatalogAuth } from "./catalog/auth.js";
import { IcebergRestCatalog } from "./catalog/client.js";
import { CatalogNotFoundError } from "./catalog/errors.js";
import { type LocationMapper, s3LocationMapper } from "./native/blob-io.js";
import { isR2Bucket, R2WarehouseBlobStore } from "./native/r2-warehouse.js";
import { NativeArchiveStore } from "./native/store.js";
import {
  ARCHIVE_BUCKET_BINDING,
  ARCHIVE_CATALOG_TOKEN_BINDING,
  ARCHIVE_CATALOG_URI_BINDING,
  ARCHIVE_R2_BINDING,
  ARCHIVE_WAREHOUSE_BINDING,
  type NativeConfig,
  nativeConfigSchema,
} from "./stack.js";

/** Host objects only a test or a probe-driven deployment supplies. */
export interface NativeArchiveBindings {
  /** The `R2Bucket` of the warehouse (`ERRTRAQ_ARCHIVE_R2`), or any `BlobStore` over it. */
  [ARCHIVE_R2_BINDING]?: unknown;
  /** The catalog token (`ERRTRAQ_ARCHIVE_CATALOG_TOKEN`, a Worker secret), read when a request needs it. */
  [ARCHIVE_CATALOG_TOKEN_BINDING]?: string;
  /** Override for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => number;
  /**
   * The Iceberg location form the catalog accepts. Default `s3://<bucket>/<key>` with the
   * configured scheme; supply another once the owner-run probe (M6k0) shows R2 Data Catalog's.
   */
  locations?: LocationMapper;
  /** Replaces the R2 binding (tests over other object stores). */
  blobs?: BlobStore;
  /**
   * The least orphan grace the platform allows, in milliseconds: the lease an archive run holds
   * plus a margin (the Cloudflare platform sets it from its invocation budget). A configured
   * `orphanGraceMinutes` below it is raised to it, so `expireSnapshots` never deletes a file an
   * in-flight run just uploaded. Absent: the configured grace stands.
   */
  orphanGraceFloorMs?: number;
}

function required(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string {
  const value = environment?.[name];
  if (!value) throw new Error(`Missing deployed binding ${name}`);
  return value;
}

/**
 * The store with its table created on first write: nothing touches the catalog on a cold start
 * (the `api` Worker only reads, and an archive nothing was written to is never queried), and the
 * first `append` or `hasBatch` creates the table with explicit field ids. Until then every other
 * operation sees an empty archive instead of failing on the missing table, so housekeeping and
 * federated reads are safe on a fresh stack.
 */
/** The read cache of the Workers archive (`read-cache.ts`). */
export const WORKERS_READ_CACHE = { maxBytes: 16 * 1024 * 1024, ttlMs: 60_000 };

export class WorkersArchiveStore extends NativeArchiveStore {
  private ready: Promise<unknown> | undefined;
  /** Runs once before the table is ensured (a catalog that needs its warehouse created, M7g2b); default none. */
  protected prepare(): Promise<void> {
    return Promise.resolve();
  }
  private ensure(): Promise<unknown> {
    if (!this.ready)
      this.ready = this.prepare()
        .then(() => this.ensureTable())
        .catch((error) => {
          this.ready = undefined;
          throw error;
        });
    return this.ready;
  }
  private async orEmpty<T>(action: () => Promise<T>, empty: T): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof CatalogNotFoundError) return empty;
      throw error;
    }
  }
  override async append(
    batch: Parameters<NativeArchiveStore["append"]>[0],
  ): ReturnType<NativeArchiveStore["append"]> {
    await this.ensure();
    return super.append(batch);
  }
  override async hasBatch(
    batchId: string,
    dayRange: [Day, Day],
  ): Promise<boolean> {
    await this.ensure();
    return super.hasBatch(batchId, dayRange);
  }
  override batchEventIds(
    ...args: Parameters<NativeArchiveStore["batchEventIds"]>
  ): ReturnType<NativeArchiveStore["batchEventIds"]> {
    return this.orEmpty(() => super.batchEventIds(...args), []);
  }
  override query(
    ...args: Parameters<NativeArchiveStore["query"]>
  ): ReturnType<NativeArchiveStore["query"]> {
    return this.orEmpty(() => super.query(...args), {
      items: [],
      hasMore: false,
      nextCursor: null,
    });
  }
  override getEvent(
    ...args: Parameters<NativeArchiveStore["getEvent"]>
  ): ReturnType<NativeArchiveStore["getEvent"]> {
    return this.orEmpty(() => super.getEvent(...args), null);
  }
  override deleteWhere(
    ...args: Parameters<NativeArchiveStore["deleteWhere"]>
  ): ReturnType<NativeArchiveStore["deleteWhere"]> {
    return this.orEmpty(() => super.deleteWhere(...args), {
      snapshotId: null,
      rowsDeleted: 0,
      files: [],
    });
  }
  override deleteOlderThan(
    ...args: Parameters<NativeArchiveStore["deleteOlderThan"]>
  ): ReturnType<NativeArchiveStore["deleteOlderThan"]> {
    return this.orEmpty(() => super.deleteOlderThan(...args), {
      rowsDeleted: 0,
    });
  }
  /**
   * Unlike the reads, project deletion never degrades to "nothing to delete": it ensures the table
   * (an archive nothing was written to then has an empty one, so the result is a true zero) and
   * lets an unavailable catalog, warehouse or credentials fail, so the deletion flow does not mark
   * the archive step done with nothing deleted (project deletion plan, owner decision Q8).
   */
  override async deleteProject(
    ...args: Parameters<NativeArchiveStore["deleteProject"]>
  ): ReturnType<NativeArchiveStore["deleteProject"]> {
    await this.ensure();
    return super.deleteProject(...args);
  }
  override expireSnapshots(
    ...args: Parameters<NativeArchiveStore["expireSnapshots"]>
  ): ReturnType<NativeArchiveStore["expireSnapshots"]> {
    return this.orEmpty(() => super.expireSnapshots(...args), undefined);
  }
  override sweepOrphans(
    ...args: Parameters<NativeArchiveStore["sweepOrphans"]>
  ): ReturnType<NativeArchiveStore["sweepOrphans"]> {
    return this.orEmpty(() => super.sweepOrphans(...args), {
      scanned: 0,
      candidates: 0,
      deleted: [],
      fullSweep: false,
      intents: {
        resolved: 0,
        committed: 0,
        deleted: [],
        expired: [],
        undecided: [],
        corrupt: [],
        failed: [],
      },
    });
  }
}

/** The ArchiveStore a stack config and its delivered bindings describe. */
export function create(
  context: CreateContext<NativeConfig, NativeArchiveBindings>,
): ArchiveStore {
  const { bindings, environment, secretSource } = context;
  const config = nativeConfigSchema.parse(context.config);
  const warehouseBucket = required(environment, ARCHIVE_BUCKET_BINDING);
  const uri = required(environment, ARCHIVE_CATALOG_URI_BINDING);
  const warehouse = required(environment, ARCHIVE_WAREHOUSE_BINDING);
  let blobs = bindings.blobs;
  if (!blobs) {
    const bucket = bindings[ARCHIVE_R2_BINDING];
    if (!isR2Bucket(bucket))
      throw new Error(`Missing R2 bucket binding ${ARCHIVE_R2_BINDING}`);
    blobs = new R2WarehouseBlobStore(bucket);
  }
  const auth: CatalogAuth = {
    type: "bearer",
    token: () => {
      const delivered = bindings[ARCHIVE_CATALOG_TOKEN_BINDING];
      if (delivered) return delivered;
      if (!secretSource)
        throw new Error(
          "archive-iceberg catalog auth requires a secret source",
        );
      return secretSource.read(ARCHIVE_CATALOG_TOKEN_BINDING);
    },
  };
  const catalog = new IcebergRestCatalog({
    uri,
    warehouse,
    auth,
    ...(config.requestTimeoutMs
      ? { requestTimeoutMs: config.requestTimeoutMs }
      : {}),
    ...(config.ignoreServerUri ? { ignoreServerUri: true } : {}),
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.now ? { now: bindings.now } : {}),
  });
  return new WorkersArchiveStore({
    catalog,
    namespace: [config.namespace],
    table: config.table,
    blobs,
    locations:
      bindings.locations ??
      s3LocationMapper({ bucket: config.locationBucket ?? warehouseBucket }),
    formatVersion: config.formatVersion,
    // R2 Data Catalog refuses the metrics properties; keep its compaction off (the runbook).
    metricsProperties: false,
    orphanGraceMs: Math.max(
      config.orphanGraceMinutes * 60_000,
      bindings.orphanGraceFloorMs ?? 0,
    ),
    // One isolate serves many requests: share what lookups read (the table head is still loaded
    // per lookup). 16 MB of the isolate's 128 MB, and a minute.
    readCache: WORKERS_READ_CACHE,
    ...(config.batchLimits ? { batchLimits: config.batchLimits } : {}),
    ...(config.retry ? { retry: config.retry } : {}),
    ...(bindings.now ? { now: bindings.now } : {}),
  });
}
