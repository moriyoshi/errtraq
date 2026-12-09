import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorkersStack, TOKEN } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Opt-in: `pnpm test:cloudflare-emulated` checks that Miniflare starts and sets ERRTRAQ_CF_E2E=1.
describe.skipIf(process.env.ERRTRAQ_CF_E2E !== "1")(
  "the Cloudflare platform on Miniflare",
  () => {
    let stackRun;
    let sizes;
    const worker = (name) => stackRun.worker(name);
    const call = (name, path, init) => stackRun.call(name, path, init);
    const jwt = (org) => stackRun.jwt(org);
    beforeAll(async () => {
      stackRun = await startWorkersStack("m6g-e2e-");
      sizes = stackRun.sizes;
    }, 120_000);
    afterAll(async () => {
      await stackRun?.dispose();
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
    it("purges a project marked for deletion when the project-delete job ticks", async () => {
      const db = await stackRun.mf.getD1Database("ERRTRAQ_STORE_D1", "cron");
      const count = async (table) =>
        (await db.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n;
      expect(await count("events")).toBeGreaterThan(0);
      // The mark `requestProjectDeletion` writes (the DELETE route's job): the slug renamed, the
      // deletion record on the stored project. Requested long ago, so the settle delay has passed.
      const row = await db.prepare("SELECT pk, data FROM projects").first();
      const stored = JSON.parse(row.data);
      const renamed = `${stored.slug}-deleted-${stored.id}`;
      await db
        .prepare("UPDATE projects SET lookup = ?, data = ? WHERE pk = ?")
        .bind(
          renamed,
          JSON.stringify({
            ...stored,
            slug: renamed,
            deletion: {
              state: "pending",
              requestedAt: "2020-01-01T00:00:00.000Z",
              originalSlug: stored.slug,
            },
          }),
          row.pk,
        )
        .run();
      const state = async () =>
        JSON.parse((await db.prepare("SELECT data FROM projects").first()).data)
          .deletion.state;
      // The job works in bounded passes and finishes with a clean pass; a few ticks reach the
      // tombstone.
      for (let tick = 0; tick < 6 && (await state()) !== "deleted"; tick++)
        expect(
          (await (await worker("cron")).scheduled({ cron: "*/5 * * * *" }))
            .outcome,
        ).toBe("ok");
      expect(await state()).toBe("deleted");
      for (const table of ["events", "issues", "keys"])
        expect(await count(table), table).toBe(0);
      // The project row stays as the tombstone: its id is never reused.
      expect(await count("projects")).toBe(1);
    }, 60_000);
  },
);
