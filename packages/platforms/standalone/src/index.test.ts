import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  bootstrapProject,
  createParquetSubjectIndex,
  createSubjectRuntime,
  type EventId,
  env,
  type IssueId,
  readDropped,
  type Timestamp,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import {
  DeterministicIdGen,
  FakeClock,
  MemoryActiveStore,
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import { create as createAdapter, cronMatches } from "./index.js";

const create = (
  config: Parameters<typeof createAdapter>[0]["config"],
  dependencies: Parameters<typeof createAdapter>[0]["dependencies"],
  cronJobs: string[] = [],
) =>
  createAdapter({ config, dependencies, bindings: {}, topics: {}, cronJobs });

import { configSchema, manifest, standalone } from "./stack.js";

describe("standalone platform", () => {
  it("validates log levels and accepts a runtime environment reference", () => {
    expect(configSchema.parse({}).logLevel).toBe("info");
    for (const logLevel of ["debug", "info", "warn", "error"] as const)
      expect(configSchema.parse({ logLevel }).logLevel).toBe(logLevel);
    expect(() => configSchema.parse({ logLevel: "trace" })).toThrow();
    expect(standalone({ logLevel: env("LOG_LEVEL") }).config).toMatchObject({
      logLevel: env("LOG_LEVEL"),
    });
  });
  it("keeps an injected logger when a level is configured", async () => {
    const store = new MemoryActiveStore();
    store.projects.list = async () => {
      throw new Error("test cleanup failure");
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const queue = Object.assign(new MemoryQueue(), { idle: async () => true });
    const platform = create(
      { port: 0, logLevel: "error" },
      { store, blob: new MemoryBlobStore(), kv: new MemoryKV(), queue, logger },
    );
    try {
      await platform.start();
      await vi.waitFor(() =>
        expect(logger.error).toHaveBeenCalledWith(
          "Bundle cleanup failed",
          expect.any(Object),
        ),
      );
    } finally {
      await platform.close();
    }
  });
  it("exposes only the configured HTTP apps", async () => {
    for (const http of [["ingest"], ["api"]] as const) {
      const queue = Object.assign(new MemoryQueue(), {
        idle: async () => true,
      });
      const platform = create(
        { port: 0, http: [...http], publicUrl: "https://errors.example" },
        {
          store: new MemoryActiveStore(),
          blob: new MemoryBlobStore(),
          kv: new MemoryKV(),
          queue,
        },
      );
      const server = await platform.start();
      try {
        expect(server.publicUrl).toBe("https://errors.example");
        const base = `http://127.0.0.1:${server.port}`;
        const health = await fetch(`${base}/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ status: "ok" });
        const ingest = await fetch(`${base}/api/1/envelope/`, {
          method: "POST",
        });
        const api = await fetch(`${base}/api/0/issues/123`);
        expect(ingest.status === 404).toBe(http[0] !== "ingest");
        expect(api.status === 404).toBe(http[0] !== "api");
      } finally {
        await platform.close();
      }
    }
  });
  it("defaults to loopback and rejects unsupported jobs before starting", async () => {
    expect(configSchema.parse({}).host).toBe("127.0.0.1");
    expect(
      configSchema.parse({ publicUrl: "https://errors.example" }).publicUrl,
    ).toBe("https://errors.example");
    expect(
      configSchema.safeParse({
        publicUrl: "https://user:password@errors.example",
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ publicUrl: "https://errors.example/path" })
        .success,
    ).toBe(false);
    expect(configSchema.safeParse({ split: ["api"] }).success).toBe(false);
    expect(configSchema.safeParse({ roles: ["api"] }).success).toBe(false);
    expect(standalone().manifest).toMatchObject({
      runtime: "node",
      compute: "long-lived",
    });
    const platform = create(
      { port: 0 },
      {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        kv: new MemoryKV(),
        queue: new MemoryQueue(),
      },
      ["bad"],
    );
    await expect(platform.start()).rejects.toThrow("Unknown cron job");
    const missingIdle = create(
      { port: 0 },
      {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        kv: new MemoryKV(),
        queue: new MemoryQueue(),
      },
    );
    await expect(missingIdle.start()).rejects.toThrow("queue idle observation");
  });
  it("matches the supported cron expressions in UTC", () => {
    const at = new Date("2024-01-01T12:10:00Z");
    expect(cronMatches("*/5 12 * * 1", at)).toBe(true);
    expect(cronMatches("11 12 * * 1", at)).toBe(false);
    expect(cronMatches("10 12 */2 * *", at)).toBe(true);
    expect(cronMatches("10 12 2 * 1", at)).toBe(true);
    expect(cronMatches("10 12 */2 * 2", at)).toBe(false);
    expect(cronMatches("10 12 2 * */2", at)).toBe(false);
    expect(() => cronMatches("invalid", at)).toThrow();
  });
});

it("accepts grouped recording with the in-memory queue and record role", async () => {
  const { default: local } = await import("../../../../stacks/local.js");
  const { resolveStack, deriveDeployment } = await import(
    "@moriyoshi/errtraq-core"
  );
  const { standalone } = await import("./stack.js");
  const stack = resolveStack({
    ...Object.fromEntries(Object.entries(local)),
    recordMode: "grouped",
    platform: standalone({
      roles: ["ingest", "api", "consumer", "record", "cron"],
    }),
  });
  expect(deriveDeployment(stack).functions[0]?.roles).toContain("record");
});

it("enforces an issue limit through the standalone HTTP and queue pipeline", async () => {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const queue = Object.assign(new MemoryQueue(clock), {
    idle: async () => true,
  });
  const project = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const rateRejection = { issueRateLimit: { events: 1, windowSec: 60 } };
  const platform = createAdapter({
    config: { port: 0 },
    dependencies: { store, kv, queue, blob: new MemoryBlobStore(), clock },
    bindings: {},
    topics: {},
    rateRejection,
  });
  const server = await platform.start();
  try {
    for (const n of [1, 2]) {
      const eventId = n.toString(16).padStart(32, "0");
      const body = `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message: "same issue" })}\n`;
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/${project.project.id}/envelope/?sentry_key=${project.key.publicKey}`,
        {
          method: "POST",
          body,
          headers: { "Content-Type": "application/x-sentry-envelope" },
        },
      );
      expect(response.status).toBe(200);
    }
    await vi.waitFor(async () => {
      const page = await store.issues.list({
        projectId: project.project.id,
        sort: "lastSeen",
      });
      expect(page.items).toHaveLength(1);
      const issue = page.items[0];
      if (!issue) throw new Error("Issue not recorded yet");
      expect(issue.count).toBe(1);
      expect(
        await readDropped(
          kv,
          rateRejection,
          project.project.id,
          issue.id,
          clock.now(),
        ),
      ).toEqual({ count: 1, windowSec: 60 });
    });
  } finally {
    await platform.close();
  }
});

it("enforces a project's tighter issue limit in grouped mode, where the consumer only reads projects", async () => {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const queue = Object.assign(new MemoryQueue(clock), {
    idle: async () => true,
  });
  const project = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  await store.projects.put({
    ...project.project,
    rateLimits: { issueEvents: 1 },
  });
  const rateRejection = { issueRateLimit: { events: 5, windowSec: 60 } };
  const platform = createAdapter({
    config: { port: 0 },
    dependencies: { store, kv, queue, blob: new MemoryBlobStore(), clock },
    bindings: {},
    topics: {},
    recordMode: "grouped",
    rateRejection,
  });
  const server = await platform.start();
  try {
    for (const n of [1, 2, 3]) {
      const eventId = n.toString(16).padStart(32, "0");
      const body = `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message: "same issue" })}\n`;
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/${project.project.id}/envelope/?sentry_key=${project.key.publicKey}`,
        {
          method: "POST",
          body,
          headers: { "Content-Type": "application/x-sentry-envelope" },
        },
      );
      expect(response.status).toBe(200);
    }
    await vi.waitFor(async () => {
      const page = await store.issues.list({
        projectId: project.project.id,
        sort: "lastSeen",
      });
      const issue = page.items[0];
      if (!issue) throw new Error("Issue not recorded yet");
      expect(issue.count).toBe(1);
      expect(
        await readDropped(
          kv,
          rateRejection,
          project.project.id,
          issue.id,
          clock.now(),
        ),
      ).toEqual({ count: 2, windowSec: 60 });
    });
  } finally {
    await platform.close();
  }
});

describe("standalone archive tier", () => {
  const seed = async (store: MemoryActiveStore) => {
    const boot = await bootstrapProject({
      store,
      kv: new MemoryKV(),
      ids: new DeterministicIdGen(),
      orgSlug: "default",
      projectSlug: "default",
    });
    const projectId = boot.project.id;
    const day = 24 * 3600 * 1000;
    const receivedAt = (ageDays: number, n: number) =>
      new Date(
        Date.now() - ageDays * day + n * 1000,
      ).toISOString() as Timestamp;
    const ids: string[] = [];
    for (const [n, age] of [
      [1, 400],
      [2, 399],
      [3, 0],
    ] as const) {
      const eventId = `e${n}` as EventId;
      ids.push(eventId);
      const at = receivedAt(age, n);
      await store.recordEvent(
        {
          projectId,
          issueId: "i1" as IssueId,
          eventId,
          receivedAt: at,
          timestamp: at,
          fingerprint: "fp",
          title: "t",
          culprit: "c",
          type: "Error",
          metadata: {},
          level: "error",
        },
        {
          projectId,
          issueId: "i1" as IssueId,
          eventId,
          receivedAt: at,
          timestamp: at,
          level: "error",
          tags: {},
          payload: { message: `event ${n}` },
        },
      );
    }
    return { projectId };
  };
  const dependencies = (
    store: MemoryActiveStore,
    archive: MemoryArchiveStore,
  ) => ({
    store,
    blob: new MemoryBlobStore(),
    kv: new MemoryKV(),
    queue: Object.assign(new MemoryQueue(), { idle: async () => true }),
    archive,
  });
  it("runs the planner timer and the archive.project consumer in process", async () => {
    const store = new MemoryActiveStore();
    const archive = new MemoryArchiveStore();
    const { projectId } = await seed(store);
    const platform = create(
      { port: 0, cronIntervalSec: { "archive-planner": 1, retention: 1 } },
      dependencies(store, archive),
      ["archive-planner", "retention", "erasure-worker"],
    );
    const server = await platform.start();
    try {
      const deadline = Date.now() + 15000;
      const archived = async () =>
        (await archive.getEvent(projectId, "e1" as EventId)) !== null &&
        (await archive.getEvent(projectId, "e2" as EventId)) !== null;
      while (!(await archived()) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await archived()).toBe(true);
      // delete follows the commit; wait for the hot tier to drop the archived rows
      while (
        (await store.events.get(projectId, "e1" as EventId)) &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await store.events.get(projectId, "e1" as EventId)).toBeNull();
      expect(await store.events.get(projectId, "e2" as EventId)).toBeNull();
      expect(await store.events.get(projectId, "e3" as EventId)).not.toBeNull();
      expect(await archive.getEvent(projectId, "e3" as EventId)).toBeNull();
      expect(server.port).toBeGreaterThan(0);
    } finally {
      await platform.close();
    }
  });
  it("does not schedule archive jobs without an archive and accepts cron overrides only for archive jobs", async () => {
    expect(
      configSchema.safeParse({ cronIntervalSec: { "bundle-cleanup": 1 } })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ cronIntervalSec: { retention: 0 } }).success,
    ).toBe(false);
    expect(configSchema.safeParse({ archiveRetentionDays: 90 }).success).toBe(
      true,
    );
    expect(configSchema.safeParse({ archiveRetentionDays: 0 }).success).toBe(
      false,
    );
    const store = new MemoryActiveStore();
    const { projectId } = await seed(store);
    const platform = create(
      { port: 0, cronIntervalSec: { "archive-planner": 1, retention: 1 } },
      { ...dependencies(store, new MemoryArchiveStore()), archive: undefined },
      ["archive-planner", "retention"],
    );
    await platform.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      // retention without an archive deletes expired events directly
      expect(await store.events.get(projectId, "e1" as EventId)).toBeNull();
    } finally {
      await platform.close();
    }
  });
});

describe("standalone erasure by subject", () => {
  it("indexes inline, wires the request service and runs the erasure worker", async () => {
    const store = new MemoryActiveStore();
    const kv = new MemoryKV();
    const blob = new MemoryBlobStore();
    const queue = Object.assign(new MemoryQueue(), { idle: async () => true });
    const boot = await bootstrapProject({
      store,
      kv: store.kv,
      ids: new DeterministicIdGen(),
      orgSlug: "default",
      projectSlug: "default",
    });
    const subjectIndex = {
      suppressionSecretId: "ERASURE_SECRET",
      peppers: [{ id: "p1", secretId: "PEPPER_1" }],
      writePepper: "p1",
      fields: { email: { storage: "reduced" as const } },
    };
    const secretSource = { read: async (id: string) => `value-of-${id}` };
    const platform = createAdapter({
      config: { port: 0, cronIntervalSec: { "erasure-worker": 1 } },
      dependencies: { store, blob, kv, queue },
      bindings: {},
      topics: {},
      cronJobs: ["erasure-worker"],
      subjectIndex,
      secretSource,
    });
    const server = await platform.start();
    const runtime = createSubjectRuntime({
      createIndex: createParquetSubjectIndex,
      config: subjectIndex,
      secrets: secretSource,
      store,
      blobs: blob,
      // The durable group is served by the store's own KV facet.
      kv: store.kv,
      clock: { now: () => toTimestamp(new Date()) },
    });
    try {
      const send = (eventId: string, email: string) =>
        fetch(
          `http://127.0.0.1:${server.port}/api/${boot.project.id}/envelope/?sentry_key=${boot.key.publicKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-sentry-envelope" },
            body: `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message: "boom", user: { email } })}\n`,
          },
        );
      const mine = "1".repeat(32);
      const theirs = "2".repeat(32);
      expect((await send(mine, "me@example.org")).status).toBe(200);
      expect((await send(theirs, "you@example.org")).status).toBe(200);
      const until = async (done: () => Promise<boolean>) => {
        const deadline = Date.now() + 15000;
        while (!(await done()) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await done()).toBe(true);
      };
      const has = async (id: string) =>
        (await store.events.get(boot.project.id, id as EventId)) !== null;
      await until(async () => (await has(mine)) && (await has(theirs)));
      // The reduced storage mode: no plaintext email on the stored event.
      expect(
        (await store.events.get(boot.project.id, mine as EventId))?.user?.email,
      ).toMatch(/^[0-9a-f]{64}$/);
      const keys = await runtime.reducer.readKeys(
        boot.project.id,
        "email",
        "me@example.org",
      );
      expect(
        (
          await runtime.index.lookup(
            boot.project.id,
            keys,
            "9999-12-31T23:59:59.999Z" as Timestamp,
            {},
          )
        ).items.map((ref) => ref.eventId),
      ).toEqual([mine]);
      const request = await runtime.service.request(boot.project.id, {
        kind: "email",
        value: "me@example.org",
      });
      await runtime.service.confirmDrain(boot.project.id, request.id);
      await until(
        async () =>
          (await runtime.service.get(boot.project.id, request.id))?.state ===
          "done",
      );
      expect(await has(mine)).toBe(false);
      expect(await has(theirs)).toBe(true);
    } finally {
      await platform.close();
    }
  }, 30000);
});

describe("standalone alerts (M7b)", () => {
  const alerts = {
    channels: {
      hook: {
        type: "webhook" as const,
        urlRef: "HOOK_URL",
        signingSecretRef: "HOOK_SECRET",
      },
    },
  };
  const dependencies = () => ({
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
    kv: new MemoryKV(),
    queue: Object.assign(new MemoryQueue(), { idle: async () => true }),
  });
  it("declares alert support and accepts the notifier role", () => {
    expect(manifest.supportsAlerts).toBe(true);
    expect(
      configSchema.safeParse({
        roles: ["ingest", "api", "consumer", "cron", "notifier"],
      }).success,
    ).toBe(true);
  });
  it("refuses to start with alerts and no secret source", async () => {
    const platform = createAdapter({
      config: { port: 0 },
      dependencies: dependencies(),
      bindings: {},
      alerts,
    });
    await expect(platform.start()).rejects.toThrow(
      "Alerts need a secret source",
    );
    await platform.close();
  });
  it("delivers a new-issue alert in process through the notifier", async () => {
    const received: { headers: Record<string, unknown>; body: string }[] = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) =>
      receiver.listen(0, "127.0.0.1", resolve),
    );
    const deps = dependencies();
    const secrets: Record<string, string> = {
      HOOK_URL: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`,
      HOOK_SECRET: "s3cret",
    };
    const platform = createAdapter({
      config: { port: 0 },
      dependencies: deps,
      bindings: {},
      alerts,
      secretSource: {
        read: async (id) => {
          const value = secrets[id];
          if (value === undefined) throw new Error("missing");
          return value;
        },
      },
      // The test-only switch that lets the sender reach a loopback receiver (`errtraq dev` only).
      environment: { ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS: "1" },
    });
    const prepared = await platform.prepare({ dev: true });
    const project = await deps.store.projects.get(prepared.projectId as never);
    await deps.store.projects.put({
      ...(project as NonNullable<typeof project>),
      alertRules: [
        {
          id: "new",
          name: "New issues",
          enabled: true,
          trigger: "new-issue",
          filters: {},
          channels: ["hook"],
          throttleSec: 60,
        },
      ],
    });
    const server = await platform.start();
    try {
      const url = `http://127.0.0.1:${server.port}/api/${prepared.projectId}/envelope/?sentry_key=${prepared.publicKey}`;
      const eventId = "a".repeat(32);
      const response = await fetch(url, {
        method: "POST",
        body: `{"event_id":"${eventId}"}\n{"type":"event"}\n{"event_id":"${eventId}","message":"standalone alert"}\n`,
      });
      expect(response.status).toBe(200);
      const deadline = Date.now() + 10000;
      while (!received.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
        action: "triggered",
        data: { event: { title: "standalone alert", event_id: eventId } },
      });
      expect(received[0]?.headers["sentry-hook-signature"]).toMatch(
        /^[0-9a-f]{64}$/,
      );
    } finally {
      await platform.close();
      await new Promise((resolve) => receiver.close(resolve));
    }
  });
  it.each<[string, Record<string, string>]>([
    ["the test-only switch is unset", {}],
    [
      "the switch is set outside errtraq dev",
      { ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS: "1" },
    ],
  ])("blocks a loopback destination when %s", async (_name, environment) => {
    const deps = dependencies();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const platform = createAdapter({
      config: { port: 0 },
      dependencies: deps,
      bindings: { logger },
      alerts,
      secretSource: {
        read: async (id) =>
          id === "HOOK_URL" ? "http://127.0.0.1:9/hook" : "s3cret",
      },
      environment,
    });
    const prepared = await platform.prepare();
    const project = await deps.store.projects.get(prepared.projectId as never);
    await deps.store.projects.put({
      ...(project as NonNullable<typeof project>),
      alertRules: [
        {
          id: "new",
          name: "New issues",
          enabled: true,
          trigger: "new-issue",
          filters: {},
          channels: ["hook"],
          throttleSec: 60,
        },
      ],
    });
    const server = await platform.start();
    try {
      const eventId = "b".repeat(32);
      await fetch(
        `http://127.0.0.1:${server.port}/api/${prepared.projectId}/envelope/?sentry_key=${prepared.publicKey}`,
        {
          method: "POST",
          body: `{"event_id":"${eventId}"}\n{"type":"event"}\n{"event_id":"${eventId}","message":"blocked"}\n`,
        },
      );
      const deadline = Date.now() + 10000;
      while (!logger.error.mock.calls.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(logger.error).toHaveBeenCalledWith(
        "Alert delivery failed permanently",
        expect.objectContaining({ channel: "hook", reason: "policy" }),
      );
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
        "127.0.0.1:9",
      );
      expect(logger.warn.mock.calls.flat().join(" ").includes("ignored")).toBe(
        "ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS" in environment,
      );
    } finally {
      await platform.close();
    }
  });
});
