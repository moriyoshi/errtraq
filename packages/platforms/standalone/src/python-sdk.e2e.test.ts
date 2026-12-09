import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import {
  bootstrapProject,
  ConsumerService,
  IngestService,
  type Logger,
  WebCryptoIdGen,
} from "@moriyoshi/errtraq-core";
import { createApiApp, createIngestApp } from "@moriyoshi/errtraq-http";
import {
  createTestAuth,
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Opt-in: set ERRTRAQ_PYTHON to the python of a virtualenv with `sentry-sdk` installed (see the
 * 2026-12-10 JOURNAL entry for the exact commands). The real SDK sends to the ingest app on a
 * loopback port; the consumer drains the in-memory queue; the API app answers the assertions.
 */
const python = process.env.ERRTRAQ_PYTHON;
const run = promisify(execFile);
const fixture = fileURLToPath(
  new URL("./python-sdk.fixture.py", import.meta.url),
);

describe.skipIf(!python)(
  "sentry-sdk (Python) against the ingest and API apps",
  () => {
    const servers: ReturnType<typeof serve>[] = [];
    const requests: {
      path: string;
      encoding: string | null;
      status: number;
    }[] = [];
    let stderr = "";
    let api: ReturnType<typeof createApiApp>;
    let token: string;
    const abort = new AbortController();
    let consuming: Promise<void>;

    const listen = async (fetch: Parameters<typeof serve>[0]["fetch"]) => {
      const server = serve({ fetch, hostname: "127.0.0.1", port: 0 });
      servers.push(server);
      await new Promise<void>((resolve) => server.once("listening", resolve));
      return (server.address() as AddressInfo).port;
    };
    interface Frame {
      filename: string;
      function: string;
      lineno: number;
      in_app: boolean;
      context_line?: string;
    }
    interface IssueRow {
      id: string;
      title: string;
      culprit: string;
      level: string;
      type: string;
      count: string;
      platform: string;
    }
    const listIssues = () =>
      get("/api/0/projects/org/project/issues/") as Promise<IssueRow[]>;
    // biome-ignore lint/suspicious/noExplicitAny: the API's JSON is asserted structurally below
    const get = async (path: string): Promise<any> => {
      const response = await api.request(`http://errtraq.test${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status, path).toBe(200);
      return response.json();
    };

    beforeAll(async () => {
      const clock = { now: () => new Date().toISOString() as never };
      const store = new MemoryActiveStore();
      const blobs = new MemoryBlobStore();
      const kv = new MemoryKV(clock);
      const queue = new MemoryQueue(clock);
      const logger: Logger = {
        debug() {},
        info() {},
        warn() {},
        error: (message, ...rest) => {
          throw new Error(`logger.error: ${message} ${JSON.stringify(rest)}`);
        },
      };
      const boot = await bootstrapProject({
        store,
        kv,
        ids: new WebCryptoIdGen(),
        orgSlug: "org",
        projectSlug: "project",
      });
      const ingest = createIngestApp(
        new IngestService({
          store,
          blobs,
          queue: queue.producer,
          kv,
          clock,
          logger,
        }),
      );
      const consumer = new ConsumerService({ store, blobs, kv, logger, queue });
      consuming = queue.pull.run(
        (deliveries) => consumer.handle(deliveries),
        abort.signal,
      );
      // Record what the SDK actually sent (encoding) and what the app answered.
      const port = await listen(async (request) => {
        const copy = request.clone();
        const response = await ingest.fetch(request);
        requests.push({
          path: new URL(copy.url).pathname,
          encoding: copy.headers.get("content-encoding"),
          status: response.status,
        });
        return response;
      });
      const ta = await createTestAuth({ now: Date.now() / 1000 });
      token = await ta.mint("org", ["event:read", "event:write"]);
      api = createApiApp({ store, clock, blobs, kv, auth: ta.settings });
      const dsn = `http://${boot.key.publicKey}@127.0.0.1:${port}/${boot.project.id}`;
      const result = await run(python as string, ["-I", fixture], {
        env: { PATH: process.env.PATH ?? "", ERRTRAQ_DSN: dsn },
        timeout: 90_000,
      }).catch((error: { stderr?: string }) => {
        throw new Error(`python failed: ${error.stderr}`);
      });
      stderr = result.stderr;
      // The consumer is asynchronous; wait for the three captures to be recorded.
      for (let i = 0; i < 200; i++) {
        const issues = await get("/api/0/projects/org/project/issues/");
        const total = issues.reduce(
          (sum: number, issue: { count: string }) => sum + Number(issue.count),
          0,
        );
        if (total >= 3) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }, 120_000);
    afterAll(async () => {
      abort.abort();
      await consuming;
      for (const server of servers) server.close();
    });

    it("accepted every gzip envelope the SDK sent, with no transport error", () => {
      expect(requests).toHaveLength(3);
      for (const request of requests) {
        expect(request.path).toBe("/api/1/envelope/");
        expect(request.encoding).toBe("gzip");
        expect(request.status).toBe(200);
      }
      // With debug=True the SDK logs transport failures ("Unexpected status code: 4xx") at ERROR.
      const lines = stderr.split("\n").filter((line) => line.trim() !== "");
      expect(
        lines.filter((line) => !line.startsWith(" [sentry] DEBUG:")),
      ).toEqual([]);
      expect(stderr).not.toMatch(
        /status code|rate.?limit|Failed to|\[sentry\] (ERROR|WARNING)/i,
      );
    });

    it("records the message as its own issue and groups the repeated exception", async () => {
      const issues = await listIssues();
      expect(issues).toHaveLength(2);
      const message = issues.find(
        (issue) => issue.title === "hello from python",
      );
      expect(message).toMatchObject({
        level: "warning",
        culprit: "",
        count: "1",
        platform: "python",
      });
      const error = issues.find(
        (issue) => issue.title === "ValueError: config is broken",
      );
      expect(error).toMatchObject({
        level: "error",
        culprit: "load_config",
        type: "ValueError",
        count: "2",
        platform: "python",
      });
      expect(message?.id).not.toBe(error?.id);
      const events = await get(`/api/0/issues/${error?.id}/events/`);
      expect(events).toHaveLength(2);
    });

    it("records the exception chain with the script's frames", async () => {
      const issue = (await listIssues()).find((i) => i.type === "ValueError");
      const event = await get(`/api/0/issues/${issue?.id}/events/latest/`);
      const entry = event.entries.find(
        (e: { type: string }) => e.type === "exception",
      );
      const values = entry.data.values as {
        type: string;
        value: string;
        stacktrace: { frames: Frame[] };
      }[];
      // The SDK lists the cause before the exception that raised from it.
      expect(values.map((v) => [v.type, v.value])).toEqual([
        ["KeyError", "'missing'"],
        ["ValueError", "config is broken"],
      ]);
      const shape = (frames: Frame[]) =>
        frames.map((f) => [f.filename, f.function, f.lineno, f.in_app]);
      const file = "python-sdk.fixture.py";
      expect(shape(values[0]?.stacktrace.frames ?? [])).toEqual([
        [file, "load_config", 17, true],
        [file, "lookup", 12, true],
      ]);
      expect(shape(values[1]?.stacktrace.frames ?? [])).toEqual([
        [file, "main", 36, true],
        [file, "load_config", 19, true],
      ]);
      expect(values[1]?.stacktrace.frames[1]?.context_line).toContain(
        'raise ValueError("config is broken") from cause',
      );
    });

    it("keeps tags, user, contexts, release and environment on both events", async () => {
      for (const issue of await listIssues()) {
        const event = await get(`/api/0/issues/${issue.id}/events/latest/`);
        expect(event.tags).toEqual(
          expect.arrayContaining([{ key: "suite", value: "python-e2e" }]),
        );
        expect(event.user).toEqual({ id: "u-42", email: "py@example.com" });
        expect(event.contexts.deploy).toEqual({ region: "test-1" });
        expect(event.release).toBe("py-e2e@1");
        expect(event.environment).toBe("e2e");
        expect(event.sdk).toMatchObject({ name: "sentry.python" });
      }
    });
  },
);
