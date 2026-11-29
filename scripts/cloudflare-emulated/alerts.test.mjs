import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorkersStack, TOKEN } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHANNEL_URL = "https://hooks.example.test/errtraq";
const PUBLIC_API_URL = "https://errtraq.example.test";
const SECRET = "worker-signing-secret";
const SCOPES = ["event:read", "event:write", "alerts:read", "alerts:write"];
const CONDITION =
  "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition";
const ACTION =
  "sentry.rules.actions.notify_event_service.NotifyEventServiceAction";

// M7d: one alert from an ingested event to a local receiver, on the built Workers. The `consumer`
// Worker evaluates the rule and publishes to `notifications`; the `notifier` Worker reads the
// channel secrets from its secret_text bindings and calls out. The channel URL is https (the
// sender's policy accepts nothing else) and Miniflare's `outboundService` answers it from this
// process: the harness is the only test-only path, so the built Worker has no loopback switch.
describe.skipIf(process.env.ERRTRAQ_CF_E2E !== "1")(
  "alerts on the Cloudflare platform on Miniflare",
  () => {
    const received = [];
    let run;
    beforeAll(async () => {
      run = await startWorkersStack("m7d-alerts-", {
        publicApiUrl: PUBLIC_API_URL,
        alerts: {
          channels: {
            hook: {
              type: "webhook",
              urlRef: "ERRTRAQ_SECRET_ALERTS_HOOK",
              signingSecretRef: "ERRTRAQ_SECRET_ALERTS_HOOK_SIGNING",
            },
          },
        },
        secrets: {
          ERRTRAQ_SECRET_ALERTS_HOOK: CHANNEL_URL,
          ERRTRAQ_SECRET_ALERTS_HOOK_SIGNING: SECRET,
        },
        outbound: async (request) => {
          received.push({
            url: request.url,
            headers: Object.fromEntries(request.headers),
            body: await request.text(),
          });
          return new Response(null, { status: 200 });
        },
      });
    }, 120_000);
    afterAll(async () => {
      await run?.dispose();
    });
    it("builds the notifier as a Worker of its own", () => {
      expect(Object.keys(run.sizes).sort()).toEqual([
        "api",
        "bootstrap",
        "consumer",
        "cron",
        "ingest",
        "notifier",
      ]);
    });
    it("delivers a new-issue alert from an ingested event to the receiver", async () => {
      const auth = { authorization: `Bearer ${TOKEN}` };
      expect(
        (
          await run.call("bootstrap", "/_errtraq/migrate", {
            method: "POST",
            headers: auth,
          })
        ).status,
      ).toBe(200);
      const boot = await (
        await run.call("bootstrap", "/_errtraq/bootstrap", {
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
      expect(boot.ok).toBe(true);
      const dsn = new URL(boot.dsn);
      const project = boot.project.id;
      // The rule goes in through the rules API of the API Worker: it must know the channel names.
      const headers = {
        authorization: `Bearer ${await run.jwt("acme", SCOPES)}`,
        "content-type": "application/json",
      };
      const rules = "/api/0/projects/acme/web/rules/";
      const listed = await run.call("api", rules, { headers });
      expect(listed.status).toBe(200);
      const created = await run.call("api", rules, {
        method: "POST",
        headers: { ...headers, "if-match": listed.headers.get("etag") },
        body: JSON.stringify({
          name: "New issues",
          frequency: 1,
          conditions: [{ id: CONDITION }],
          actions: [{ id: ACTION, service: "hook" }],
        }),
      });
      expect(created.status).toBe(201);
      const eventId = "fedcba9876543210fedcba9876543210";
      const response = await run.call("ingest", `/api/${project}/envelope/`, {
        method: "POST",
        headers: {
          "content-type": "application/x-sentry-envelope",
          "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.username}, sentry_client=e2e/1`,
        },
        body: [
          JSON.stringify({ event_id: eventId }),
          JSON.stringify({ type: "event" }),
          JSON.stringify({
            event_id: eventId,
            platform: "javascript",
            level: "error",
            timestamp: Date.now() / 1000,
            exception: { values: [{ type: "RangeError", value: "alerted" }] },
          }),
        ].join("\n"),
      });
      expect(response.status).toBe(200);
      for (let attempt = 0; attempt < 150 && !received.length; attempt++)
        await sleep(200);
      expect(received).toHaveLength(1);
      expect(received[0].url).toBe(CHANNEL_URL);
      expect(JSON.parse(received[0].body)).toMatchObject({
        action: "triggered",
        data: {
          event: {
            event_id: eventId,
            issue_url: expect.stringMatching(
              new RegExp(`^${PUBLIC_API_URL}/api/0/issues/`),
            ),
          },
        },
      });
      expect(received[0].headers["sentry-hook-signature"]).toMatch(
        /^[0-9a-f]{64}$/,
      );
      expect(received[0].headers["x-errtraq-delivery"]).toMatch(/^alert\/.+/);
    }, 90_000);
  },
);
