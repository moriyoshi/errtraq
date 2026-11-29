import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { parseEnvelope } from "@moriyoshi/errtraq-core";
import * as Sentry from "@sentry/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertFixtureIssues,
  assertRegression,
  captureFixtureEvents,
  initSdk,
  replayGzip,
} from "../sdk-assertions.mjs";
import { startWorkersStack, TOKEN } from "./harness.mjs";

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
    // The environment the shared SDK assertions run against.
    const env = {
      base: "/api/0/projects/acme/sdk",
      api: (path, init) => apiJson(path, init),
      rawApi: (path, init) => api(path, init),
      unauthenticated: async (path) => (await run.call("api", path)).status,
      waitFor: (fn, label) => waitFor(fn, label),
    };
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
    let firstIssue;
    it("@sentry/node: groups, counts, sessions and large payloads through the ingest Worker", async () => {
      initSdk(Sentry, project.sdkDsn);
      await captureFixtureEvents(Sentry);
      expect(sessionSeen).toBe(true);
      const { issues, first } = await assertFixtureIssues(env);
      counts = issues.map((x) => [x.id, x.count]).sort();
      firstIssue = first;
    }, 120_000);
    it("a gzip replay of an SDK envelope is idempotent on the event id", async () => {
      await replayGzip(replay, (url, init) => run.call("ingest", url, init));
      await sleep(2500);
      const issues = await issuesOf();
      expect(issues.map((x) => [x.id, x.count]).sort()).toEqual(counts);
    }, 60_000);
    it("a resolved issue regresses when the SDK reports it again", async () => {
      await assertRegression(env, Sentry, firstIssue);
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
