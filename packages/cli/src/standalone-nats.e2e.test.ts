import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Opt-in: ERRTRAQ_TEST_NATS=<nats://host:port> of a JetStream server (`pnpm test:nats` sets it and
 * builds the CLI first). Two real `errtraq dev` processes (the built CLI, stack
 * `stacks/local-nats.ts`) share one NATS server, one SQLite file and one blob directory: events
 * ingested by either are consumed, recorded in grouped mode (per-issue serial, through the
 * `record` queue, whose partition consumers both processes pull) and show up as issues.
 */
const url = process.env.ERRTRAQ_TEST_NATS;
const root = resolve(import.meta.dirname, "../../..");
const bin = join(root, "packages/cli/dist/bin.js");

interface Server {
  child: ChildProcess;
  origin: string;
  dsn: string;
  token: string;
  output(): string;
}
const running = new Set<ChildProcess>();
const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

async function start(
  directory: string,
  prefix: string,
  name: string,
): Promise<Server> {
  const child = spawn(
    process.execPath,
    [bin, "dev", "--stack", join(root, "stacks/local-nats.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        ERRTRAQ_DATA_DIR: directory,
        ERRTRAQ_PORT: "0",
        ERRTRAQ_HOST: "127.0.0.1",
        ERRTRAQ_DEV_JWT: "1",
        ERRTRAQ_NATS_URL: url,
        ERRTRAQ_NATS_PREFIX: prefix,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  running.add(child);
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
  const ready = await vi
    .waitFor(
      () => {
        if (exited(child))
          throw new Error(`${name} exited during start-up:\n${output}`);
        const dsn = output.match(/^DSN: (.+)$/m)?.[1];
        const token = output.match(/^JWT: (.+)$/m)?.[1];
        const origin = output.match(/^Listening: (.+)$/m)?.[1];
        if (!dsn || !token || !origin)
          throw new Error(`${name} not ready:\n${output}`);
        return { dsn, token, origin };
      },
      { timeout: 30000, interval: 100 },
    )
    .catch((error) => {
      child.kill("SIGKILL");
      throw error;
    });
  return { child, ...ready, output: () => output };
}

/** SIGTERM (a graceful drain), then SIGKILL when it does not leave. */
async function stop(child: ChildProcess): Promise<number | null> {
  if (exited(child)) return child.exitCode;
  const done = new Promise<number | null>((done) =>
    child.once("exit", (code) => done(code)),
  );
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    return await done;
  } finally {
    clearTimeout(timer);
    running.delete(child);
  }
}

describe.skipIf(!url)(
  "standalone platform on queue-nats, grouped recording, two OS processes",
  { timeout: 120000 },
  () => {
    let directory: string;
    beforeAll(async () => {
      if (!existsSync(bin))
        throw new Error(`${bin} is missing: run \`pnpm build\` first`);
      directory = await mkdtemp(join(tmpdir(), "errtraq-standalone-nats-"));
    });
    afterAll(async () => {
      await Promise.all([...running].map((child) => stop(child)));
      await rm(directory, { recursive: true, force: true });
    });

    it("ingests to issues through two competing processes", async () => {
      const prefix = `s${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      // The first process migrates and bootstraps the project; the second then finds it.
      const first = await start(directory, prefix, "first");
      const second = await start(directory, prefix, "second");
      expect(second.child.pid).not.toBe(first.child.pid);
      expect(second.origin).not.toBe(first.origin);
      const dsn = new URL(first.dsn);
      expect(new URL(second.dsn).username).toBe(dsn.username);
      expect(new URL(second.dsn).pathname).toBe(dsn.pathname);
      const projectId = dsn.pathname.replace(/^\//, "");
      const post = async (origin: string, n: number, message: string) => {
        const eventId = n.toString(16).padStart(32, "0");
        const response = await fetch(
          `${origin}/api/${projectId}/envelope/?sentry_key=${dsn.username}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-sentry-envelope" },
            body: `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message })}\n`,
          },
        );
        expect(response.status).toBe(200);
      };
      // Two issues (distinct messages), ten events each, alternating between the processes.
      const origins = [first.origin, second.origin];
      for (let n = 1; n <= 20; n++)
        await post(
          origins[n % 2] as string,
          n,
          n % 4 < 2 ? "first failure" : "second failure",
        );
      const counts = async (server: Server) => {
        const response = await fetch(
          `${server.origin}/api/0/projects/default/default/issues/`,
          { headers: { authorization: `Bearer ${server.token}` } },
        );
        expect(response.status).toBe(200);
        return ((await response.json()) as { count: string | number }[])
          .map((issue) => Number(issue.count))
          .sort();
      };
      await vi
        .waitFor(async () => expect(await counts(first)).toEqual([10, 10]), {
          timeout: 60000,
          interval: 250,
        })
        .catch((error: Error) => {
          // What the processes logged is the only clue to where an event went.
          error.message += `\n--- first:\n${first.output()}\n--- second:\n${second.output()}`;
          throw error;
        });
      // The second process sees the same store, and neither process failed.
      expect(await counts(second)).toEqual([10, 10]);
      expect(exited(first.child) || exited(second.child)).toBe(false);
      // A graceful shutdown drains and exits cleanly.
      expect(await stop(first.child)).toBe(0);
      expect(await stop(second.child)).toBe(0);
    });
  },
);
