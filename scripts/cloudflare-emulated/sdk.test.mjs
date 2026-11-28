import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseEnvelope } from "@moriyoshi/errtraq-core";
import * as Sentry from "@sentry/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorkersStack, TOKEN } from "./harness.mjs";

function firstError(index) {
  return new TypeError(`first failure ${index}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const python = process.env.ERRTRAQ_PYTHON ?? "python3";
const pythonHasSdk =
  spawnSync(python, ["-c", "import sentry_sdk"], { stdio: "ignore" }).status ===
  0;

// Real Sentry SDK clients against the Workers stack on Miniflare (the M1 `scripts/e2e.mjs`
// assertions, minus the standalone-only parts: restart, key rotation, signals). A small loopback
// bridge forwards the SDK's HTTP to the ingest Worker, as the Cloudflare edge would.
describe.skipIf(process.env.ERRTRAQ_CF_E2E !== "1")(
  "real Sentry SDKs against the Cloudflare platform on Miniflare",
  () => {
    let run;
    let bridge;
    let port;
    let replay;
    let sessionSeen = false;
    let project;
    const bootstrap = async (projectSlug) => {
      const response = await run.call("bootstrap", "/_errtraq/bootstrap", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: 1,
          orgSlug: "acme",
          projectSlug,
          ingestUrl: "https://ingest.example.com",
        }),
      });
      const body = await response.json();
      expect(body.ok, JSON.stringify(body)).toBe(true);
      const dsn = new URL(body.dsn);
      return {
        slug: projectSlug,
        id: body.project.id,
        key: dsn.username,
        sdkDsn: `http://${dsn.username}@127.0.0.1:${port}${dsn.pathname}`,
        ingestPath: `/api/${dsn.pathname.slice(1)}/envelope/?sentry_key=${dsn.username}`,
      };
    };
    const api = async (path, init = {}) => {
      const response = await run.call("api", path, {
        ...init,
        headers: {
          authorization: `Bearer ${await run.jwt("acme")}`,
          ...init.headers,
        },
      });
      expect(response.status, `API ${path}`).toBe(200);
      return response;
    };
    const apiJson = async (path, init) => (await api(path, init)).json();
    const waitFor = async (fn, label) => {
      for (let attempt = 0; attempt < 150; attempt++) {
        const value = await fn();
        if (value) return value;
        await sleep(200);
      }
      throw new Error(`timed out: ${label}`);
    };
    const issuesOf = () => apiJson("/api/0/projects/acme/sdk/issues/");
    beforeAll(async () => {
      run = await startWorkersStack("m6i-sdk-");
      const auth = { authorization: `Bearer ${TOKEN}` };
      expect(
        (
          await run.call("bootstrap", "/_errtraq/migrate", {
            method: "POST",
            headers: auth,
          })
        ).status,
      ).toBe(200);
      bridge = createServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const bytes = Buffer.concat(chunks);
          const encoding = req.headers["content-encoding"];
          const envelope = parseEnvelope(
            encoding === "gzip" ? gunzipSync(bytes) : bytes,
          );
          if (envelope.items.some((item) => item.headers.type === "session"))
            sessionSeen = true;
          if (
            !replay &&
            req.url.includes(`/api/${project?.id}/`) &&
            envelope.items.some((item) => item.headers.type === "event")
          )
            replay = { bytes, encoding, url: req.url };
          const headers = {};
          for (const [name, value] of Object.entries(req.headers))
            if (typeof value === "string" && name !== "host")
              headers[name] = value;
          const forwarded = await run.call("ingest", req.url, {
            method: req.method,
            headers,
            body: bytes,
          });
          res.writeHead(forwarded.status, {
            "content-type":
              forwarded.headers.get("content-type") ?? "application/json",
          });
          res.end(Buffer.from(await forwarded.arrayBuffer()));
        } catch (error) {
          console.error("bridge error", error);
          res.statusCode = 500;
          res.end();
        }
      });
      await new Promise((resolve, reject) => {
        bridge.once("error", reject);
        bridge.listen(0, "127.0.0.1", resolve);
      });
      port = bridge.address().port;
      // One project per deployment: both SDKs report into it, told apart by their messages.
      project = await bootstrap("sdk");
    }, 180_000);
    afterAll(async () => {
      await Sentry.close(2000);
      if (bridge) await new Promise((resolve) => bridge.close(resolve));
      await run?.dispose();
    });
    let counts;
    it("@sentry/node: groups, counts, sessions and large payloads through the ingest Worker", async () => {
      Sentry.init({
        dsn: project.sdkDsn,
        maxValueLength: 500000,
        release: "fixture-release",
      });
      for (let i = 0; i < 3; i++) Sentry.captureException(firstError(i));
      Sentry.captureException(new RangeError("second failure"));
      Sentry.captureMessage("fixture message");
      const huge = "x".repeat(220000);
      Sentry.withScope((scope) => {
        scope.setExtra("large", huge);
        Sentry.captureMessage("large payload");
      });
      Sentry.startSession();
      Sentry.captureSession();
      expect(await Sentry.flush(15000)).toBe(true);
      expect(sessionSeen).toBe(true);
      const issues = await waitFor(async () => {
        const rows = await issuesOf();
        return rows.length === 4 && rows.some((x) => Number(x.count) === 3)
          ? rows
          : null;
      }, "node issues");
      const find = (text) => issues.find((x) => x.title.includes(text));
      const first = find("first failure");
      const second = find("second failure");
      const message = find("fixture message");
      const large = find("large payload");
      expect(first && second && message && large).toBeTruthy();
      expect(first.count).toBe("3");
      expect(second.count).toBe("1");
      expect(message.count).toBe("1");
      const events = await apiJson(`/api/0/issues/${first.id}/events/`);
      expect(events).toHaveLength(3);
      const latest = await apiJson(`/api/0/issues/${first.id}/events/latest/`);
      expect(
        (await apiJson(`/api/0/projects/acme/sdk/events/${latest.eventID}/`))
          .eventID,
      ).toBe(latest.eventID);
      const largeEvent = await apiJson(
        `/api/0/issues/${large.id}/events/latest/`,
      );
      expect(largeEvent.extra.large).toBe(huge);
      // The API refuses an unauthenticated caller.
      expect(
        (await run.call("api", "/api/0/projects/acme/sdk/issues/")).status,
      ).toBe(401);
      // Cursor paging visits every issue exactly once.
      let cursor = "";
      const paged = [];
      do {
        const response = await api(
          `/api/0/projects/acme/sdk/issues/?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
        );
        paged.push(...(await response.json()));
        cursor =
          response.headers
            .get("link")
            ?.match(/rel="next"; results="true"; cursor="([^"]+)"/)?.[1] ?? "";
      } while (cursor);
      expect(new Set(paged.map((x) => x.id)).size).toBe(4);
      counts = issues.map((x) => [x.id, x.count]).sort();
      globalThis.__m6iFirst = first;
    }, 120_000);
    it("a gzip replay of an SDK envelope is idempotent on the event id", async () => {
      expect(replay).toBeTruthy();
      const raw =
        replay.encoding === "gzip" ? gunzipSync(replay.bytes) : replay.bytes;
      const response = await run.call("ingest", replay.url, {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: gzipSync(raw),
      });
      expect(response.status).toBe(200);
      await sleep(2500);
      const issues = await issuesOf();
      expect(issues.map((x) => [x.id, x.count]).sort()).toEqual(counts);
    }, 60_000);
    it("a resolved issue regresses when the SDK reports it again", async () => {
      const first = globalThis.__m6iFirst;
      await api(`/api/0/issues/${first.id}/`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      });
      await sleep(50);
      Sentry.captureException(firstError(4));
      expect(await Sentry.flush(10000)).toBe(true);
      await waitFor(async () => {
        const issue = await apiJson(`/api/0/issues/${first.id}/`);
        return issue.count === "4" && issue.status === "unresolved";
      }, "regression");
    }, 60_000);
    it.skipIf(!pythonHasSdk)(
      "python sentry-sdk: groups and counts through the ingest Worker",
      async () => {
        // Asynchronous: the loopback bridge runs in this process and must keep serving.
        const result = await new Promise((resolve) =>
          execFile(
            python,
            ["-I", "scripts/cloudflare-emulated/sdk-python.py", project.sdkDsn],
            { encoding: "utf8" },
            (error, stdout, stderr) =>
              resolve({ status: error ? 1 : 0, stdout, stderr }),
          ),
        );
        expect(result.status, result.stderr).toBe(0);
        console.log(result.stdout.trim());
        const issues = await waitFor(async () => {
          const rows = await issuesOf();
          return rows.length === 7 ? rows : null;
        }, "python issues");
        const find = (text) => issues.find((x) => x.title.includes(text));
        expect(find("py first failure").count).toBe("3");
        expect(find("py second failure").count).toBe("1");
        expect(find("py fixture message").count).toBe("1");
      },
      120_000,
    );
  },
);
