/**
 * The native archive on Cloud Run (M7g2b): `create` builds the native committer over the warehouse GCS
 * bucket and a Lakekeeper catalog on a private Cloud Run service. Both calls use the role's own
 * identity, through the host bindings the platform supplies from the metadata server:
 * `googleIdToken(audience)` for the catalog (audience = the catalog service URL, `run.invoker`) and
 * `googleAccessToken()` for the bucket (`sts-enabled: false`, so the catalog vends no credentials).
 * The archive role creates the warehouse, namespace and table at first use (`ensureWarehouse`);
 * the api role only reads, and a missing warehouse or table reads as empty. Web APIs only.
 */
import type {
  ArchiveStore,
  BlobStore,
  CreateContext,
} from "@moriyoshi/errtraq-core";
import { IcebergRestCatalog } from "./catalog/client.js";
import { gsLocationMapper, type LocationMapper } from "./native/blob-io.js";
import {
  GCS_READ_WRITE_SCOPE,
  GcsWarehouseBlobStore,
} from "./native/gcs-warehouse.js";
import {
  ARCHIVE_BUCKET_BINDING,
  ARCHIVE_CATALOG_URI_BINDING,
  ARCHIVE_KEY_PREFIX_BINDING,
  ARCHIVE_WAREHOUSE_BINDING,
  type GcsConfig,
  gcsConfigSchema,
} from "./stack.js";
import { WorkersArchiveStore } from "./workers.js";

/** Host objects: token sources from the platform, and overrides for tests. */
export interface GcsArchiveBindings {
  /** Mints (and caches) a Google ID token for an audience: the catalog service URL. */
  googleIdToken?: (audience: string) => string | Promise<string>;
  /** Access token of the role's identity for the given scopes, for the bucket. */
  googleAccessToken?: (scopes?: readonly string[]) => string | Promise<string>;
  /** Override for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => number;
  /** Storage JSON API root (emulators). */
  storageEndpoint?: string;
  /** Replaces the GCS bucket store (tests over other object stores). */
  blobs?: BlobStore;
  locations?: LocationMapper;
}

function required(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string {
  const value = environment?.[name];
  if (!value) throw new Error(`Missing deployed binding ${name}`);
  return value;
}

/** The native store whose first write bootstraps the catalog and creates the warehouse (idempotent). */
export class GcsArchiveStore extends WorkersArchiveStore {
  constructor(
    options: ConstructorParameters<typeof WorkersArchiveStore>[0],
    private readonly bootstrap: () => Promise<unknown>,
  ) {
    super(options);
  }
  protected override prepare(): Promise<void> {
    return this.bootstrap().then(() => undefined);
  }
}

/** The ArchiveStore a stack config and its delivered bindings describe. */
export function create(
  context: CreateContext<GcsConfig, GcsArchiveBindings>,
): ArchiveStore {
  const { bindings, environment } = context;
  const config = gcsConfigSchema.parse(context.config);
  const warehouseBucket = required(environment, ARCHIVE_BUCKET_BINDING);
  const uri = required(environment, ARCHIVE_CATALOG_URI_BINDING);
  const warehouse = required(environment, ARCHIVE_WAREHOUSE_BINDING);
  const keyPrefix = required(environment, ARCHIVE_KEY_PREFIX_BINDING);
  const { googleIdToken, googleAccessToken } = bindings;
  if (!googleIdToken)
    throw new Error("archive-iceberg-gcs requires the googleIdToken binding");
  let blobs = bindings.blobs;
  if (!blobs) {
    if (!googleAccessToken)
      throw new Error(
        "archive-iceberg-gcs requires the googleAccessToken binding",
      );
    blobs = new GcsWarehouseBlobStore({
      bucket: warehouseBucket,
      accessToken: () => googleAccessToken([GCS_READ_WRITE_SCOPE]),
      ...(bindings.storageEndpoint
        ? { endpoint: bindings.storageEndpoint }
        : {}),
      ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    });
  }
  const catalog = new IcebergRestCatalog({
    uri,
    warehouse,
    // Cloud Run checks the ID token; the catalog server ignores `Authorization` itself.
    auth: {
      type: "id-token",
      audience: new URL(uri).origin,
      idToken: googleIdToken,
    },
    ...(config.requestTimeoutMs
      ? { requestTimeoutMs: config.requestTimeoutMs }
      : {}),
    // Cloud Run's front end sets the forwarded host; keep calling the configured service URL.
    ...(config.ignoreServerUri ? { ignoreServerUri: true } : {}),
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.now ? { now: bindings.now } : {}),
  });
  return new GcsArchiveStore(
    {
      catalog,
      namespace: [config.namespace],
      table: config.table,
      blobs,
      locations:
        bindings.locations ?? gsLocationMapper({ bucket: warehouseBucket }),
      formatVersion: config.formatVersion,
      orphanGraceMs: config.orphanGraceMinutes * 60_000,
      ...(config.batchLimits ? { batchLimits: config.batchLimits } : {}),
      ...(config.retry ? { retry: config.retry } : {}),
      ...(bindings.now ? { now: bindings.now } : {}),
    },
    () =>
      catalog.ensureWarehouse({
        name: warehouse,
        gcs: { bucket: warehouseBucket, keyPrefix },
      }),
  );
}
