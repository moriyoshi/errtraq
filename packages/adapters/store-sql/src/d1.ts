import type { Clock, CreateContext } from "@moriyoshi/errtraq-core";
import type { D1Binding } from "./d1/kysely.js";
import { createD1Store } from "./d1/store.js";
import { configSchema, D1_BINDING, type D1Config } from "./d1-stack.js";

export type { D1Binding } from "./d1/kysely.js";
export { createD1Store } from "./d1/store.js";
export { D1_BINDING, d1Store, infra, manifest } from "./d1-stack.js";

function isD1Binding(value: unknown): value is D1Binding {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return ["prepare", "batch", "exec"].every(
    (name) => typeof candidate[name] === "function",
  );
}
/**
 * Build the store over the delivered `D1Database` binding. Nothing touches the database here:
 * the schema is created by `migrate()`, which only the bootstrap role calls (never a cold start).
 */
export function create({ config, bindings }: CreateContext<D1Config>) {
  configSchema.parse(config);
  const binding = bindings[D1_BINDING];
  if (!isD1Binding(binding))
    throw new Error(`Missing D1 binding ${D1_BINDING}`);
  const clock = bindings.clock;
  return createD1Store(
    binding,
    typeof clock === "object" &&
      clock !== null &&
      "now" in clock &&
      typeof clock.now === "function"
      ? (clock as Clock)
      : undefined,
  );
}
