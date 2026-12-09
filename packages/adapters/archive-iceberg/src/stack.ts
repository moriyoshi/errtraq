import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  env,
  type InfraDescriptor,
  type InfraValue,
  out,
  stackValue,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** Environment bindings the AWS descriptor delivers; the runtime lets them override the config. */
export const ARCHIVE_WAREHOUSE_BINDING = "ERRTRAQ_ARCHIVE_WAREHOUSE";
export const ARCHIVE_CATALOG_URI_BINDING = "ERRTRAQ_ARCHIVE_CATALOG_URI";
export const ARCHIVE_REGION_BINDING = "ERRTRAQ_ARCHIVE_REGION";

/**
 * Where the AWS container image bakes the DuckDB extensions (`<dir>/<duckdb version>/<platform>/`),
 * and where the engine loads them from with autoinstall and autoload off (`extensionMode:
 * "preinstalled"`). The CLI image build and `s3TablesArchive` share this one path (D6).
 */
/** DuckDB extensions the engine loads; the image bakes exactly these. */
export const DUCKDB_EXTENSIONS = ["httpfs", "avro", "iceberg"] as const;
export const IMAGE_EXTENSION_DIRECTORY = "/opt/errtraq/duckdb-extensions";
/**
 * DuckDB `memory_limit` of the AWS image functions: the archive function has 1024 MB, a 50k-row
 * batch needed about 440 MB in the Lambda spike, and the default (80 percent) leaves Node too little.
 */
export const IMAGE_MEMORY_LIMIT = "704MB";

/**
 * Catalog authentication. Secrets are identifiers resolved through the host secret source when
 * the first request needs them; the stack config never holds a secret value.
 */
export const catalogAuthSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("none") }),
  z.strictObject({
    type: z.literal("bearer"),
    tokenSecret: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal("oauth2"),
    clientId: z.string().min(1),
    clientSecretSecret: z.string().min(1),
    tokenEndpoint: z.url().optional(),
    scope: z.string().min(1).optional(),
  }),
  z.strictObject({
    /**
     * A Google ID token for a private Cloud Run catalog, minted by the platform (the `googleIdToken`
     * binding) for `audience`: the catalog service URL, which is the catalog URI's origin when omitted.
     */
    type: z.literal("google-id-token"),
    audience: z.url().optional(),
  }),
  z.strictObject({
    type: z.literal("sigv4"),
    region: z.string().min(1),
    /** `s3tables` (default) for S3 Tables; `glue` for the Glue REST endpoint. */
    signingName: z.string().min(1).optional(),
  }),
]);
export const catalogConfigSchema = z.strictObject({
  /** The REST base URI, for example `http://localhost:8181/catalog`. */
  uri: z.url(),
  /** Lakekeeper warehouse name, or the table bucket ARN on S3 Tables. */
  warehouse: z.string().min(1).optional(),
  auth: catalogAuthSchema.default({ type: "none" }),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /**
   * Ignore a server-advertised `overrides.uri` (and `defaults.uri`) and keep calling `uri`.
   * Lakekeeper derives the advertised URI from the request Host header, which is wrong behind a
   * proxy. Off by default: the REST spec says to follow the server.
   */
  ignoreServerUri: z.boolean().default(false),
});

/** S3 settings for the DuckDB `httpfs` secret. Credentials are never stored in the config. */
export const engineS3Schema = z.strictObject({
  /** Defaults to `AWS_REGION` / `AWS_DEFAULT_REGION`, then `us-east-1`. */
  region: z.string().min(1).optional(),
  /** `host[:port]` without a scheme (DuckDB syntax), for example `winterbaume:5555`. */
  endpoint: z
    .string()
    .regex(/^[A-Za-z0-9.-]+(:\d{1,5})?$/)
    .optional(),
  urlStyle: z.enum(["path", "vhost"]).default("vhost"),
  useSsl: z.boolean().default(true),
  /**
   * Secret identifiers resolved through the secret source. When all of `accessKeyIdSecret` and
   * `secretAccessKeySecret` are absent, credentials come from the `awsCredentials` binding, then
   * from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` (the Lambda case).
   */
  accessKeyIdSecret: z.string().min(1).optional(),
  secretAccessKeySecret: z.string().min(1).optional(),
  sessionTokenSecret: z.string().min(1).optional(),
});

export const engineConfigSchema = z.strictObject({
  /** `lakekeeper` attaches a REST catalog; `s3_tables` attaches with `ENDPOINT_TYPE s3_tables`. */
  catalogType: z.enum(["lakekeeper", "s3_tables"]).default("lakekeeper"),
  /** Iceberg format version of a newly created table. 3 (deletion vectors) is the default (D3). */
  formatVersion: z.union([z.literal(2), z.literal(3)]).default(3),
  /** DuckDB `memory_limit`, for example `768MB`. */
  memoryLimit: z
    .string()
    .regex(/^\d+(\.\d+)?\s?(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i)
    .optional(),
  threads: z.number().int().min(1).max(256).optional(),
  /** DuckDB `home_directory`; must be writable (on Lambda only `/tmp` is). */
  homeDirectory: z.string().min(1).default("/tmp/errtraq-duckdb"),
  /** DuckDB `extension_directory`; for the container image, the directory the extensions are baked into. */
  extensionDirectory: z.string().min(1).optional(),
  /**
   * `runtime-install` runs `INSTALL` before `LOAD` (development, ZIP deployments with egress).
   * `preinstalled` is container mode: autoinstall and autoload are off and extensions are only
   * `LOAD`ed from `extensionDirectory`.
   */
  extensionMode: z
    .enum(["runtime-install", "preinstalled"])
    .default("runtime-install"),
  s3: engineS3Schema.prefault({}),
  /**
   * Orphan removal (`expireSnapshots`, S3-compatible object stores only): a file no snapshot
   * references is deleted once it is this old. Files a committed snapshot dropped are deleted at
   * once; this grace protects an upload whose commit has not landed yet.
   */
  orphanGraceMinutes: z.number().int().min(1).max(10080).default(60),
  /** Commit-conflict retry: attempts (including the first) and the jittered backoff bounds. */
  retry: z
    .strictObject({
      maxAttempts: z.number().int().min(1).max(20).default(8),
      baseDelayMs: z.number().int().min(0).max(60000).default(100),
      maxDelayMs: z.number().int().min(0).max(60000).default(5000),
    })
    .prefault({}),
});
/**
 * Provisioning knobs of the AWS (S3 Tables) module; ignored by every other deployment. Maintenance
 * values are bounded by the S3 Tables minimums (1 day or 1 hour, 64 MB compaction target).
 */
export const s3TablesProvisioningSchema = z.strictObject({
  /** Customer-managed KMS key for the table bucket; absent selects SSE-S3. */
  kmsKeyArn: z.string().min(1).optional(),
  /** Days before an unreferenced file is marked noncurrent (service default 3). */
  unreferencedDays: z.number().int().min(1).optional(),
  /** Days a noncurrent file is kept before deletion (service default 10). */
  nonCurrentDays: z.number().int().min(1).optional(),
  /** Table-level settings exported by the module for the step that creates the table. */
  compaction: z
    .strictObject({
      targetFileSizeMb: z.number().int().min(64).max(512).optional(),
      strategy: z.enum(["auto", "binpack", "sort", "z-order"]).optional(),
    })
    .optional(),
  snapshots: z
    .strictObject({
      maxAgeHours: z.number().int().min(1).optional(),
      minToKeep: z.number().int().min(1).optional(),
    })
    .optional(),
});
/**
 * The table-level maintenance defaults of the S3 Tables module (`infra/modules/aws/s3tables/
 * variables.tf`: `compaction_target_file_size_mb`, `compaction_strategy`, `snapshot_max_age_hours`,
 * `snapshot_min_to_keep`). `errtraq archive apply-table-maintenance` applies them to the
 * engine-created table; a test keeps this constant equal to the HCL defaults.
 */
export const S3_TABLES_MAINTENANCE_DEFAULTS = {
  compaction: { targetFileSizeMb: 512, strategy: "auto" },
  snapshots: { maxAgeHours: 120, minToKeep: 1 },
} as const;
export const configSchema = z.strictObject({
  catalog: catalogConfigSchema,
  /** Read only by the AWS descriptor (`s3TablesArchive`). */
  s3Tables: s3TablesProvisioningSchema.optional(),
  /** Iceberg namespace holding the `events` table. */
  namespace: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default("errtraq"),
  engine: engineConfigSchema.prefault({}),
});
export type Config = z.input<typeof configSchema>;
export type ParsedConfig = z.output<typeof configSchema>;
export type CatalogConfigInput = z.input<typeof catalogConfigSchema>;

export const manifest: AdapterManifest<Config> = {
  id: "archive-iceberg",
  kind: "archive",
  configSchema,
  runtimes: ["node"],
  requires: [],
  // D3 (owner decision 2026-11-25): format v3 from the start, so row deletes are deletion vectors.
  // Static default (format 3). The runtime store reports `rowDeleteModeFor(config)`, which is
  // `position-delete` when the DuckDB engine config selects format 2 (the native stacks accept 3 only).
  capabilities: { rowDelete: "deletion-vector" },
  childKinds: { catalog: "catalog", engine: "engine" },
};

/**
 * AWS: an S3 Tables table bucket and namespace (`infra/modules/aws/s3tables`). Terraform does not
 * create the `events` table: the engine's `ensureTable` sets the format version, partition spec and
 * sort order, which a Terraform table cannot express. The warehouse (table bucket ARN), catalog URI
 * and region are delivered as environment bindings that override the config at run time.
 * Grants are keyed by capability only; the stack's requirement rows give them to the `archive`
 * role (read, write, delete) and the `api` role (read), both of which run from the container image.
 */
export const infra: InfraDescriptor<Config> = {
  module: {
    provider: "aws",
    component: "s3tables",
    outputs: {
      table_bucket_arn: "string",
      table_bucket_name: "string",
      namespace: "string",
      region: "string",
      catalog_uri: "string",
      table_maintenance: "json-document",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => {
    const p = config.s3Tables;
    const inputs: Record<string, InfraValue> = {
      name: stackValue("name"),
      protection: stackValue("protection"),
      tags: stackValue("tags"),
      namespace: config.namespace ?? "errtraq",
    };
    const optional: Record<string, number | string | undefined> = {
      kms_key_arn: p?.kmsKeyArn,
      sse_algorithm: p?.kmsKeyArn ? "aws:kms" : undefined,
      unreferenced_days: p?.unreferencedDays,
      non_current_days: p?.nonCurrentDays,
      compaction_target_file_size_mb: p?.compaction?.targetFileSizeMb,
      compaction_strategy: p?.compaction?.strategy,
      snapshot_max_age_hours: p?.snapshots?.maxAgeHours,
      snapshot_min_to_keep: p?.snapshots?.minToKeep,
    };
    for (const [key, value] of Object.entries(optional))
      if (value !== undefined) inputs[key] = value;
    return inputs;
  },
  resources: { primary: out("table_bucket_arn") },
  capabilities: Object.fromEntries(
    ["read", "write", "delete"].map((capability) => [
      capability,
      { primary: out("policies", capability, "primary") },
    ]),
  ),
  bindings: [
    {
      name: ARCHIVE_WAREHOUSE_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("table_bucket_arn"),
    },
    {
      name: ARCHIVE_CATALOG_URI_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("catalog_uri"),
    },
    {
      name: ARCHIVE_REGION_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("region"),
    },
  ],
};

/** Local or Lakekeeper catalog under the standalone platform, which has no Terraform: nothing is provisioned. */
export const localInfra: InfraDescriptor<Config> = {
  module: { provider: "local", component: "archive-iceberg", outputs: {} },
  inputs: () => ({}),
  bindings: [],
  capabilities: {
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
  },
  resources: { primary: "local" },
};

/** The row delete mode the configured table format version provides (v3 deletion vectors, v2 positional deletes). */
export function rowDeleteModeFor(
  config: Pick<ParsedConfig["engine"], "formatVersion">,
): "deletion-vector" | "position-delete" {
  return config.formatVersion === 3 ? "deletion-vector" : "position-delete";
}

/**
 * A catalog the operator runs: `archive: icebergArchive({ catalog: { uri, warehouse }, ... })`.
 * Under the standalone platform nothing is provisioned. On AWS pass `existing`, an operator
 * promise that the catalog and its storage exist; it must supply every output the AWS descriptor
 * references (`table_bucket_arn` as the warehouse, `catalog_uri`, `region`, and one IAM policy
 * document per `policies.<read|write|delete>.primary`) and no module is generated.
 */
export function icebergArchive(
  config: Config,
  options: {
    existing?: Record<string, InfraValue>;
    /**
     * The workloads reach the catalog and the object store through the platform's workload identity
     * (Kubernetes, K-D6): the grant is the operator's cloud IAM, so no policy output is needed.
     */
    workloadIdentity?: boolean;
  } = {},
): AdapterSelection<Config> {
  return {
    manifest: options.workloadIdentity
      ? {
          ...manifest,
          adapterAuthorization: "workload-identity",
          capabilities: {
            ...manifest.capabilities,
            authorizationScope:
              "The pod's cloud identity; the grant on the table bucket or the catalog is the operator's (IRSA, Pod Identity).",
          },
        }
      : manifest,
    infra: options.existing ? infra : localInfra,
    config,
    runtimeModule: "@moriyoshi/errtraq-archive-iceberg",
    ...(options.existing ? { existing: options.existing } : {}),
  };
}

export interface S3TablesArchiveOptions {
  /** The AWS region of the stack's provider; the module's `region` output overrides it at run time. */
  region: string;
  namespace?: string;
  /** Provisioning knobs of the table bucket and its maintenance. */
  s3Tables?: z.input<typeof s3TablesProvisioningSchema>;
  engine?: z.input<typeof engineConfigSchema>;
  requestTimeoutMs?: number;
}

/**
 * AWS: provisions the S3 Tables table bucket and namespace and wires the adapter to them
 * (`archive: s3TablesArchive({ region: "us-east-1" })`). SigV4 credentials come from the
 * function role through the platform's `awsCredentials` binding.
 */
export function s3TablesArchive(
  options: S3TablesArchiveOptions,
): AdapterSelection<Config> {
  const config: Config = {
    catalog: {
      uri: `https://s3tables.${options.region}.amazonaws.com/iceberg`,
      auth: { type: "sigv4", region: options.region },
      ...(options.requestTimeoutMs
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
    },
    ...(options.namespace ? { namespace: options.namespace } : {}),
    ...(options.s3Tables ? { s3Tables: options.s3Tables } : {}),
    // The AWS functions run from the container image (D6): extensions are baked in, never
    // installed at run time, and the two threads the spike measured stay.
    engine: {
      extensionMode: "preinstalled",
      extensionDirectory: IMAGE_EXTENSION_DIRECTORY,
      memoryLimit: IMAGE_MEMORY_LIMIT,
      threads: 2,
      ...options.engine,
      catalogType: "s3_tables",
    },
  };
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-archive-iceberg",
  };
}

/** Native (Workers) variant bindings: the warehouse bucket, its S3 name, and the catalog token. */
export const ARCHIVE_R2_BINDING = "ERRTRAQ_ARCHIVE_R2";
export const ARCHIVE_BUCKET_BINDING = "ERRTRAQ_ARCHIVE_BUCKET";
/**
 * The Cloudflare API token that authenticates catalog calls, a `secret_text` binding the operator
 * sets on each Worker that holds an archive grant (Terraform never sees it). The archive Worker
 * needs a token that can write the catalog; the API Worker only reads, so give it a read-only
 * token under the same name.
 */
export const ARCHIVE_CATALOG_TOKEN_BINDING = "ERRTRAQ_ARCHIVE_CATALOG_TOKEN";

/**
 * The native archive on Cloudflare Workers (M6k5): the table is written and read by errtraq's own
 * Iceberg committer (`native/`), with data files in an R2 bucket reached through a binding and
 * the catalog being the account's R2 Data Catalog (Basin Catalog) on that bucket.
 */
export const nativeConfigSchema = z.strictObject({
  /** Cloudflare account that owns the warehouse bucket (32 lowercase hexadecimal characters). */
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  /** Best-effort location hint, honored only when the bucket is first created. */
  location: z.enum(["apac", "eeur", "enam", "weur", "wnam", "oc"]).optional(),
  /**
   * Terraform input only: the catalog URI when it is not `https://catalog.cloudflarestorage.com/
   * <account>/<bucket>` (the form the M6k0 probe has to confirm; the module delivers whichever
   * applies as `ERRTRAQ_ARCHIVE_CATALOG_URI`).
   */
  catalogUri: z.url().optional(),
  /** Terraform input only: the warehouse name when it is not `<account>_<bucket>` (unverified). */
  warehouse: z.string().min(1).optional(),
  /** Iceberg namespace holding the table. */
  namespace: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default("errtraq"),
  table: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default("events"),
  /** v3 only: the native committer writes deletion vectors, and no v2 position-delete writer exists. */
  formatVersion: z.literal(3).default(3),
  /**
   * The bucket name in the table locations the catalog hands out (`s3://<bucket>/<key>`) when it
   * is not the R2 bucket's own name. The form of an R2 Data Catalog location is unverified until
   * the owner-run probe (M6k0); a catalog that returns another URI form needs a `LocationMapper`
   * (the store's `locations` binding) instead.
   */
  locationBucket: z.string().min(1).optional(),
  /** `ignoreServerUri`, `requestTimeoutMs` as for the catalog client. */
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  ignoreServerUri: z.boolean().default(false),
  /**
   * Bound of one `append` and of the batches the archive worker selects (`store.batchLimits`).
   * Absent: the measured Workers bound (8 MiB of estimated event bytes, 10,000 rows).
   */
  batchLimits: z
    .strictObject({
      maxRows: z.number().int().min(1).max(100000),
      maxBytes: z
        .number()
        .int()
        .min(1024 * 1024)
        .max(64 * 1024 * 1024),
    })
    .optional(),
  /**
   * Orphan removal: an object no snapshot reaches is deleted once it is this old. The platform
   * raises it above the archive lease timeout when it is lower.
   */
  orphanGraceMinutes: z.number().int().min(1).max(10080).default(60),
  retry: engineConfigSchema.shape.retry.optional(),
});
export type NativeConfig = z.input<typeof nativeConfigSchema>;
export type ParsedNativeConfig = z.output<typeof nativeConfigSchema>;

export const nativeManifest: AdapterManifest<NativeConfig> = {
  id: "archive-iceberg-native",
  kind: "archive",
  configSchema: nativeConfigSchema,
  // The committer and reader are Web-API only: they run on Workers and, over another `BlobStore`, on Node.
  runtimes: ["workers", "node"],
  requires: [],
  capabilities: { rowDelete: "deletion-vector" },
};

/**
 * Cloudflare: a warehouse R2 bucket with an R2 Data Catalog on it (`infra/modules/cloudflare/
 * r2-data-catalog`). A Worker either has the R2 binding or not, so every capability is
 * whole-bucket access and the stack's requirement rows decide which roles get the bindings: the
 * `archive` role (read, write, delete) and the `api` role (read). The catalog token is a value
 * secret the operator sets per Worker; it is not a Terraform input and is not in state.
 */
export const nativeInfra: InfraDescriptor<NativeConfig> = {
  module: {
    provider: "cloudflare",
    component: "r2-data-catalog",
    outputs: {
      bucket_name: "string",
      catalog_uri: "string",
      warehouse: "string",
    },
  },
  inputs: (config) => ({
    name: stackValue("name"),
    protection: stackValue("protection"),
    account_id: config.accountId,
    location: config.location ?? null,
    catalog_uri: config.catalogUri ?? null,
    warehouse: config.warehouse ?? null,
  }),
  resources: { primary: out("bucket_name") },
  capabilities: Object.fromEntries(
    ["read", "write", "delete"].map((capability) => [
      capability,
      { primary: null },
    ]),
  ),
  bindings: [
    {
      name: ARCHIVE_R2_BINDING,
      kind: "platform",
      platformType: "r2",
      purpose: "primary",
      value: out("bucket_name"),
    },
    {
      name: ARCHIVE_BUCKET_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("bucket_name"),
    },
    {
      name: ARCHIVE_CATALOG_URI_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("catalog_uri"),
    },
    {
      name: ARCHIVE_WAREHOUSE_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("warehouse"),
    },
    {
      name: ARCHIVE_CATALOG_TOKEN_BINDING,
      kind: "secret",
      secretDelivery: "value",
      purpose: "primary",
      value: env(ARCHIVE_CATALOG_TOKEN_BINDING),
    },
  ] satisfies Binding[],
};

export interface R2CatalogArchiveOptions extends NativeConfig {
  /**
   * An operator promise that the bucket and its catalog exist: no module is generated and these
   * outputs (`bucket_name`, `catalog_uri`, `warehouse`) are used as they are.
   */
  existing?: Record<string, InfraValue>;
}

/**
 * Cloudflare Workers: `archive: r2CatalogArchive({ accountId })`. The archive runs from the
 * `archive` Worker (queue consumer for `archive.project`, planner and housekeeping on cron) and
 * is read by the `api` Worker for federated queries.
 */
export function r2CatalogArchive(
  options: R2CatalogArchiveOptions,
): AdapterSelection<NativeConfig> {
  const { existing, ...input } = options;
  return {
    manifest: nativeManifest,
    infra: nativeInfra,
    config: nativeConfigSchema.parse(input),
    runtimeModule: "@moriyoshi/errtraq-archive-iceberg/workers",
    ...(existing ? { existing } : {}),
  };
}

/** GCS variant bindings (the warehouse bucket and the key prefix join the shared catalog bindings). */
export const ARCHIVE_KEY_PREFIX_BINDING = "ERRTRAQ_ARCHIVE_KEY_PREFIX";

/**
 * The native archive on Cloud Run (M7g2b): errtraq's own Iceberg committer over a Lakekeeper catalog
 * on Firestore (`infra/modules/google/lakekeeper-firestore`, a private Cloud Run service) and the
 * warehouse GCS bucket. The catalog is called with a Cloud Run ID token and the bucket is reached
 * with the role's own access token, both from the metadata server through the platform's
 * `googleIdToken` and `googleAccessToken` bindings.
 */
export const gcsConfigSchema = z.strictObject({
  /** Terraform inputs of the catalog module; never defaulted (D7, D8). */
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  location: z.string().regex(/^[a-z]+-[a-z]+[0-9]+$/),
  /**
   * The released lakekeeper-firestore image in the project's Artifact Registry (a sha256 digest, or a
   * tag that is not `latest`; the module enforces it). Build it with the catalog repository's
   * `deploy/cloudbuild.yaml`; nothing here builds it.
   */
  image: z.string().min(1),
  /** Lakekeeper warehouse the archive role creates at first use. */
  warehouse: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]{0,62}$/)
    .default("errtraq"),
  /** Object key prefix of the warehouse inside the bucket. */
  keyPrefix: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
    .default("warehouse"),
  namespace: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default("errtraq"),
  table: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default("events"),
  /** v3 only: the native committer writes deletion vectors, and no v2 position-delete writer exists. */
  formatVersion: z.literal(3).default(3),
  /** Catalog ingress: `all` (gated by `run.invoker`) or `internal` (callers need Direct VPC egress). */
  ingress: z.enum(["all", "internal"]).optional(),
  /** Named principals that may call the catalog besides the archive and api service accounts. */
  invokers: z.array(z.string().min(1)).max(50).optional(),
  minInstances: z.number().int().min(1).max(100).optional(),
  maxInstances: z.number().int().min(1).max(100).optional(),
  /** Exact Firestore database id of the catalog; absent derives `<stack>-catalog`. */
  databaseId: z.string().min(1).optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  ignoreServerUri: z.boolean().default(false),
  batchLimits: nativeConfigSchema.shape.batchLimits,
  orphanGraceMinutes: z.number().int().min(1).max(10080).default(60),
  retry: engineConfigSchema.shape.retry.optional(),
});
export type GcsConfig = z.input<typeof gcsConfigSchema>;
export type ParsedGcsConfig = z.output<typeof gcsConfigSchema>;

export const gcsManifest: AdapterManifest<GcsConfig> = {
  id: "archive-iceberg-gcs",
  kind: "archive",
  configSchema: gcsConfigSchema,
  runtimes: ["node"],
  requires: [],
  capabilities: { rowDelete: "deletion-vector" },
};

/**
 * Google Cloud: the catalog module `lakekeeper-firestore`. Grants are keyed by capability only; the
 * stack's requirement rows give them to the `archive` role (read, write, delete) and the `api` role
 * (read). The bucket roles come from the module's `policies.<capability>.primary`, and `read` also
 * carries `roles/run.invoker` on the catalog service, since every read of the archive goes through
 * the catalog. The warehouse, namespace and table are created by the archive role at first use.
 */
export const gcsInfra: InfraDescriptor<GcsConfig> = {
  module: {
    provider: "google",
    component: "lakekeeper-firestore",
    outputs: {
      service_url: "string",
      catalog_uri: "string",
      warehouse: "string",
      bucket_name: "string",
      key_prefix: "string",
      namespace: "string",
      database_id: "string",
      service_account_email: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => {
    const inputs: Record<string, InfraValue> = {
      name: stackValue("name"),
      protection: stackValue("protection"),
      labels: stackValue("tags"),
      project_id: config.projectId,
      location: config.location,
      image: config.image,
      warehouse_name: config.warehouse ?? "errtraq",
      key_prefix: config.keyPrefix ?? "warehouse",
      namespace: config.namespace ?? "errtraq",
    };
    const optional: Record<string, InfraValue | undefined> = {
      ingress: config.ingress,
      invokers: config.invokers,
      min_instances: config.minInstances,
      max_instances: config.maxInstances,
      database_id: config.databaseId,
    };
    for (const [key, value] of Object.entries(optional))
      if (value !== undefined) inputs[key] = value;
    return inputs;
  },
  resources: { primary: out("bucket_name") },
  capabilities: Object.fromEntries(
    ["read", "write", "delete"].map((capability) => [
      capability,
      { primary: out("policies", capability, "primary") },
    ]),
  ),
  bindings: [
    {
      name: ARCHIVE_CATALOG_URI_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("catalog_uri"),
    },
    {
      name: ARCHIVE_WAREHOUSE_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("warehouse"),
    },
    {
      name: ARCHIVE_BUCKET_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("bucket_name"),
    },
    {
      name: ARCHIVE_KEY_PREFIX_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("key_prefix"),
    },
  ] satisfies Binding[],
};

export interface GcsCatalogArchiveOptions extends GcsConfig {
  /**
   * An operator promise that the catalog and its bucket exist: no module is generated and these
   * outputs (`catalog_uri`, `warehouse`, `bucket_name`, `key_prefix`, and one `policies.<read|write|
   * delete>.primary` binding document each) are used as they are.
   */
  existing?: Record<string, InfraValue>;
}

/**
 * Cloud Run: `archive: gcsCatalogArchive({ projectId, location, image })`. The archive runs from
 * the `archive` service (Pub/Sub push for `archive.project`, planner and housekeeping on
 * Cloud Scheduler) and is read by the `api` service for federated queries.
 */
export function gcsCatalogArchive(
  options: GcsCatalogArchiveOptions,
): AdapterSelection<GcsConfig> {
  const { existing, ...input } = options;
  return {
    manifest: gcsManifest,
    infra: gcsInfra,
    config: gcsConfigSchema.parse(input),
    runtimeModule: "@moriyoshi/errtraq-archive-iceberg/gcp",
    ...(existing ? { existing } : {}),
  };
}
