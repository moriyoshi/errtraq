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
import { configSchema, REDIS_SECRET_BINDING, redisKv } from "./stack.js";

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

describe("kv-redis tcp config: IAM auth", () => {
  const aws = {
    kind: "aws-iam",
    service: "elasticache",
    cacheName: "c",
    user: "u",
    region: "eu-west-1",
  } as const;
  const parse = (value: Record<string, unknown>) =>
    configSchema.safeParse({ transport: "tcp", ...value });
  it("keeps the secret-URL form unchanged", () => {
    expect(parse({}).success).toBe(true);
    expect(parse({ cluster: true, connectionMaxAgeMs: 60000 }).success).toBe(
      true,
    );
  });
  it("accepts a per-request timeout on TCP as on REST, and bounds it", () => {
    expect(configSchema.parse({ transport: "tcp" })).not.toHaveProperty(
      "requestTimeoutMs",
    );
    expect(parse({ requestTimeoutMs: 2500 }).success).toBe(true);
    for (const bad of [0, -1, 1.5, 60001, "5"])
      expect(parse({ requestTimeoutMs: bad }).success).toBe(false);
    expect(
      configSchema.safeParse({
        transport: "rest",
        endpoint: "https://kv.example.test",
        requestTimeoutMs: 2500,
      }).success,
    ).toBe(true);
  });
  it("accepts an open timeout on TCP only, and bounds it", () => {
    expect(parse({ openTimeoutMs: 8000 }).success).toBe(true);
    for (const bad of [0, 1.5, 120001, "5"])
      expect(parse({ openTimeoutMs: bad }).success).toBe(false);
    // REST opens no connection of its own.
    expect(
      configSchema.safeParse({
        transport: "rest",
        endpoint: "https://kv.example.test",
        openTimeoutMs: 8000,
      }).success,
    ).toBe(false);
  });
  it("accepts IAM auth with a host, TLS options and the cluster flag", () => {
    expect(
      parse({
        auth: aws,
        host: "c.example.test",
        port: 6380,
        tls: { servername: "c.example.test", caPath: "/ca.pem" },
        cluster: false,
      }).success,
    ).toBe(true);
    expect(
      parse({ auth: { kind: "gcp-iam", user: "x" }, host: "10.0.0.2" }).success,
    ).toBe(true);
  });
  it("rejects contradictory combinations", () => {
    for (const bad of [
      { auth: aws }, // no host
      { host: "h" }, // a host beside the URL form
      { port: 6379 },
      { tls: true },
      { auth: aws, host: "h", tls: false }, // IAM needs TLS
      { auth: { ...aws, service: "memorydb", serverless: true }, host: "h" },
      { auth: { kind: "aws-iam" }, host: "h" },
      { auth: { kind: "password" }, host: "h" },
      { auth: { ...aws, password: "x" }, host: "h" },
    ])
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("takes the endpoint, cache name and user from the bindings with endpointFrom", () => {
    const { cacheName: _c, user: _u, ...bare } = aws;
    expect(parse({ auth: bare, endpointFrom: "bindings" }).success).toBe(true);
    expect(
      parse({
        auth: { kind: "gcp-iam" },
        endpointFrom: "bindings",
        tls: true,
      }).success,
    ).toBe(true);
    for (const bad of [
      { auth: bare }, // no host and no endpointFrom
      { auth: aws, endpointFrom: "bindings" }, // names also in the config
      { auth: bare, endpointFrom: "bindings", host: "h" },
      { auth: bare, endpointFrom: "bindings", port: 6379 },
      { auth: bare, endpointFrom: "bindings", tls: false },
      { auth: bare, endpointFrom: "env" },
      { endpointFrom: "bindings" }, // the URL form carries its own
    ])
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("takes the CA from a file, PEM text or the bindings, exactly one of them", () => {
    const base = { auth: { kind: "gcp-iam" }, host: "10.0.0.2" };
    const pem = "-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----";
    expect(parse({ ...base, tls: { caPem: pem } }).success).toBe(true);
    expect(
      parse({
        auth: { kind: "gcp-iam" },
        endpointFrom: "bindings",
        tls: { caFrom: "bindings" },
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...base, tls: { caPem: pem, caPath: "/ca.pem" } },
      { ...base, tls: { caFrom: "bindings" } }, // nothing to read it from
      {
        auth: { kind: "gcp-iam" },
        endpointFrom: "bindings",
        tls: { caFrom: "bindings", caPem: pem },
      },
      { ...base, tls: { caFrom: "file" } },
    ])
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("accepts private-CA and client-certificate files on the plain URL form", () => {
    for (const tls of [
      { caPath: "/ca.pem" },
      { caPem: "PEM" },
      { certPath: "/c.pem", keyPath: "/k.pem" },
      { caPath: "/ca.pem", certPath: "/c.pem", keyPath: "/k.pem" },
    ])
      expect(parse({ tls }).success, JSON.stringify(tls)).toBe(true);
    const managed = { auth: { kind: "gcp-iam" }, host: "10.0.0.2" };
    expect(
      parse({ ...managed, tls: { certPath: "/c.pem", keyPath: "/k.pem" } })
        .success,
    ).toBe(true);
  });
  it("refuses a lone certificate or key, mixed CA sources and non-file options on the URL form", () => {
    for (const bad of [
      { tls: { certPath: "/c.pem" } },
      { tls: { keyPath: "/k.pem" } },
      { tls: { caPath: "/ca.pem", caPem: "PEM" } },
      { tls: { caFrom: "bindings" } },
      { tls: { servername: "x" } },
      { tls: true },
      { tls: false },
      {
        auth: { kind: "gcp-iam" },
        host: "h",
        tls: { certPath: "/c.pem" },
      },
    ])
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("refuses tls on the rest transport with a clear message", () => {
    const result = configSchema.safeParse({
      transport: "rest",
      endpoint: "https://kv.example.test",
      tls: { caPath: "/ca.pem" },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toMatch(
      /not supported by the rest transport/,
    );
    expect(() =>
      redisKv({
        transport: "rest",
        endpoint,
        secret: env("REDIS_TOKEN"),
        tls: { caPath: "/x" },
      } as never),
    ).toThrow(/rest transport/);
  });
  it("rejects auth on the rest transport", () => {
    expect(
      configSchema.safeParse({
        transport: "rest",
        endpoint,
        auth: aws,
        host: "h",
      }).success,
    ).toBe(false);
  });
});
