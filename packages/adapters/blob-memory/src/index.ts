import type { CreateContext } from "@moriyoshi/errtraq-core";
import { type BlobMemoryConfig, configSchema } from "./stack.js";
import { MemoryBlobStore } from "./store.js";

export { infra, manifest } from "./stack.js";
export { MemoryBlobStore } from "./store.js";

export function create({
  config,
}: CreateContext<BlobMemoryConfig, Record<string, never>>): MemoryBlobStore {
  configSchema.parse(config);
  return new MemoryBlobStore();
}
