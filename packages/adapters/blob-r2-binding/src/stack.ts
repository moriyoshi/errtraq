import {
  type AdapterManifest,
  type AdapterSelection,
  type InfraDescriptor,
  out,
  stackValue,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** Runtime binding name of the `R2Bucket`, delivered by the platform. */
export const R2_BLOB_BINDING = "ERRTRAQ_BLOB_R2";
/**
 * The same bucket under the `subject-index` purpose. A binding-presence platform delivers a
 * purpose only through a binding that names it, so erasure (the subject index lives in this
 * bucket under `subject-index/` and `erasure/`) needs its own; the runtime serves both purposes
 * through the primary binding, and both reach the whole bucket.
 */
export const R2_SUBJECT_INDEX_BINDING = "ERRTRAQ_BLOB_R2_SUBJECT_INDEX";
/** Purpose prefixes the adapter serves; the binding is the whole bucket and cannot scope them. */
export const R2_BLOB_PREFIXES = [
  "envelopes/",
  "payloads/",
  "artifacts/",
  "archive-overflow/",
  "cron/",
  "subject-index/",
  "erasure/",
] as const;
const days = (min: number) => z.number().int().min(min).max(3650).optional();
export const configSchema = z.strictObject({
  /** Cloudflare account that owns the bucket (32 lowercase hexadecimal characters). */
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  /** Best-effort location hint, honored only when the bucket is first created. */
  location: z.enum(["apac", "eeur", "enam", "weur", "wnam", "oc"]).optional(),
  /** Jurisdiction in which objects are guaranteed to be stored. */
  jurisdiction: z.enum(["default", "eu", "fedramp", "us"]).optional(),
  storageClass: z.enum(["Standard", "InfrequentAccess"]).optional(),
  /** Days before abandoned raw envelopes (`envelopes/`) expire. */
  rawRetentionDays: days(1),
  /** Days before never-assembled sourcemap chunks (`artifacts/chunks/`) expire. */
  artifactChunkRetentionDays: days(1),
  /** Days before grouped-record claim checks (`payloads/records/`) expire; at least 15. */
  recordClaimRetentionDays: days(15),
  /** The longest per-project event retention in the stack (orphaned payloads outlive it). */
  maxEventRetentionDays: days(1),
  /** Days added to `maxEventRetentionDays` before orphaned overflow payloads expire. */
  overflowOrphanMarginDays: days(1),
});
export type Config = z.input<typeof configSchema>;
export const manifest: AdapterManifest = {
  id: "blob-r2-binding",
  kind: "blob",
  configSchema,
  runtimes: ["workers"],
  requires: [],
  // No presign: a binding cannot sign URLs. Users who need presigned URLs select blob-s3 (against
  // the R2 S3 endpoint).
  capabilities: {},
};
/**
 * HCL module contract (`infra/modules/cloudflare/r2`). A Worker either has the R2 binding or not,
 * so every capability is delivered by the one whole-bucket binding and needs no policy output; the
 * adapter itself enforces the purpose prefixes.
 */
export const infra: InfraDescriptor<Config> = {
  module: {
    provider: "cloudflare",
    component: "r2",
    outputs: { bucket_name: "string" },
  },
  inputs: (config) => ({
    name: stackValue("name"),
    protection: stackValue("protection"),
    account_id: config.accountId,
    location: config.location ?? null,
    jurisdiction: config.jurisdiction ?? null,
    storage_class: config.storageClass ?? null,
    raw_retention_days: config.rawRetentionDays ?? 14,
    artifact_chunk_retention_days: config.artifactChunkRetentionDays ?? 7,
    record_claim_retention_days: config.recordClaimRetentionDays ?? 30,
    max_event_retention_days: config.maxEventRetentionDays ?? 30,
    overflow_orphan_margin_days: config.overflowOrphanMarginDays ?? 7,
  }),
  resources: {
    primary: out("bucket_name"),
    "subject-index": out("bucket_name"),
  },
  capabilities: {
    read: { primary: null, "subject-index": null },
    write: { primary: null, "subject-index": null },
    delete: { primary: null, "subject-index": null },
    list: { primary: null, "subject-index": null },
  },
  bindings: [
    {
      name: R2_BLOB_BINDING,
      kind: "platform",
      platformType: "r2",
      purpose: "primary",
      value: out("bucket_name"),
    },
    {
      name: R2_SUBJECT_INDEX_BINDING,
      kind: "platform",
      platformType: "r2",
      purpose: "subject-index",
      value: out("bucket_name"),
    },
  ],
};
export function r2Blob(config: Config): AdapterSelection<Config> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-blob-r2-binding/runtime",
  };
}
