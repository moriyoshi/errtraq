import type {
  AdapterManifest,
  AdapterSelection,
  InfraDescriptor,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

export const configSchema = z.strictObject({});
export type StoreMemoryConfig = z.infer<typeof configSchema>;
export const manifest: AdapterManifest<StoreMemoryConfig> = {
  id: "store-memory",
  kind: "store",
  configSchema,
  runtimes: ["node", "browser"],
  requires: ["long-lived-process", "shared-process-state"],
  capabilities: {
    deleteStrategy: "explicit",
    textSearch: true,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
  },
};
export const infra: InfraDescriptor<StoreMemoryConfig> = {
  module: { provider: "local", component: "store-memory", outputs: {} },
  inputs: () => ({}),
  bindings: [],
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
  resources: { primary: "local" },
};
export function memoryStore(
  config: StoreMemoryConfig = {},
): AdapterSelection<StoreMemoryConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-store-memory",
  };
}
