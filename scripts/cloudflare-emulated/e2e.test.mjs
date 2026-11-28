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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildStack } from "../../packages/cli/src/build.ts";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const ZONE_ID = "fedcba9876543210fedcba9876543210";
const TOKEN = "e2e-bootstrap-token-0123456789abcdef0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queueName = (physical) => `e2e-${physical}`;
// Opt-in: `pnpm test:cloudflare-emulated` checks that Miniflare starts and sets ERRTRAQ_CF_E2E=1.
describe.skipIf(process.env.ERRTRAQ_CF_E2E !== "1")(
  "the Cloudflare platform on Miniflare",
  () => {
    let directory;
    let mf;
    let keys;
    let stack;
    let sizes;
    const worker = (name) => mf.getWorker(name);
    const call = async (name, path, init = {}) =>
      (await worker(name)).fetch(`http://${name}.test${path}`, init);
    const jwt = (org) =>
      mintErrtraqJwt({
        privateJwk: keys.privateJwk,
        issuer: "errtraq:cloudflare-e2e",
        org,
        scopes: ["event:read", "event:write"],
      });
    beforeAll(async () => {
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
      directory = mkdtempSync(resolve(".agents-workspace/tmp/m6g-e2e-"));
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
    }, 120_000);
    afterAll(async () => {
      await mf?.dispose();
      rmSync(directory, { recursive: true, force: true });
    });
    it("builds one Worker bundle per role within the Workers size limit", () => {
      console.log(
        `Worker bundles (bytes, gzipped): ${Object.entries(sizes)
          .map(([id, s]) => `${id} ${s.bytes}/${s.gzip}`)
          .join(", ")}`,
      );
      expect(Object.keys(sizes).sort()).toEqual([
        "api",
        "bootstrap",
        "consumer",
        "cron",
        "ingest",
      ]);
      for (const size of Object.values(sizes))
        expect(size.gzip).toBeLessThan(10_000_000);
    });
    it("serves health and refuses an unauthenticated bootstrap caller", async () => {
      expect((await call("ingest", "/_errtraq/health")).status).toBe(200);
      for (const path of ["/_errtraq/bootstrap", "/_errtraq/migrate"]) {
        expect((await call("bootstrap", path, { method: "POST" })).status).toBe(
          401,
        );
        expect(
          (
            await call("bootstrap", path, {
              method: "POST",
              headers: { authorization: "Bearer not-the-token" },
            })
          ).status,
        ).toBe(401);
      }
      // Before any migration no table exists: the refused calls changed nothing.
      const early = await call("api", "/api/0/organizations/acme/", {
        headers: { authorization: `Bearer ${await jwt("acme")}` },
      });
      expect([404, 500]).toContain(early.status);
    });
    let dsn;
    let project;
    it("migrates both databases and bootstraps an organization, project and DSN", async () => {
      const auth = { authorization: `Bearer ${TOKEN}` };
      const migrate = await call("bootstrap", "/_errtraq/migrate", {
        method: "POST",
        headers: auth,
      });
      expect(migrate.status).toBe(200);
      const body = {
        version: 1,
        orgSlug: "acme",
        projectSlug: "web",
        ingestUrl: "https://ingest.example.com",
      };
      const first = await (
        await call("bootstrap", "/_errtraq/bootstrap", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();
      expect(first.ok).toBe(true);
      expect(first.org.created).toBe(true);
      dsn = new URL(first.dsn);
      project = first.project.id;
      const second = await (
        await call("bootstrap", "/_errtraq/bootstrap", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();
      expect(second.ok).toBe(true);
      expect(second.org.created).toBe(false);
      expect(second.project.id).toBe(project);
      expect(second.dsn).toBe(first.dsn);
    }, 60_000);
    const eventId = "0123456789abcdef0123456789abcdef";
    const envelope = () =>
      [
        JSON.stringify({
          event_id: eventId,
          sent_at: new Date().toISOString(),
        }),
        JSON.stringify({ type: "event" }),
        JSON.stringify({
          event_id: eventId,
          platform: "javascript",
          level: "error",
          timestamp: Date.now() / 1000,
          exception: {
            values: [
              {
                type: "TypeError",
                value: "x is not a function",
                stacktrace: {
                  frames: [
                    {
                      filename: "app.js",
                      function: "main",
                      lineno: 3,
                      colno: 9,
                    },
                  ],
                },
              },
            ],
          },
        }),
      ].join("\n");
    const send = (key = dsn?.username) =>
      call("ingest", `/api/${project}/envelope/`, {
        method: "POST",
        headers: {
          "content-type": "application/x-sentry-envelope",
          "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${key}, sentry_client=e2e/1`,
        },
        body: envelope(),
      });
    const issues = async () => {
      const response = await call("api", "/api/0/projects/acme/web/issues/", {
        headers: { authorization: `Bearer ${await jwt("acme")}` },
      });
      return { status: response.status, body: await response.json() };
    };
    it("ingests a Sentry envelope, records it through the queue consumer and answers from the API", async () => {
      const refused = await send("0".repeat(32));
      expect(refused.status).toBe(403);
      const response = await send();
      expect(response.status).toBe(200);
      expect((await response.json()).id).toBe(eventId);
      let found = { status: 0, body: [] };
      for (let attempt = 0; attempt < 100; attempt++) {
        found = await issues();
        if (found.status === 200 && found.body.length) break;
        await sleep(200);
      }
      expect(found.status).toBe(200);
      expect(found.body).toHaveLength(1);
      expect(found.body[0].title).toContain("TypeError");
      // A redelivery of the same event id is idempotent.
      expect((await send()).status).toBe(200);
      await sleep(1500);
      const again = await issues();
      expect(again.body).toHaveLength(1);
      expect(Number(again.body[0].count)).toBe(1);
    }, 60_000);
    it("refuses an API call without a token or with another organization's", async () => {
      expect(
        (await call("api", "/api/0/projects/acme/web/issues/")).status,
      ).toBe(401);
      const other = await call("api", "/api/0/projects/acme/web/issues/", {
        headers: { authorization: `Bearer ${await jwt("other")}` },
      });
      expect([401, 403, 404]).toContain(other.status);
    });
    it("runs the cron jobs whose schedule fired and rejects nothing else", async () => {
      for (const cron of ["*/5 * * * *", "*/15 * * * *"]) {
        const result = await (await worker("cron")).scheduled({ cron });
        expect(result.outcome).toBe("ok");
      }
      // The cron role is the only Worker with jobs; the consumer has none and does not fail.
      expect(
        (await (await worker("consumer")).scheduled({ cron: "*/5 * * * *" }))
          .outcome,
      ).toBe("ok");
    });
  },
);
