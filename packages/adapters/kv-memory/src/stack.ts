import type {
  AdapterManifest,
  AdapterSelection,
  InfraDescriptor,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
export const configSchema = z.strictObject({});
export type KvConfig = z.infer<typeof configSchema>;
export const manifest: AdapterManifest<KvConfig> = {
  id: "kv-memory",
  kind: "kv",
  configSchema,
  runtimes: ["node"],
  requires: ["long-lived-process", "shared-process-state"],
  // Process memory: gone on a restart (KV_MANAGED_PLAN section 16).
  capabilities: { kvPersistence: "volatile" },
};
// TODO(M2b): provide local module generation semantics.
export const infra: InfraDescriptor<KvConfig> = {
  module: { provider: "local", component: "kv-memory", outputs: {} },
  inputs: () => ({}),
  bindings: [],
  capabilities: {
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
  },
  resources: { primary: "local" },
};
export function memoryKv(config: KvConfig = {}): AdapterSelection<KvConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-kv-memory",
  };
}
