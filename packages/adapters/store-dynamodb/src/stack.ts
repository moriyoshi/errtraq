import {
  type AdapterManifest,
  type AdapterSelection,
  type InfraDescriptor,
  out,
  stackValue,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

export const configSchema = z.strictObject({
  indexShards: z.number().int().min(1).max(4).optional(),
});
export type Config = z.input<typeof configSchema>;
export const manifest: AdapterManifest = {
  id: "store-dynamodb",
  kind: "store",
  configSchema,
  runtimes: ["node"],
  requires: [],
  capabilities: {
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
    deleteStrategy: "explicit",
  },
};
/** HCL module contract; policies are module outputs, not provider IAM in TypeScript. */
export const infra: InfraDescriptor<Config> = {
  module: {
    provider: "aws",
    component: "dynamodb",
    outputs: {
      table_name: "string",
      table_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    name: stackValue("name"),
    protection: stackValue("protection"),
    tags: stackValue("tags"),
    purpose: "store",
    index_shards: config.indexShards ?? 4,
  }),
  resources: { primary: out("table_arn") },
  capabilities: {
    "key-read": { primary: out("policies", "key-read", "primary") },
    "project-read": { primary: out("policies", "project-read", "primary") },
    "release-read": { primary: out("policies", "release-read", "primary") },
    read: { primary: out("policies", "read", "primary") },
    write: { primary: out("policies", "write", "primary") },
    delete: { primary: out("policies", "delete", "primary") },
    "metadata-delete": {
      primary: out("policies", "metadata-delete", "primary"),
    },
    // The cron `bundle-cleanup` job and nothing else: the project and pending-bundle listing, and
    // writes confined to the `BUNDLE|*` and `DEBUG|*` items. With it the cron role holds no generic
    // `write` and no `metadata-delete` (see `cron-store-scoped` in the requirement rows).
    "bundle-cleanup": {
      primary: out("policies", "bundle-cleanup", "primary"),
    },
    // Project deletion (`ActiveStore.purge` and the mark, key revoke and tombstone writes) and
    // nothing else: reads and BatchWriteItem deletes under the key prefixes a project owns, four
    // named index queries, and PutItem under `PROJECT|`, `PROJECTSLUG|`, `KEY|` and `KEYID|`. No
    // generic `write`, `delete` or `metadata-delete` is needed with it. TODO(project-delete slice
    // 3): the requirement rows (`project-delete-scoped`) select it for the host role.
    "project-purge": { primary: out("policies", "project-purge", "primary") },
    // The store's durable KV facet (`KV|*` items): a delete scoped to them alone, so a role that
    // only removes durable KV entries does not hold the metadata deletes.
    "kv-delete": { primary: out("policies", "kv-delete", "primary") },
    // A durable KV put and increment (PutItem, UpdateItem) scoped to the same items: what a role
    // that only writes durable KV entries (the notifier's last-fired time) holds instead of `write`.
    "kv-write": { primary: out("policies", "kv-write", "primary") },
  },
  bindings: [
    {
      name: "ERRTRAQ_STORE_TABLE",
      kind: "env",
      purpose: "primary",
      value: out("table_name"),
    },
  ],
};
export function dynamoStore(config: Config = {}): AdapterSelection<Config> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-store-dynamodb/runtime",
  };
}
