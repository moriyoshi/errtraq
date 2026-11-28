import {
  bootstrapProject,
  createSubjectRuntime,
  type Delivery,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import {
  createTestAuth,
  DeterministicIdGen,
  MemoryActiveStore,
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
  scenario,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import {
  createHandler,
  ORPHAN_GRACE_MARGIN_MS,
  retryableInitialization,
} from "./app.js";
import {
  createBootstrapFetch,
  kvBootstrapVault,
  MIN_BOOTSTRAP_TOKEN_LENGTH,
} from "./bootstrap.js";
import {
  cloudflareApiOptions,
  cloudflareIngestUrl,
  cloudflareRateLimit,
  resourceBindings,
  stringEnvironment,
} from "./env.js";
import { createWorkerSecretSource } from "./secrets.js";

const TOKEN = "t".repeat(MIN_BOOTSTRAP_TOKEN_LENGTH);
describe("environment", () => {
  it("splits strings from host objects", () => {
    const d1 = { prepare() {} };
    const env = { A: "x", B: d1, C: 3, D: null };
    expect(stringEnvironment(env)).toEqual({ A: "x" });
    expect(resourceBindings(env)).toEqual({ B: d1 });
  });
  it("parses the delivered settings and rejects malformed ones", () => {
    expect(cloudflareRateLimit(undefined)).toBeUndefined();
    expect(cloudflareRateLimit("disabled")).toBeNull();
    expect(cloudflareRateLimit("30")).toBe(30);
    expect(() => cloudflareRateLimit("0")).toThrow();
    expect(cloudflareIngestUrl("")).toBeUndefined();
    expect(cloudflareIngestUrl("https://i.example.com")).toBe(
      "https://i.example.com",
    );
    expect(() => cloudflareIngestUrl("http://i.example.com")).toThrow();
    expect(
      cloudflareApiOptions({
        ERRTRAQ_PUBLIC_INGEST_URL: "https://i.example.com",
        ERRTRAQ_PUBLIC_API_URL: "https://a.example.com",
      }),
    ).toEqual({
      ingestUrl: "https://i.example.com",
      publicApiUrl: "https://a.example.com",
    });
  });
});
describe("secret source", () => {
  it("reads only secret bindings by exact name and fails closed", async () => {
    const source = createWorkerSecretSource({
      PEPPER: "p",
      EMPTY: "",
      DB: { prepare() {} },
    });
    expect(await source.read("PEPPER")).toBe("p");
    for (const name of ["EMPTY", "DB", "MISSING", "toString", "bad name", ""])
      await expect(source.read(name)).rejects.toMatchObject({
        name: "SecretReadError",
      });
    // Errors carry neither the identifier nor a value.
    await expect(source.read("MISSING")).rejects.toThrow(
      "Unable to read Worker secret",
    );
  });
});
describe("bootstrap worker", () => {
  const make = (token: string | undefined = TOKEN, unset = false) => {
    const store = new MemoryActiveStore();
    const migrate = vi.spyOn(store, "migrate");
    const kv = Object.assign(new MemoryKV(), {
      migrate: vi.fn(async () => {}),
    });
    const handler = createBootstrapFetch({
      stackName: "example",
      store,
      kv,
      token: unset ? undefined : token,
      secretName: "errtraq-dsn",
    });
    return { handler, store, kv, migrate };
  };
  const call = (
    handler: (request: Request) => Promise<Response>,
    path: string,
    init: { token?: string; method?: string; body?: unknown } = {},
  ) =>
    handler(
      new Request(`https://bootstrap.test${path}`, {
        method: init.method ?? "POST",
        headers: init.token ? { authorization: `Bearer ${init.token}` } : {},
        ...(init.body === undefined
          ? {}
          : {
              body:
                typeof init.body === "string"
                  ? init.body
                  : JSON.stringify(init.body),
            }),
      }),
    );
  const request = {
    version: 1,
    orgSlug: "acme",
    projectSlug: "web",
    ingestUrl: "https://ingest.example.com",
  };
  it("refuses an unauthenticated caller before touching the store", async () => {
    const { handler, migrate, kv } = make();
    for (const path of ["/_errtraq/migrate", "/_errtraq/bootstrap"]) {
      const none = await call(handler, path);
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toBe("Bearer");
      expect((await call(handler, path, { token: "wrong" })).status).toBe(401);
      expect((await call(handler, path, { token: `${TOKEN}x` })).status).toBe(
        401,
      );
    }
    expect(migrate).not.toHaveBeenCalled();
    expect(kv.migrate).not.toHaveBeenCalled();
  });
  it("fails closed without a usable token", async () => {
    for (const token of [undefined, "", "short"]) {
      const { handler, migrate } = make(
        token as string | undefined,
        token === undefined,
      );
      const response = await call(handler, "/_errtraq/migrate", {
        token: token ?? "x",
      });
      expect(response.status).toBe(503);
      expect(migrate).not.toHaveBeenCalled();
    }
  });
  it("serves health, 404 and 405 without credentials", async () => {
    const { handler } = make();
    expect(
      (await call(handler, "/_errtraq/health", { method: "GET" })).status,
    ).toBe(200);
    expect((await call(handler, "/other")).status).toBe(404);
    expect(
      (await call(handler, "/_errtraq/bootstrap", { method: "GET" })).status,
    ).toBe(405);
  });
  it("migrates the store and the KV for the authenticated operator", async () => {
    const { handler, migrate, kv } = make();
    const response = await call(handler, "/_errtraq/migrate", {
      token: TOKEN,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(kv.migrate).toHaveBeenCalledTimes(1);
  });
  it("bootstraps idempotently, migrating the KV before the project counter is used", async () => {
    const { handler, kv } = make();
    const order: string[] = [];
    kv.migrate.mockImplementation(async () => {
      order.push("kv.migrate");
    });
    const increment = kv.increment.bind(kv);
    kv.increment = async (...args) => {
      order.push("kv.increment");
      return increment(...args);
    };
    const first = await call(handler, "/_errtraq/bootstrap", {
      token: TOKEN,
      body: request,
    });
    const body = (await first.json()) as {
      ok: boolean;
      dsn?: string;
      org: { created: boolean };
      project: { id: string };
      secret: { created: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.org.created).toBe(true);
    expect(body.secret.created).toBe(true);
    expect(body.dsn).toMatch(
      new RegExp(
        `^https://[0-9a-f]+@ingest\\.example\\.com/${body.project.id}$`,
      ),
    );
    expect(order[0]).toBe("kv.migrate");
    const second = (await (
      await call(handler, "/_errtraq/bootstrap", {
        token: TOKEN,
        body: request,
      })
    ).json()) as typeof body;
    expect(second.org.created).toBe(false);
    expect(second.secret.created).toBe(false);
    expect(second.dsn).toBe(body.dsn);
  });
  it("answers an invalid request with a scrubbed error document", async () => {
    const { handler } = make();
    const bad = await call(handler, "/_errtraq/bootstrap", {
      token: TOKEN,
      body: { ...request, extra: "secret-value" },
    });
    const document = (await bad.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(document.ok).toBe(false);
    expect(document.error.code).toBe("InvalidRequest");
    expect(JSON.stringify(document)).not.toContain("secret-value");
    expect(
      (
        await call(handler, "/_errtraq/bootstrap", {
          token: TOKEN,
          body: "not json",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(handler, "/_errtraq/bootstrap", {
          token: TOKEN,
          body: "x".repeat(20_000),
        })
      ).status,
    ).toBe(413);
  });
  it("converges the vault on one document", async () => {
    const kv = new MemoryKV();
    const vault = kvBootstrapVault(kv);
    const first = await vault.claim("n", '{"a":1}');
    expect(first).toMatchObject({ value: '{"a":1}', created: true });
    const second = await vault.claim("n", '{"a":2}');
    expect(second.value).toBe('{"a":1}');
    expect(second.created).toBeUndefined();
  });
});
describe("worker handler", () => {
  const adapters = () => ({
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
    queue: new MemoryQueue(),
    kv: new MemoryKV(),
  });
  it("serves health and the public routes with the SDK CORS headers", async () => {
    const handler = createHandler({
      roles: ["ingest", "api"],
      http: ["ingest", "api"],
      adapters: adapters(),
    });
    const health = await handler.fetch(
      new Request("https://w.test/_errtraq/health"),
    );
    expect(await health.json()).toEqual({ status: "ok" });
    const options = await handler.fetch(
      new Request("https://w.test/api/1/envelope/", { method: "OPTIONS" }),
    );
    expect(options.headers.get("access-control-allow-origin")).toBe("*");
    const envelope = await handler.fetch(
      new Request("https://w.test/api/1/envelope/", { method: "POST" }),
    );
    expect(envelope.status).toBe(401);
  });
  it("does not serve an HTTP role it is not given", async () => {
    const handler = createHandler({
      roles: ["consumer"],
      http: [],
      adapters: adapters(),
    });
    expect(
      (await handler.fetch(new Request("https://w.test/api/1/envelope/")))
        .status,
    ).toBe(404);
  });
  it("refuses the roles Cloudflare cannot host and missing adapters", () => {
    expect(() =>
      createHandler({ roles: ["archive"], http: [], adapters: {} }),
    ).toThrow("Archive adapters are missing");
    expect(() =>
      createHandler({ roles: ["record"], http: [], adapters: {} }),
    ).toThrow("record role is not supported");
    expect(() =>
      createHandler({ roles: ["ingest"], http: ["ingest"], adapters: {} }),
    ).toThrow("Ingest adapters are missing");
  });
  it("rejects a queue batch on a Worker without the consumer role", async () => {
    const handler = createHandler({
      roles: ["ingest"],
      http: [],
      adapters: adapters(),
    });
    await expect(handler.queue({ queue: "q", messages: [] })).rejects.toThrow(
      "no queue consumer",
    );
  });
  it("hands the original batch to the queue adapter's push source", async () => {
    const queue = new MemoryQueue();
    const handle = vi.fn(
      async (_batch: unknown, _handler: (d: Delivery[]) => Promise<unknown>) =>
        undefined,
    );
    Object.assign(queue, { push: { handle } });
    const handler = createHandler({
      roles: ["consumer"],
      http: [],
      adapters: { ...adapters(), queue },
    });
    const batch = { queue: "example-shared", messages: [] };
    await handler.queue(batch);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle.mock.calls[0]?.[0]).toBe(batch);
    // Topics other than ingest are retried until the dead-letter policy takes them.
    const dispatch = handle.mock.calls[0]?.[1];
    const results = (await dispatch?.([
      {
        id: "1",
        topic: "notifications",
        message: { key: "k", body: 1 },
        attempt: 1,
      },
    ])) as { deliveryId: string; action: string }[];
    expect(results).toEqual([{ deliveryId: "1", action: "retry" }]);
  });
  describe("scheduled", () => {
    const make = (
      cronHandler = vi.fn(async () => {}),
      roles = ["cron"] as const,
    ) => ({
      cronHandler,
      handler: createHandler({
        roles,
        http: [],
        adapters: adapters(),
        cronHandler,
      }),
    });
    it("runs every hosted job whose schedule fired and nothing else", async () => {
      const { handler, cronHandler } = make();
      await handler.scheduled({ cron: "*/5 * * * *", scheduledTime: 0 });
      expect(cronHandler).toHaveBeenCalledTimes(1);
      expect(cronHandler).toHaveBeenCalledWith(
        "staged-recovery",
        "1970-01-01T00:00:00.000Z",
      );
      cronHandler.mockClear();
      await handler.scheduled({ cron: "*/15 * * * *" });
      expect(cronHandler).toHaveBeenCalledWith(
        "bundle-cleanup",
        expect.stringMatching(/^\d{4}-/),
      );
      cronHandler.mockClear();
      // The archive jobs and an unknown expression are not hosted.
      await handler.scheduled({ cron: "0 * * * *" });
      await handler.scheduled({ cron: "* * * * 1" });
      expect(cronHandler).not.toHaveBeenCalled();
    });
    it("hosts no job on a Worker without the cron role", async () => {
      const { handler, cronHandler } = make(undefined, ["consumer"] as never);
      await handler.scheduled({ cron: "*/5 * * * *" });
      expect(cronHandler).not.toHaveBeenCalled();
    });
    it("fails the invocation, after trying every job, when a job fails", async () => {
      const cronHandler = vi.fn(async (name: string) => {
        if (name === "staged-recovery") throw new Error("boom with details");
      });
      const { handler } = make(cronHandler as never);
      const error = await handler
        .scheduled({ cron: "*/5 * * * *" })
        .catch((e: Error) => e);
      expect((error as Error).message).toBe("Cron job failed: staged-recovery");
      expect((error as Error).message).not.toContain("details");
    });
  });
  it("retries a failed initialization on the next call", async () => {
    let attempts = 0;
    const get = retryableInitialization(async () => {
      if (++attempts === 1) throw new Error("temporary");
      return attempts;
    });
    await expect(get()).rejects.toThrow("temporary");
    expect(await get()).toBe(2);
    expect(await get()).toBe(2);
  });
});
describe("erasure by subject (M4k3)", () => {
  const subjectIndex = {
    suppressionSecretId: "ERASURE_SECRET",
    peppers: [{ id: "p1", secretId: "PEPPER_1" }],
    writePepper: "p1",
  };
  const secretSource = { read: async (id: string) => `value-of-${id}` };
  const clock = { now: () => toTimestamp(new Date()) };
  async function seed() {
    const store = new MemoryActiveStore();
    const kv = new MemoryKV();
    const blob = new MemoryBlobStore();
    const boot = await bootstrapProject({
      store,
      kv,
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "web",
    });
    const runtime = createSubjectRuntime({
      config: subjectIndex,
      secrets: secretSource,
      store,
      blobs: blob,
      kv,
      clock,
    });
    return { store, kv, blob, boot, runtime };
  }
  it("answers erasure-requests with 501 unless the stack has a subject index", async () => {
    const { store, kv, blob } = await seed();
    const ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
    const headers = {
      ...(await ta.headers("org", [
        "event:read",
        "event:write",
        "erasure:read",
        "erasure:write",
      ])),
      "content-type": "application/json",
    };
    const post = (handler: { fetch(request: Request): Promise<Response> }) =>
      handler.fetch(
        new Request(
          "https://service.test/api/0/projects/org/web/erasure-requests/",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ kind: "email", value: "pii@example.org" }),
          },
        ),
      );
    const options = {
      roles: ["api" as const],
      http: ["api" as const],
      auth: ta.settings,
      adapters: { store, blob, kv },
    };
    expect((await post(createHandler(options))).status).toBe(501);
    const response = await post(
      createHandler({ ...options, subjectIndex, secretSource }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ state: "received" });
    expect(() => createHandler({ ...options, subjectIndex })).toThrow(
      "subject index adapters or secret source",
    );
  });
  it("hosts erasure-worker on the cron role only with the subject adapters", async () => {
    const { store, kv, blob, boot, runtime } = await seed();
    const request = await runtime.service.request(boot.project.id, {
      kind: "email",
      value: "pii@example.org",
    });
    const hosted = createHandler({
      roles: ["cron"],
      http: [],
      adapters: { store, blob, kv, queue: new MemoryQueue() },
      subjectIndex,
      secretSource,
    });
    // The erasure worker shares the five-minute schedule with the staged-envelope recovery.
    await hosted.scheduled({ cron: "*/5 * * * *" });
    const after = await runtime.service.get(boot.project.id, request.id);
    expect(after?.state).not.toBe("received");
    // A stack without the section hosts no erasure worker: the request stays as it was.
    const second = await runtime.service.request(boot.project.id, {
      kind: "email",
      value: "second@example.org",
    });
    const plain = createHandler({
      roles: ["cron"],
      http: [],
      adapters: { store, blob, kv, queue: new MemoryQueue() },
    });
    await plain.scheduled({ cron: "*/5 * * * *" });
    expect((await runtime.service.get(boot.project.id, second.id))?.state).toBe(
      "received",
    );
  });
});

describe("the archive role (M6k5)", () => {
  const TIMEOUT = 120_000;
  /** A Worker with the `archive` role over the archival scenario's ports. */
  async function archiveWorker(
    options: {
      archive?: Partial<MemoryArchiveStore> & Record<string, unknown>;
      old?: number;
      extra?: Record<string, unknown>;
    } = {},
  ) {
    const s = await scenario(async () => new MemoryActiveStore(), {
      old: options.old ?? 5,
    });
    const archive = Object.assign(new MemoryArchiveStore(), options.archive);
    const queue = new MemoryQueue();
    const handle = vi.fn(
      async (_batch: unknown, _handler: (d: Delivery[]) => Promise<unknown>) =>
        undefined,
    );
    Object.assign(queue, { push: { handle } });
    const handler = createHandler({
      roles: ["archive"],
      http: [],
      adapters: { store: s.store, blob: s.blobs, queue, archive },
      clock: s.clock,
      archiveInvocationTimeoutMs: TIMEOUT,
      archiveRetentionDays: 90,
      ...options.extra,
    });
    const deliver = async (body: unknown) => {
      await handler.queue({ queue: "example-archive-project", messages: [] });
      const dispatch = handle.mock.calls.at(-1)?.[1];
      return (await dispatch?.([
        {
          id: "d1",
          topic: "archive.project",
          message: { key: "k", body },
          attempt: 1,
        },
      ])) as { deliveryId: string; action: string }[];
    };
    return { s, archive, handler, deliver };
  }

  it("consumes archive.project with the archival worker, within the store's batch bound", async () => {
    const batches: number[] = [];
    const { s, deliver, archive } = await archiveWorker({
      archive: { batchLimits: { maxRows: 2, maxBytes: 1 << 30 } },
    });
    const append = archive.append.bind(archive);
    archive.append = async (batch) => {
      batches.push(batch.rows.length);
      return append(batch);
    };
    expect(await deliver({ projectId: "1" })).toEqual([
      { deliveryId: "d1", action: "ack" },
    ]);
    // Five old events went out two rows at a time, and nothing of the DuckDB-era default size.
    expect(batches.every((rows) => rows <= 2)).toBe(true);
    expect(batches.reduce((a, b) => a + b, 0)).toBe(5);
    expect(await s.activeOldIds()).toEqual([]);
  });

  it("acknowledges a malformed archive message and retries the topics it does not serve", async () => {
    const { handler, deliver } = await archiveWorker();
    expect(await deliver({ nope: true })).toEqual([
      { deliveryId: "d1", action: "ack" },
    ]);
    // The archive Worker takes a queue batch although it has no consumer role.
    await expect(
      handler.queue({ queue: "q", messages: [] }),
    ).resolves.toBeUndefined();
  });

  it("hosts the planner and the retention housekeeping, and none of the function-platform jobs", async () => {
    const cronHandler = vi.fn(async (_job: string, _firedAt: string) => {});
    const { handler } = await archiveWorker({ extra: { cronHandler } });
    await handler.scheduled({ cron: "0 * * * *", scheduledTime: 0 });
    await handler.scheduled({ cron: "15 * * * *", scheduledTime: 0 });
    expect(cronHandler.mock.calls.map((call) => call[0])).toEqual([
      "archive-planner",
      "retention",
    ]);
    cronHandler.mockClear();
    // staged-recovery and bundle-cleanup belong to the cron Worker; erasure-worker needs a subject index.
    await handler.scheduled({ cron: "*/5 * * * *" });
    await handler.scheduled({ cron: "*/15 * * * *" });
    expect(cronHandler).not.toHaveBeenCalled();
  });

  it("keeps the function-platform jobs on the cron Worker of an archive stack", async () => {
    const cronHandler = vi.fn(async (_job: string, _firedAt: string) => {});
    const handler = createHandler({
      roles: ["cron"],
      http: [],
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        queue: new MemoryQueue(),
      },
      cronHandler,
    });
    await handler.scheduled({ cron: "*/5 * * * *" });
    await handler.scheduled({ cron: "15 * * * *" });
    expect(cronHandler.mock.calls.map((call) => call[0])).toEqual([
      "staged-recovery",
    ]);
  });

  it("runs the housekeeping: hard retention, the orphan sweep under the lease with a grace past the lease timeout, and snapshot expiry", async () => {
    const calls: string[] = [];
    let graceMs = 0;
    let leased = false;
    const holder: { s?: Awaited<ReturnType<typeof scenario>> } = {};
    const { s, handler } = await archiveWorker({
      old: 2,
      archive: {
        sweepOrphans: async (options?: { graceMs?: number }) => {
          graceMs = options?.graceMs ?? 0;
          leased =
            (await holder.s?.store.meta.getArchiveState("1" as never))
              ?.lease !== undefined;
          calls.push("sweep");
          return { deleted: ["data/x.parquet"] };
        },
        expireSnapshots: async () => {
          calls.push("expire");
        },
      },
    });
    holder.s = s;
    await handler.scheduled({
      cron: "15 * * * *",
      scheduledTime: Date.parse("2024-03-01T00:00:00.000Z"),
    });
    expect(calls).toEqual(["sweep", "expire"]);
    expect(leased).toBe(true);
    // The lease lasts twice the invocation budget: the sweep must wait longer than that.
    expect(graceMs).toBeGreaterThanOrEqual(
      2 * TIMEOUT + ORPHAN_GRACE_MARGIN_MS,
    );
    expect(
      (await s.store.meta.getArchiveState("1" as never))?.lease,
    ).toBeUndefined();
  });

  it("raises a configured grace to the lease timeout plus a margin, and keeps a larger one", async () => {
    const graces: number[] = [];
    for (const archiveOrphanGraceMs of [1, 24 * 3_600_000]) {
      const { s, handler } = await archiveWorker({
        old: 1,
        extra: { archiveOrphanGraceMs },
        archive: {
          sweepOrphans: async (options?: { graceMs?: number }) => {
            graces.push(options?.graceMs ?? 0);
            return { deleted: [] };
          },
        },
      });
      void s;
      await handler.scheduled({
        cron: "15 * * * *",
        scheduledTime: Date.parse("2024-03-01T00:00:00.000Z"),
      });
    }
    expect(graces).toEqual([
      2 * TIMEOUT + ORPHAN_GRACE_MARGIN_MS,
      24 * 3_600_000,
    ]);
  });

  it("reads the archive from the API role for federated queries", async () => {
    const { s } = await archiveWorker();
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: {
        store: s.store,
        blob: s.blobs,
        archive: new MemoryArchiveStore(),
      },
      auth: undefined,
    });
    // Without sign-in settings every API call is refused, but the app is built with the archive.
    expect(
      (await handler.fetch(new Request("https://api.example.com/api/0/")))
        .status,
    ).toBe(401);
  });
});
