import {
  deriveDeployment,
  env,
  resolveStack,
  type StackConfig,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import aws from "../../../../stacks/aws-dynamodb.js";
import cloudflare from "../../../../stacks/cloudflare.js";
import { generate } from "../../../infra-gen/src/index.js";
import { REDIS_SECRET_BINDING, redisKv } from "./stack.js";

const endpoint = "https://kv.example.test";
const issues = (stack: StackConfig) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const withKv = (base: unknown, kv: StackConfig["kv"], variables = {}) =>
  ({
    ...Object.fromEntries(Object.entries(base as object)),
    kv,
    variables: {
      ...((base as StackConfig).variables ?? {}),
      ...variables,
    },
  }) as StackConfig;

describe("kv-redis in a stack", () => {
  it("validates on Lambda with a secret-store identifier", () => {
    const stack = withKv(
      aws,
      redisKv({ transport: "rest", endpoint, secret: variable("redis_token") }),
      {
        redis_token: {
          type: "string",
          sensitive: false,
          default: "redis/token",
        },
      },
    );
    expect(issues(stack)).toEqual([]);
    const view = deriveDeployment(stack);
    // Every role that uses the KV is delivered the one secret binding, read-only through the source.
    expect(
      view.functions.some((fn) =>
        fn.secretBindings.some(
          (item) => item.binding.name === REDIS_SECRET_BINDING,
        ),
      ),
    ).toBe(true);
    expect(view.functions.some((fn) => fn.secretReads.length > 0)).toBe(true);
  });
  it("validates on Lambda over TCP", () => {
    const stack = withKv(
      aws,
      redisKv({ transport: "tcp", secret: variable("redis_url") }),
      {
        redis_url: {
          type: "string",
          sensitive: false,
          default: "projects/p1/secrets/redis-url",
        },
      },
    );
    expect(issues(stack)).toEqual([]);
  });
  it("validates on Workers with a value-delivered token, and rejects TCP there", () => {
    const rest = withKv(
      cloudflare,
      redisKv({ transport: "rest", endpoint, secret: env("REDIS_TOKEN") }),
    );
    expect(issues(rest)).toEqual([]);
    const tcp = withKv(
      cloudflare,
      redisKv({ transport: "tcp", secret: env("REDIS_URL") }),
    );
    expect(issues(tcp).join("\n")).toMatch(/runtime/i);
  });
  it("generates no Terraform module for the external server", () => {
    const stack = withKv(
      aws,
      redisKv({ transport: "rest", endpoint, secret: variable("redis_token") }),
      {
        redis_token: {
          type: "string",
          sensitive: false,
          default: "redis/token",
        },
      },
    );
    const resolved = resolveStack(stack);
    const view = deriveDeployment(resolved);
    const result = generate(resolved, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: Object.fromEntries(
        view.functions.map((fn) => [fn.id, `build/${fn.id}.mjs`]),
      ),
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("kv-redis");
    expect(text).not.toContain("modules/local");
    expect(text).toContain("redis/token");
  });
});
