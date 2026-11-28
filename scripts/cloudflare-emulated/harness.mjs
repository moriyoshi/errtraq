import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import {
  defineStack,
  deriveDeployment,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
  output,
} from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";
import { Miniflare } from "miniflare";
import { buildStack } from "../../packages/cli/src/build.ts";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const ZONE_ID = "fedcba9876543210fedcba9876543210";
export const TOKEN = "e2e-bootstrap-token-0123456789abcdef0123456789";
const queueName = (physical) => `e2e-${physical}`;

// Builds the five-role Cloudflare stack (D1, Queues, R2) and runs it on Miniflare. Shared by the
// hand-rolled envelope run (`e2e.test.mjs`) and the real-SDK run (`sdk.test.mjs`).
export async function startWorkersStack(prefix) {
  let keys;
  let stack;
  let sizes;
  let mf;
  let directory;
  keys = await generateErrtraqKeyPair();
  const exposure = {
    ingest: { hostname: "ingest.example.com", zoneId: ZONE_ID },
    api: { hostname: "api.example.com", zoneId: ZONE_ID },
    bootstrap: { hostname: "bootstrap.example.com", zoneId: ZONE_ID },
  };
  stack = defineStack({
    name: "cloudflare-e2e",
    providers: {
      cloudflare: { source: "cloudflare/cloudflare", version: "~> 5.29" },
    },
    platform: cloudflare({
      accountId: ACCOUNT_ID,
      roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
      exposure,
      rateLimit: null,
      issuers: [
        {
          preset: "errtraq",
          issuer: "errtraq:cloudflare-e2e",
          jwks: keys.publicJwks,
        },
      ],
    }),
    store: d1Store({ accountId: ACCOUNT_ID }),
    queue: cloudflareQueue({ accountId: ACCOUNT_ID, maxBatchWaitSec: 0 }),
    blob: r2Blob({ accountId: ACCOUNT_ID }),
    kv: d1Kv({ accountId: ACCOUNT_ID }),
    outputs: { ingest_url: output("platform", "ingest_url") },
  });
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  directory = mkdtempSync(resolve(`.agents-workspace/tmp/${prefix}`));
  const repo = resolve(".");
  const manifest = await buildStack(
    stack,
    repo,
    resolve(directory, "build"),
    resolve("stacks/cloudflare-bootstrap.ts"),
  );
  sizes = {};
  const view = deriveDeployment(stack);
  const bindingsOf = (fn) => {
    const plain = { ERRTRAQ_LOG_LEVEL: "warn" };
    for (const { binding } of fn.envBindings)
      plain[binding.name] =
        typeof binding.value === "string"
          ? binding.value
          : queueName(binding.purpose);
    const d1Databases = {};
    const r2Buckets = {};
    const queueProducers = {};
    for (const { binding } of fn.platformBindings) {
      if (binding.platformType === "d1")
        d1Databases[binding.name] = binding.name.includes("KV")
          ? "e2e-kv"
          : "e2e-store";
      else if (binding.platformType === "r2")
        r2Buckets[binding.name] = "e2e-blob";
      else queueProducers[binding.name] = queueName(binding.purpose);
    }
    return { bindings: plain, d1Databases, r2Buckets, queueProducers };
  };
  const workers = view.functions.map((fn) => {
    const artifact = manifest.artifacts[fn.id];
    const file = resolve(repo, artifact.path);
    const bytes = readFileSync(file);
    sizes[fn.id] = {
      bytes: bytes.byteLength,
      gzip: gzipSync(bytes).byteLength,
    };
    const consumes = view.triggers.filter(
      (t) => t.kind === "queue" && t.functionId === fn.id,
    );
    const config = bindingsOf(fn);
    if (fn.http.includes("api"))
      config.bindings.ERRTRAQ_AUTH_CONFIG = JSON.stringify({
        issuers: stack.platform.config.issuers,
      });
    if (fn.roles.includes("bootstrap"))
      config.bindings.ERRTRAQ_BOOTSTRAP_TOKEN = TOKEN;
    return {
      name: fn.id,
      modules: true,
      scriptPath: file,
      compatibilityDate: "2026-01-01",
      ...config,
      ...(consumes.length
        ? {
            queueConsumers: Object.fromEntries(
              consumes.map((t) => [
                queueName(t.physical),
                {
                  maxBatchSize: 5,
                  maxBatchTimeout: 0.1,
                  maxRetries: 3,
                  retryDelay: 1,
                },
              ]),
            ),
          }
        : {}),
    };
  });
  mf = new Miniflare({ workers, cf: false });
  await mf.ready;
  const call = async (name, path, init = {}) =>
    (await mf.getWorker(name)).fetch(`http://${name}.test${path}`, init);
  const jwt = (org) =>
    mintErrtraqJwt({
      privateJwk: keys.privateJwk,
      issuer: "errtraq:cloudflare-e2e",
      org,
      scopes: ["event:read", "event:write"],
    });
  return {
    mf,
    sizes,
    call,
    jwt,
    worker: (name) => mf.getWorker(name),
    dispose: async () => {
      await mf?.dispose();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
