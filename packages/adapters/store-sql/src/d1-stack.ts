import {
  type AdapterManifest,
  type AdapterSelection,
  type InfraDescriptor,
  out,
  stackValue,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import { refuseTls } from "./tls-config.js";

/** Runtime binding name of the `D1Database`, delivered by the platform. */
export const D1_BINDING = "ERRTRAQ_STORE_D1";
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
export type D1Config = z.input<typeof configSchema>;
export const manifest: AdapterManifest = {
  id: "store-d1",
  kind: "store",
  configSchema,
  runtimes: ["workers"],
  requires: [],
  capabilities: {
    deleteStrategy: "explicit",
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
  },
};
/**
 * HCL module contract (`infra/modules/cloudflare/d1`). A Worker either has the D1 binding or not,
 * so every capability is delivered by the one whole-database binding and needs no policy output.
 */
export const infra: InfraDescriptor<D1Config> = {
  module: {
    provider: "cloudflare",
    component: "d1",
    outputs: { database_id: "string", database_name: "string" },
  },
  inputs: (config) => ({
    name: stackValue("name"),
    protection: stackValue("protection"),
    account_id: config.accountId,
    purpose: "store",
    primary_location_hint: config.primaryLocationHint ?? null,
    jurisdiction: config.jurisdiction ?? null,
  }),
  resources: { primary: out("database_id") },
  capabilities: {
    "key-read": { primary: null },
    "project-read": { primary: null },
    "release-read": { primary: null },
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
    "metadata-delete": { primary: null },
    "kv-delete": { primary: null },
  },
  bindings: [
    {
      name: D1_BINDING,
      kind: "platform",
      platformType: "d1",
      purpose: "primary",
      value: out("database_id"),
    },
  ],
};
/** D1 as the active store. Migrations run through the bootstrap role's `store.migrate()`. */
export function d1Store(config: D1Config): AdapterSelection<D1Config> {
  refuseTls(config, "with D1");
  return {
    manifest,
    infra,
    runtimeModule: "@moriyoshi/errtraq-store-sql/d1",
    config,
  };
}
