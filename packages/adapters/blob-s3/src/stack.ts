import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  configReference,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  out,
  stackValue,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import {
  BLOB_ACCESS_KEY_ID_BINDING,
  BLOB_SECRET_ACCESS_KEY_BINDING,
  BLOB_SESSION_TOKEN_BINDING,
} from "./bindings.js";

export {
  BLOB_ACCESS_KEY_ID_BINDING,
  BLOB_SECRET_ACCESS_KEY_BINDING,
  BLOB_SESSION_TOKEN_BINDING,
};

/** SQS retains messages for at most 14 days; claim checks must outlive any redrive. */
export const MIN_RECORD_CLAIM_RETENTION_DAYS = 15;
export const configSchema = z.strictObject({
  region: z.string().min(1).optional(),
  endpoint: z.url().optional(),
  forcePathStyle: z.boolean().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
  bodyIdleTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /**
   * Days before grouped-record claim checks (`payloads/records/`) expire. It must exceed SQS's
   * 14-day maximum message retention; a message redriven after expiry fails as poison and lands
   * in the DLQ.
   */
  recordClaimRetentionDays: z
    .number()
    .int()
    .min(MIN_RECORD_CLAIM_RETENTION_DAYS)
    .max(3650)
    .optional(),
  /**
   * The longest per-project event retention in the stack. Projects must not be configured with a
   * longer retention: orphaned overflow payloads expire after this plus the margin.
   */
  maxEventRetentionDays: z.number().int().min(1).max(3650).optional(),
  /** Days added to `maxEventRetentionDays` before orphaned overflow payloads expire. */
  overflowOrphanMarginDays: z.number().int().min(1).max(3650).optional(),
  /**
   * Set by `existingS3Blob`: the access key pair is delivered as secret bindings (a secret-store
   * identifier, or the value itself on platforms that deliver values) instead of `AWS_*` variables.
   */
  secretDelivery: z.enum(["identifier", "value"]).optional(),
});
export type Config = z.input<typeof configSchema>;
const existingStackConfigSchema = configSchema.extend({
  region: configReference(z.string().min(1)),
  endpoint: configReference(z.url()),
});
type ExistingStackConfig = z.input<typeof existingStackConfigSchema>;
export const manifest: AdapterManifest = {
  id: "blob-s3",
  kind: "blob",
  configSchema,
  runtimes: ["node", "workers"],
  requires: [],
  capabilities: {},
};
export const infra: InfraDescriptor<Config> = {
  module: {
    provider: "aws",
    component: "s3",
    outputs: {
      bucket_name: "string",
      bucket_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    record_claim_retention_days: config.recordClaimRetentionDays ?? 30,
    max_event_retention_days: config.maxEventRetentionDays ?? 30,
    overflow_orphan_margin_days: config.overflowOrphanMarginDays ?? 7,
    name: stackValue("name"),
    protection: stackValue("protection"),
    tags: stackValue("tags"),
  }),
  resources: {
    primary: out("bucket_arn"),
    "subject-index": out("bucket_arn"),
    // The cron jobs' state (`cron/`, the `bundle-cleanup` cursor): the same bucket, a policy of
    // its own, so the cron role holds no write on the primary prefixes.
    cron: out("bucket_arn"),
    // The archive worker's batch manifests (`archive-overflow/`): the same bucket, a policy of its
    // own, so ingest and the consumer cannot write that prefix.
    "archive-overflow": out("bucket_arn"),
  },
  capabilities: {
    read: {
      primary: out("policies", "read", "primary"),
      "subject-index": out("policies", "read", "subject-index"),
      cron: out("policies", "read", "cron"),
      "archive-overflow": out("policies", "read", "archive-overflow"),
    },
    write: {
      primary: out("policies", "write", "primary"),
      "subject-index": out("policies", "write", "subject-index"),
      cron: out("policies", "write", "cron"),
      "archive-overflow": out("policies", "write", "archive-overflow"),
    },
    delete: {
      primary: out("policies", "delete", "primary"),
      "subject-index": out("policies", "delete", "subject-index"),
      cron: out("policies", "delete", "cron"),
      "archive-overflow": out("policies", "delete", "archive-overflow"),
    },
    list: {
      primary: out("policies", "list", "primary"),
      "subject-index": out("policies", "list", "subject-index"),
      cron: out("policies", "list", "cron"),
      "archive-overflow": out("policies", "list", "archive-overflow"),
    },
  },
  bindings: [
    {
      name: "ERRTRAQ_BLOB_BUCKET",
      kind: "env",
      purpose: "primary",
      value: out("bucket_name"),
    },
  ],
};
export function s3Blob(config: Config = {}): AdapterSelection<Config> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-blob-s3/runtime",
  };
}

/**
 * No Terraform module and no AWS provider: the bucket exists already, on any S3-compatible service
 * (Supabase Storage, Cloudflare R2, GCS interoperability, MinIO, or an AWS bucket owned elsewhere).
 * The selection carries `existing: {}` as `kv-redis` and the Postgres secret mode do, and the
 * bucket's own access control is the only one: one key pair for every role.
 */
export const existingInfra: InfraDescriptor<ExistingStackConfig> = {
  module: { provider: "local", component: "blob-s3-existing", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external", "subject-index": "external" },
  capabilities: {
    read: { primary: null, "subject-index": null },
    write: { primary: null, "subject-index": null },
    delete: { primary: null, "subject-index": null },
    list: { primary: null, "subject-index": null },
  },
  bindings: [],
};
export interface ExistingS3Options
  extends Omit<
    Config,
    | "region"
    | "endpoint"
    | "recordClaimRetentionDays"
    | "maxEventRetentionDays"
    | "overflowOrphanMarginDays"
    | "secretDelivery"
  > {
  /** The bucket name: a literal or a runtime environment reference (`env("BUCKET")`). */
  bucket: string | EnvRef;
  region: ExistingStackConfig["region"];
  /** The S3 endpoint of the service, for example `https://<ref>.storage.supabase.co/storage/v1/s3`. */
  endpoint: ExistingStackConfig["endpoint"];
  /**
   * The access key pair. Each is a variable reference (the secret-store identifier, read at first
   * use; on the standalone platform the name of an environment variable) or a runtime environment
   * reference (the value itself, on platforms that deliver values). All given references must use
   * the same kind.
   */
  accessKeyId: VariableRef | EnvRef;
  secretAccessKey: VariableRef | EnvRef;
  sessionToken?: VariableRef | EnvRef;
  /**
   * Roles that never receive the key pair: the platform gives them the bucket through its workload
   * identity instead (the Kubernetes archive role, K-D6), and its host supplies an `awsCredentials`
   * binding when it builds the store. Every other role keeps the key pair.
   */
  withholdKeysFrom?: "archive"[];
}
/** An S3-compatible bucket that already exists; nothing is provisioned. */
export function existingS3Blob(
  options: ExistingS3Options,
): AdapterSelection<ExistingStackConfig> {
  const {
    bucket,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    withholdKeysFrom,
    ...rest
  } = options;
  const secrets = [accessKeyId, secretAccessKey, sessionToken].filter(
    (item): item is VariableRef | EnvRef => item !== undefined,
  );
  const byValue = secrets.every(
    (item) => isEnvRef(item) && item.phase === "runtime",
  );
  if (!byValue && !secrets.every((item) => isVariableRef(item)))
    throw new Error(
      "Existing S3 credentials must all be variable references or all be runtime env references",
    );
  if (typeof bucket !== "string" && !isEnvRef(bucket))
    throw new Error("Existing S3 bucket must be a string or an env reference");
  const delivery = byValue ? ("value" as const) : ("identifier" as const);
  const secret = (name: string, value: VariableRef | EnvRef): Binding => ({
    name,
    kind: "secret",
    purpose: "primary",
    value,
    ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
    ...(withholdKeysFrom?.length
      ? { withheldFrom: [...withholdKeysFrom] }
      : {}),
  });
  const config = existingStackConfigSchema.parse({
    ...rest,
    secretDelivery: delivery,
  });
  return {
    manifest: {
      ...manifest,
      configSchema: existingStackConfigSchema,
      adapterAuthorization: "secret-binding",
      capabilities: {
        authorizationScope:
          "One access key pair; the service's own policy, not errtraq, decides what it may do.",
      },
    },
    infra: {
      ...existingInfra,
      bindings: [
        {
          name: "ERRTRAQ_BLOB_BUCKET",
          kind: "env",
          purpose: "primary",
          value: bucket,
        },
        secret(BLOB_ACCESS_KEY_ID_BINDING, accessKeyId),
        secret(BLOB_SECRET_ACCESS_KEY_BINDING, secretAccessKey),
        ...(sessionToken
          ? [secret(BLOB_SESSION_TOKEN_BINDING, sessionToken)]
          : []),
      ],
    },
    config,
    runtimeModule: "@moriyoshi/errtraq-blob-s3/runtime",
    existing: {},
  };
}
