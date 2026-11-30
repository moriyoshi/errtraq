import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FunctionRole,
  type ProjectId,
  resolveStack,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import localNats from "../../../stacks/local-nats.js";
import { constructStack } from "./construction.js";

/**
 * Opt-in: ERRTRAQ_TEST_NATS=<nats://host:port> of a JetStream server (`pnpm test:nats` sets it).
 * Two standalone processes' worth of adapters (own queue connection, own HTTP server) share one
 * NATS server, one SQLite file and one blob directory: events ingested by either are consumed,
 * recorded in grouped mode (per-issue serial, through the `record` queue) and show up as issues.
 */
const url = process.env.ERRTRAQ_TEST_NATS;
const roles: FunctionRole[] = ["ingest", "api", "consumer", "record", "cron"];

describe.skipIf(!url)(
  "standalone platform on queue-nats, grouped recording",
  { timeout: 60000 },
  () => {
    let directory: string;
    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), "errtraq-standalone-nats-"));
    });
    afterAll(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it("ingests to issues through two competing processes", async () => {
      const prefix = `s${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const stack = resolveStack({
        ...Object.fromEntries(Object.entries(localNats)),
        queue: natsQueue({
          servers: [url as string],
          streamPrefix: prefix,
          storage: "memory",
          groupPartitions: 4,
          ackWaitSec: 5,
        }),
      } as StackConfig);
      const environment = {
        ERRTRAQ_PORT: "0",
        ERRTRAQ_DATA_DIR: directory,
      };
      const first = await constructStack(stack, roles, environment);
      const second = await constructStack(stack, roles, environment);
      try {
        const platform = (built: typeof first) =>
          built.platform as {
            prepare(options: { dev: boolean }): Promise<{
              projectId: string;
              publicKey: string;
            }>;
            start(): Promise<{ port: number; close(): Promise<void> }>;
          };
        const project = await platform(first).prepare({ dev: false });
        await platform(second).prepare({ dev: false });
        const servers = [
          await platform(first).start(),
          await platform(second).start(),
        ];
        const post = async (port: number, n: number, message: string) => {
          const eventId = n.toString(16).padStart(32, "0");
          const response = await fetch(
            `http://127.0.0.1:${port}/api/${project.projectId}/envelope/?sentry_key=${project.publicKey}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/x-sentry-envelope" },
              body: `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message })}\n`,
            },
          );
          expect(response.status).toBe(200);
        };
        // Two issues (distinct messages), ten events each, alternating between the processes.
        for (let n = 1; n <= 20; n++)
          await post(
            servers[n % 2]?.port as number,
            n,
            n % 4 < 2 ? "first failure" : "second failure",
          );
        const store = first.instances.get("store") as {
          issues: {
            list(query: { projectId: ProjectId; sort: "lastSeen" }): Promise<{
              items: { count: number }[];
            }>;
          };
        };
        await vi.waitFor(
          async () => {
            const page = await store.issues.list({
              projectId: project.projectId as ProjectId,
              sort: "lastSeen",
            });
            expect(page.items.map((issue) => issue.count).sort()).toEqual([
              10, 10,
            ]);
          },
          { timeout: 30000 },
        );
        for (const server of servers) await server.close();
      } finally {
        await first.close();
        await second.close();
      }
    });
  },
);
