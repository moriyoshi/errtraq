import {
  deriveAccess,
  env,
  resolveStack,
  type StackConfig,
  stackWarnings,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { describe, expect, it } from "vitest";
import bootstrap from "./cloudflare-bootstrap.js";

const copy = (stack: object) =>
  Object.fromEntries(Object.entries(stack)) as StackConfig;

describe("the durable KV group on Cloudflare", () => {
  // kv-d1 (strongly consistent, persistent) keeps the volatile group; a REST Redis takes the
  // durable group in this variant, so the bootstrap role must still reach the D1 for its schema.
  const split = {
    ...copy(bootstrap),
    durableKv: redisKv({
      transport: "rest",
      endpoint: "https://example.upstash.io",
      secret: env("REDIS_TOKEN"),
    }),
  } as StackConfig;
  it("validates, and warns that a plain Redis does not declare persistence", () => {
    expect(validateStack(split)).toEqual([]);
    const found = stackWarnings(resolveStack(split));
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe("durableKv");
    expect(found[0]?.message).toMatch(/does not declare whether it persists/);
  });
  it("keeps the bootstrap role on the D1 KV that only it migrates", () => {
    const grants = deriveAccess(resolveStack(split)).grants;
    const bootstrapFunctions = new Set(
      grants.filter((g) => g.selection === "kv").map((g) => g.functionId),
    );
    expect(bootstrapFunctions.has("bootstrap")).toBe(true);
    expect(
      grants.some(
        (g) => g.selection === "durableKv" && g.functionId === "bootstrap",
      ),
    ).toBe(true);
  });
});
