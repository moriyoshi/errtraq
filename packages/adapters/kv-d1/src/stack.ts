import {
  type AdapterManifest,
  type AdapterSelection,
  type InfraDescriptor,
  out,
  stackValue,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** Runtime binding name of the `D1Database` that holds the KV table, delivered by the platform. */
export const D1_KV_BINDING = "ERRTRAQ_KV_D1";
export const configSchema = z.strictObject({
  /** Cloudflare account that owns the database (32 lowercase hexadecimal characters). */
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  /** Region hint for the primary database; immutable in practice, so always the operator's choice. */
  primaryLocationHint: z
    .enum(["wnam", "enam", "weur", "eeur", "apac", "oc"])
    .optional(),
  /** Restricts where the database runs and stores data; the location hint is ignored when set. */
  jurisdiction: z.enum(["eu", "fedramp", "us"]).optional(),
});
export type D1KvConfig = z.input<typeof configSchema>;
export const manifest: AdapterManifest = {
  id: "kv-d1",
  kind: "kv",
  configSchema,
  runtimes: ["workers"],
  requires: [],
  // D1 is durable and strongly consistent (not Workers KV, which is eventually consistent).
  capabilities: { kvPersistence: "persistent", kvMigratedByBootstrap: true },
};
/**
 * HCL module contract (`infra/modules/cloudflare/d1` with `purpose = "kv"`, a database of its own so
 * counter traffic never contends with the active store). A Worker either has the D1 binding or not,
 * so every capability is delivered by the one whole-database binding and needs no policy output.
 */
export const infra: InfraDescriptor<D1KvConfig> = {
  module: {
    provider: "cloudflare",
    component: "d1",
    outputs: { database_id: "string", database_name: "string" },
  },
  inputs: (config) => ({
    name: stackValue("name"),
    protection: stackValue("protection"),
    account_id: config.accountId,
    purpose: "kv",
    primary_location_hint: config.primaryLocationHint ?? null,
    jurisdiction: config.jurisdiction ?? null,
  }),
  resources: { primary: out("database_id") },
  capabilities: {
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
  },
  bindings: [
    {
      name: D1_KV_BINDING,
      kind: "platform",
      platformType: "d1",
      purpose: "primary",
      value: out("database_id"),
    },
  ],
};
/** D1 as the KV port. The schema is created by `kv.migrate()` from the bootstrap role. */
export function d1Kv(config: D1KvConfig): AdapterSelection<D1KvConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-kv-d1/runtime",
  };
}
