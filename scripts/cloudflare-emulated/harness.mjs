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
//
// `options.alerts` (M7d) adds the stack's `alerts` section: the queue becomes per-topic, the platform
// adds the `notifier` Worker, and `options.secrets` supplies the channel secrets as the secret_text
// bindings the operator sets (a Worker secret name to its value). `options.outbound` is the harness's
// only way to a local receiver: Miniflare's `outboundService` answers every request the notifier
// Worker makes, so the Worker keeps its https-only sender policy and no product option exists.
export async function startWorkersStack(prefix, options = {}) {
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
      ...(options.publicApiUrl ? { publicApiUrl: options.publicApiUrl } : {}),
      issuers: [
        {
          preset: "errtraq",
          issuer: "errtraq:cloudflare-e2e",
          jwks: keys.publicJwks,
        },
      ],
    }),
    store: d1Store({ accountId: ACCOUNT_ID }),
    queue: cloudflareQueue({
      accountId: ACCOUNT_ID,
      maxBatchWaitSec: 0,
      ...(options.alerts ? { mode: "per-topic" } : {}),
    }),
    blob: r2Blob({ accountId: ACCOUNT_ID }),
    kv: d1Kv({ accountId: ACCOUNT_ID }),
    ...(options.alerts ? { alerts: options.alerts } : {}),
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
  // What the module delivers as plain-text variables, per Worker (the stack's own derivation).
  const delivered = stack.platform.infra.inputs(
    stack.platform.config,
    view,
  ).functions;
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
    if (delivered[fn.id]?.vars?.ERRTRAQ_PUBLIC_API_URL)
      config.bindings.ERRTRAQ_PUBLIC_API_URL =
        delivered[fn.id].vars.ERRTRAQ_PUBLIC_API_URL;
    // The channel secrets: secret_text bindings, set outside Terraform in a deployment.
    for (const read of fn.secretReads)
      config.bindings[read.identifier] = options.secrets?.[read.identifier];
    return {
      name: fn.id,
      modules: true,
      scriptPath: file,
      compatibilityDate: "2026-01-01",
      ...config,
      ...(fn.roles.includes("notifier") && options.outbound
        ? { outboundService: options.outbound }
        : {}),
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
  const jwt = (org, scopes = ["event:read", "event:write"]) =>
    mintErrtraqJwt({
      privateJwk: keys.privateJwk,
      issuer: "errtraq:cloudflare-e2e",
      org,
      scopes,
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
