import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { r2CatalogArchive } from "@moriyoshi/errtraq-archive-iceberg/stack";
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

// M6k5: the native archive on the Cloudflare platform, in Miniflare. Opt-in on top of the platform
// run: it needs the local Lakekeeper stand-in (`docker/archive`, see `run.mjs`), which plays R2 Data
// Catalog; the table's files go to a Miniflare R2 bucket through the Worker's R2 binding, so this
// proves the wiring (planner, queue, the archive Worker, the API reading it back, housekeeping),
// not R2's own catalog behavior, which only the owner-run probe (M6k0) can show.
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const ZONE_ID = "fedcba9876543210fedcba9876543210";
const TOKEN = "e2e-bootstrap-token-0123456789abcdef0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queueName = (physical) => `arch-e2e-${physical}`;
const lakekeeper = process.env.ERRTRAQ_LAKEKEEPER_URL;
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
// The bucket the catalog's table locations name (the Lakekeeper warehouse's S3 bucket).
const locationBucket = process.env.ERRTRAQ_ARCHIVE_BUCKET ?? "errtraq-archive";
describe.skipIf(process.env.ERRTRAQ_CF_ARCHIVE_E2E !== "1")(
  "the native archive on the Cloudflare platform on Miniflare",
  () => {
    let directory;
    let mf;
    let keys;
    let stack;
    const sizes = {};
    const worker = (name) => mf.getWorker(name);
    const call = async (name, path, init = {}) =>
      (await worker(name)).fetch(`http://${name}.test${path}`, init);
    const jwt = async () =>
      mintErrtraqJwt({
        privateJwk: keys.privateJwk,
        issuer: "errtraq:cloudflare-archive-e2e",
        org: "acme",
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
        name: "cloudflare-archive-e2e",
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
              issuer: "errtraq:cloudflare-archive-e2e",
              jwks: keys.publicJwks,
            },
          ],
        }),
        store: d1Store({ accountId: ACCOUNT_ID }),
        queue: cloudflareQueue({
          accountId: ACCOUNT_ID,
          mode: "per-topic",
          maxBatchWaitSec: 0,
        }),
        blob: r2Blob({ accountId: ACCOUNT_ID }),
        // One table per run in the shared Lakekeeper warehouse.
        archive: r2CatalogArchive({
          accountId: ACCOUNT_ID,
          namespace: `e2e_${Date.now()}`,
        }),
        kv: d1Kv({ accountId: ACCOUNT_ID }),
        outputs: { ingest_url: output("platform", "ingest_url") },
      });
      mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
      directory = mkdtempSync(resolve(".agents-workspace/tmp/m6k5-e2e-"));
      const repo = resolve(".");
      const manifest = await buildStack(
        stack,
        repo,
        resolve(directory, "build"),
        resolve("stacks/cloudflare-bootstrap.ts"),
      );
      const view = deriveDeployment(stack);
      const archiveEnv = {
        ERRTRAQ_ARCHIVE_BUCKET: locationBucket,
        ERRTRAQ_ARCHIVE_CATALOG_URI: lakekeeper,
        ERRTRAQ_ARCHIVE_WAREHOUSE: warehouse,
      };
      const bindingsOf = (fn) => {
        const plain = { ERRTRAQ_LOG_LEVEL: "warn" };
        for (const { binding } of fn.envBindings)
          plain[binding.name] =
            archiveEnv[binding.name] ??
            (typeof binding.value === "string"
              ? binding.value
              : queueName(binding.purpose));
        // A secret_text the operator sets after the apply; this catalog needs no token.
        for (const { binding } of fn.secretBindings)
          plain[binding.name] = "not-checked-by-the-stand-in";
        const d1Databases = {};
        const r2Buckets = {};
        const queueProducers = {};
        for (const { binding } of fn.platformBindings) {
          if (binding.platformType === "d1")
            d1Databases[binding.name] = binding.name.includes("KV")
              ? "arch-e2e-kv"
              : "arch-e2e-store";
          else if (binding.platformType === "r2")
            r2Buckets[binding.name] = binding.name.includes("ARCHIVE")
              ? "arch-e2e-archive"
              : "arch-e2e-blob";
          else queueProducers[binding.name] = queueName(binding.purpose);
        }
        return { bindings: plain, d1Databases, r2Buckets, queueProducers };
      };
      const workers = view.functions.map((fn) => {
        const file = resolve(repo, manifest.artifacts[fn.id].path);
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
                      maxBatchSize: t.settings.batchSize ?? 5,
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
    }, 180_000);
    afterAll(async () => {
      await mf?.dispose();
      rmSync(directory, { recursive: true, force: true });
    });
    it("builds the archive Worker, with the native committer and Parquet writer, within the Workers size limit", () => {
      console.log(
        `Worker bundles (bytes, gzipped): ${Object.entries(sizes)
          .map(([id, size]) => `${id} ${size.bytes}/${size.gzip}`)
          .join(", ")}`,
      );
      expect(Object.keys(sizes).sort()).toEqual([
        "api",
        "archive",
        "bootstrap",
        "consumer",
        "cron",
        "ingest",
      ]);
      for (const size of Object.values(sizes))
        expect(size.gzip).toBeLessThan(10_000_000);
    });
    it("gives the archive Worker its own role, queue consumer and cron schedules", () => {
      const view = deriveDeployment(stack);
      expect(view.functions.map((fn) => fn.id).sort()).toEqual([
        "api",
        "archive",
        "bootstrap",
        "consumer",
        "cron",
        "ingest",
      ]);
      expect(
        view.triggers
          .filter((t) => t.functionId === "archive")
          .map((t) => (t.kind === "cron" ? t.name : t.physical))
          .sort(),
      ).toEqual(["archive-planner", "archive_project", "retention"]);
    });
    let project;
    let dsn;
    it("migrates, bootstraps and ingests an event through the queue consumer", async () => {
      const auth = { authorization: `Bearer ${TOKEN}` };
      expect(
        (
          await call("bootstrap", "/_errtraq/migrate", {
            method: "POST",
            headers: auth,
          })
        ).status,
      ).toBe(200);
      const first = await (
        await call("bootstrap", "/_errtraq/bootstrap", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            version: 1,
            orgSlug: "acme",
            projectSlug: "web",
            ingestUrl: "https://ingest.example.com",
          }),
        })
      ).json();
      expect(first.ok).toBe(true);
      dsn = new URL(first.dsn);
      project = first.project.id;
      const eventId = "0123456789abcdef0123456789abcdef";
      const envelope = [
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
            values: [{ type: "TypeError", value: "x is not a function" }],
          },
        }),
      ].join("\n");
      const sent = await call("ingest", `/api/${project}/envelope/`, {
        method: "POST",
        headers: {
          "content-type": "application/x-sentry-envelope",
          "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.username}, sentry_client=e2e/1`,
        },
        body: envelope,
      });
      expect(sent.status).toBe(200);
    }, 60_000);
    const issues = async () => {
      const response = await call("api", "/api/0/projects/acme/web/issues/", {
        headers: { authorization: `Bearer ${await jwt()}` },
      });
      return { status: response.status, body: await response.json() };
    };
    const eventCount = async () => {
      const db = await mf.getD1Database("ERRTRAQ_STORE_D1", "cron");
      return (await db.prepare("SELECT count(*) AS n FROM events").first()).n;
    };
    let issue;
    it("archives the event: planner, archive.project queue, the archive Worker and its table", async () => {
      let found = { status: 0, body: [] };
      for (let attempt = 0; attempt < 100; attempt++) {
        found = await issues();
        if (found.status === 200 && found.body.length) break;
        await sleep(200);
      }
      expect(found.body).toHaveLength(1);
      issue = found.body[0].id;
      expect(await eventCount()).toBe(1);
      // A zero-day hot tier makes the event old as soon as it is stored.
      const db = await mf.getD1Database("ERRTRAQ_STORE_D1", "cron");
      await db
        .prepare(
          "UPDATE projects SET data = json_set(data, '$.retentionDays', 0)",
        )
        .run();
      const planned = await (await worker("archive")).scheduled({
        cron: "0 * * * *",
      });
      expect(planned.outcome).toBe("ok");
      for (
        let attempt = 0;
        attempt < 150 && (await eventCount()) > 0;
        attempt++
      )
        await sleep(200);
      expect(await eventCount()).toBe(0);
      // The data file, manifest and Puffin-free metadata are in the warehouse bucket.
      const bucket = await mf.getR2Bucket("ERRTRAQ_ARCHIVE_R2", "archive");
      const objects = (await bucket.list({ prefix: "" })).objects.map(
        (item) => item.key,
      );
      expect(objects.some((key) => key.endsWith(".parquet"))).toBe(true);
      expect(objects.some((key) => key.endsWith(".avro"))).toBe(true);
    }, 120_000);
    it("serves the archived event to the API Worker from the archive", async () => {
      const response = await call("api", `/api/0/issues/${issue}/events`, {
        headers: { authorization: `Bearer ${await jwt()}` },
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toHaveLength(1);
      expect(body[0].eventID ?? body[0].id).toBe(
        "0123456789abcdef0123456789abcdef",
      );
    });
    it("runs the housekeeping tick (retention, the orphan sweep, snapshot expiry) without failing", async () => {
      const result = await (await worker("archive")).scheduled({
        cron: "15 * * * *",
      });
      expect(result.outcome).toBe("ok");
      // The archived event survives housekeeping: nothing was an orphan or past the retention.
      const response = await call("api", `/api/0/issues/${issue}/events`, {
        headers: { authorization: `Bearer ${await jwt()}` },
      });
      expect((await response.json()).length).toBe(1);
    }, 60_000);
    it("keeps the function-platform jobs on the cron Worker and the archive jobs off it", async () => {
      expect(
        (await (await worker("cron")).scheduled({ cron: "*/5 * * * *" }))
          .outcome,
      ).toBe("ok");
      expect(
        (await (await worker("cron")).scheduled({ cron: "0 * * * *" })).outcome,
      ).toBe("ok");
    });
  },
);
