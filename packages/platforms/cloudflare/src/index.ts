import type { CreateContext } from "@moriyoshi/errtraq-core";

export { infra, manifest } from "./stack.js";
/** The platform has no runtime adapter: the generated entrypoint composes the Worker directly. */
export function create(_context: CreateContext): never {
  throw new Error("platform-cloudflare has no runtime adapter");
}
