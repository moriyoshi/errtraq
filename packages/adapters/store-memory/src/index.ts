import type { Clock, CreateContext } from "@moriyoshi/errtraq-core";
import { configSchema, type StoreMemoryConfig } from "./stack.js";
import { MemoryActiveStore } from "./store.js";

export { MemoryKV } from "./memory-kv.js";
export { infra, manifest } from "./stack.js";
export { MemoryActiveStore, type MemoryActiveStoreOptions } from "./store.js";

/** The store the stack wires: free-text search on, TTLs on the supplied clock (default: real time). */
export function create({
  config,
  bindings,
}: CreateContext<StoreMemoryConfig, { clock?: Clock }>): MemoryActiveStore {
  configSchema.parse(config);
  return new MemoryActiveStore(bindings.clock, "explicit", {
    textSearch: true,
  });
}
