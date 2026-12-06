import type {
  AdapterManifest,
  AdapterSelection,
  InfraDescriptor,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

export const configSchema = z.strictObject({});
export type BlobMemoryConfig = z.infer<typeof configSchema>;
export const manifest: AdapterManifest<BlobMemoryConfig> = {
  id: "blob-memory",
  kind: "blob",
  configSchema,
  runtimes: ["node", "browser"],
  requires: ["long-lived-process", "shared-process-state"],
  capabilities: {},
};
export const infra: InfraDescriptor<BlobMemoryConfig> = {
  module: { provider: "local", component: "blob-memory", outputs: {} },
  inputs: () => ({}),
  bindings: [],
  capabilities: {
    read: { primary: null, staging: null, "subject-index": null },
    write: { primary: null, staging: null, "subject-index": null },
    delete: { primary: null, staging: null, "subject-index": null },
    list: { primary: null, staging: null, "subject-index": null },
  },
  resources: { primary: "local", staging: "local", "subject-index": "local" },
};
export function memoryBlob(
  config: BlobMemoryConfig = {},
): AdapterSelection<BlobMemoryConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-blob-memory",
  };
}
