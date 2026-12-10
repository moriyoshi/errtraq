import {
  bootstrapProject,
  createParquetSubjectIndex,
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
    // The reason says what is wrong with the binding, never its value.
    const canary = "CANARY-secret-value-9f3";
    const reasons = new Map<string, string>([
      ["MISSING", "binding is not set"],
      ["EMPTY", "binding is empty"],
      ["DB", "not a secret_text"],
      ["bad name", "invalid binding name"],
    ]);
    const reasoned = createWorkerSecretSource({
      PEPPER: canary,
      EMPTY: "",
      DB: { canary },
    });
    for (const [name, reason] of reasons) {
      const error = await reasoned.read(name).catch((e: unknown) => e);
      expect((error as Error).message).toContain(reason);
      expect((error as Error).message).not.toContain(canary);
    }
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
  it("replaces the document only while it is still the expected one", async () => {
    const kv = new MemoryKV();
    const vault = kvBootstrapVault(kv);
    await vault.claim("n", "old");
    expect(await vault.replace("n", "old", "new")).toEqual({
      identifier: "kv:bootstrap/n",
      value: "new",
      replaced: true,
    });
    // A stale expectation writes nothing and reports the current document.
    expect(await vault.replace("n", "old", "late")).toEqual({
      identifier: "kv:bootstrap/n",
      value: "new",
      replaced: false,
    });
    expect(await kv.get("bootstrap/n")).toBe("new");
    // A writer landing between the compare and the swap makes the swap refuse (no overwrite).
    await kv.put("bootstrap/n", "new");
    const get = kv.get.bind(kv);
    let rival = true;
    kv.get = async (key: string) => {
      const value = await get(key);
      if (rival) {
        rival = false;
        await kv.put(key, "rival");
      }
      return value;
    };
    expect(await vault.replace("n", "new", "mine")).toEqual({
      identifier: "kv:bootstrap/n",
      value: "rival",
      replaced: false,
    });
    expect(await kv.get("bootstrap/n")).toBe("rival");
    await kv.delete("bootstrap/n");
    await expect(vault.replace("n", "new", "x")).rejects.toThrow(
      "Unable to read bootstrap secret",
    );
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
      // `project-delete` shares the `*/5` expression (no archive in this stack: the cron Worker).
      expect(cronHandler).toHaveBeenCalledTimes(2);
      expect(cronHandler).toHaveBeenCalledWith(
        "staged-recovery",
        "1970-01-01T00:00:00.000Z",
      );
      expect(cronHandler).toHaveBeenCalledWith(
        "project-delete",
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
    describe("expired KV rows", () => {
      const sweeping = (sweepExpired: (limit?: number) => Promise<number>) => ({
        roles: ["cron"] as ["cron"],
        http: [],
        adapters: {
          store: new MemoryActiveStore(),
          blob: new MemoryBlobStore(),
          queue: new MemoryQueue(),
          kv: Object.assign(new MemoryKV(), { sweepExpired }),
        },
      });
      it("sweeps a bounded number on the bundle-cleanup tick and not on the other jobs", async () => {
        const sweepExpired = vi.fn(async (_limit?: number) => 3);
        const handler = createHandler(sweeping(sweepExpired));
        await handler.scheduled({ cron: "*/5 * * * *" });
        expect(sweepExpired).not.toHaveBeenCalled();
        await handler.scheduled({ cron: "*/15 * * * *" });
        expect(sweepExpired).toHaveBeenCalledTimes(1);
        expect(sweepExpired).toHaveBeenCalledWith(500);
      });
      it("fails the invocation, without details, when the sweep fails", async () => {
        const handler = createHandler(
          sweeping(async () => {
            throw new Error("d1 secret detail");
          }),
        );
        const error = await handler
          .scheduled({ cron: "*/15 * * * *" })
          .catch((e: Error) => e);
        expect((error as Error).message).toBe(
          "Cron job failed: bundle-cleanup",
        );
      });
      it("leaves a KV without a sweep alone", async () => {
        const handler = createHandler({
          roles: ["cron"],
          http: [],
          adapters: {
            store: new MemoryActiveStore(),
            blob: new MemoryBlobStore(),
            queue: new MemoryQueue(),
            kv: new MemoryKV(),
          },
        });
        await expect(
          handler.scheduled({ cron: "*/15 * * * *" }),
        ).resolves.toBeUndefined();
      });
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
      createIndex: createParquetSubjectIndex,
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
      createSubjectIndex: createParquetSubjectIndex,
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

describe("retention with a subject index", () => {
  const subjectIndex = {
    suppressionSecretId: "ERASURE_SECRET",
    peppers: [{ id: "p1", secretId: "PEPPER_1" }],
    writePepper: "p1",
  };
  const secretSource = { read: async (id: string) => `value-of-${id}` };
  const logger = () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  });
  const logged = (log: ReturnType<typeof logger>, message: string) =>
    log.info.mock.calls.some((call) => call[0] === message);
  it("runs the full sweep and the index maintenance without an archive, and the housekeeping with one", async () => {
    const maintenance = "Subject index maintenance finished";
    const housekeeping = "Archive housekeeping finished";
    const s = await scenario(async () => new MemoryActiveStore());
    const common = {
      http: [],
      subjectIndex,
      createSubjectIndex: createParquetSubjectIndex,
      secretSource,
      clock: s.clock,
      archiveInvocationTimeoutMs: 120_000,
    };
    const adapters = {
      store: s.store,
      blob: s.blobs,
      kv: new MemoryKV(),
      queue: new MemoryQueue(),
    };
    const firing = {
      cron: "15 * * * *",
      scheduledTime: Date.parse("2024-03-01T00:00:00.000Z"),
    };
    const cronLog = logger();
    const statsSweep = vi.spyOn(
      s.store.stats as object as { deleteBefore: () => unknown },
      "deleteBefore",
    );
    await createHandler({
      ...common,
      roles: ["cron"],
      adapters,
      logger: cronLog,
    }).scheduled(firing);
    expect(logged(cronLog, maintenance)).toBe(true);
    expect(logged(cronLog, housekeeping)).toBe(false);
    // The cron Worker sweeps too: the five expired events and their blobs go, statistics expire.
    expect(await s.activeOldIds()).toEqual([]);
    expect(await s.blobs.head("payloads/1/old2")).toBeNull();
    expect(statsSweep).toHaveBeenCalled();
    const archiveLog = logger();
    await createHandler({
      ...common,
      roles: ["archive"],
      adapters: { ...adapters, archive: new MemoryArchiveStore() },
      logger: archiveLog,
    }).scheduled(firing);
    expect(logged(archiveLog, maintenance)).toBe(true);
    expect(logged(archiveLog, housekeeping)).toBe(true);
  });

  it("hosts and runs the event sweep on a cron Worker without a subject index", async () => {
    const s = await scenario(async () => new MemoryActiveStore());
    await createHandler({
      http: [],
      roles: ["cron"],
      adapters: { store: s.store, blob: s.blobs, queue: new MemoryQueue() },
      clock: s.clock,
    }).scheduled({
      cron: "15 * * * *",
      scheduledTime: Date.parse("2024-03-01T00:00:00.000Z"),
    });
    expect(await s.activeOldIds()).toEqual([]);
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
    // staged-recovery and bundle-cleanup belong to the cron Worker; erasure-worker needs a subject
    // index. `project-delete` shares the `*/5` expression and runs here with the archive.
    await handler.scheduled({ cron: "*/5 * * * *" });
    await handler.scheduled({ cron: "*/15 * * * *" });
    expect(cronHandler.mock.calls.map((call) => call[0])).toEqual([
      "project-delete",
    ]);
  });

  it("keeps the function-platform jobs on the cron Worker of an archive stack, and not retention", async () => {
    const cronHandler = vi.fn(async (_job: string, _firedAt: string) => {});
    const handler = createHandler({
      roles: ["cron"],
      stackArchive: true,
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
  it("deletes no events from a retention tick on the cron Worker of an archive stack", async () => {
    const s = await scenario(async () => new MemoryActiveStore());
    await createHandler({
      roles: ["cron"],
      stackArchive: true,
      http: [],
      adapters: { store: s.store, blob: s.blobs, queue: new MemoryQueue() },
      clock: s.clock,
    }).scheduled({
      cron: "15 * * * *",
      scheduledTime: Date.parse("2024-03-01T00:00:00.000Z"),
    });
    expect(await s.activeOldIds()).toHaveLength(5);
  });
  it("hosts the retention sweep on the cron Worker of a stack without an archive", async () => {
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
      "project-delete",
      "retention",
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

describe("Cloudflare Access and the browser origins (M6h)", () => {
  const TEAM = "acme";
  const AUD = "a".repeat(64);
  const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
  const CERTS = `${ISSUER}/cdn-cgi/access/certs`;
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const encode = (value: unknown) =>
    Buffer.from(
      typeof value === "string" ? value : JSON.stringify(value),
    ).toString("base64url");
  async function accessKey(kid: string) {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      pair.publicKey,
    )) as Record<string, unknown>;
    return {
      kid,
      publicJwk: { ...jwk, kid, alg: "RS256", use: "sig" },
      async sign(
        claims: Record<string, unknown>,
        header: Record<string, unknown> = {},
      ) {
        const input = `${encode({ alg: "RS256", kid, typ: "JWT", ...header })}.${encode(claims)}`;
        const signature = await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          pair.privateKey,
          new TextEncoder().encode(input),
        );
        return `${input}.${Buffer.from(signature).toString("base64url")}`;
      },
    };
  }
  /** The claims of an Access application token: the audience is an array, as Cloudflare issues it. */
  const claims = (nowMs: number, over: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: [AUD],
    sub: "user-1",
    email: "operator@example.com",
    type: "app",
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + 3600,
    ...over,
  });
  async function setup(
    options: {
      cors?: { origins: string[] };
      maxLifetimeSec?: number;
      proxyHostnames?: string[];
    } = {},
  ) {
    const { maxLifetimeSec, ...handlerOptions } = options;
    // An errtraq issuer beside the proxy, to show Bearer sign-in on a host Access does not cover.
    const ta = await createTestAuth({ now: Math.floor(T0 / 1000) });
    const store = new MemoryActiveStore();
    const kv = new MemoryKV();
    await bootstrapProject({
      store,
      kv,
      ids: new DeterministicIdGen(),
      orgSlug: "acme",
      projectSlug: "web",
    });
    let now = T0;
    const keys = [await accessKey("k1")];
    let published = keys;
    const fetches: string[] = [];
    let redirectTo: string | undefined;
    const authFetch = vi.fn(async (url: string, init?: RequestInit) => {
      // As workerd: redirect "error" is a TypeError there (seen on a real account, 2026-12-01).
      if (
        init?.redirect !== undefined &&
        init.redirect !== "follow" &&
        init.redirect !== "manual"
      )
        throw new TypeError(`Invalid redirect value ${init.redirect}`);
      fetches.push(url);
      if (redirectTo)
        return new Response(null, {
          status: 302,
          headers: { location: redirectTo },
        });
      return Response.json(
        { keys: published.map((key) => key.publicJwk) },
        { headers: { "cache-control": "max-age=300" } },
      );
    });
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: { store, blob: new MemoryBlobStore(), kv },
      clock: { now: () => toTimestamp(new Date(now)) },
      authFetch,
      proxyHostnames: ["api.example.com"],
      ...handlerOptions,
      auth: {
        issuers: ta.settings.issuers,
        proxy: {
          kind: "signed",
          preset: "cloudflare-access",
          team: TEAM,
          audience: AUD,
          ...(maxLifetimeSec ? { maxLifetimeSec } : {}),
          grants: [
            {
              claim: "email",
              value: "operator@example.com",
              org: "acme",
              scopes: ["event:read", "event:write"],
            },
          ],
        },
      } as never,
    });
    const call = (
      assertion?: string,
      path = "/api/0/organizations/acme/projects/",
      host = "api.example.com",
    ) =>
      handler.fetch(
        new Request(`https://${host}${path}`, {
          headers:
            assertion === undefined
              ? {}
              : { "cf-access-jwt-assertion": assertion },
        }),
      );
    return {
      handler,
      call,
      ta,
      fetches,
      authFetch,
      advance: (ms: number) => {
        now += ms;
      },
      now: () => now,
      publish(next: Awaited<ReturnType<typeof accessKey>>[]) {
        published = next;
      },
      redirectCerts(location: string) {
        redirectTo = location;
      },
      keys,
    };
  }
  it("accepts a token signed by a key of the team's certs for the application audience", async () => {
    const t = await setup();
    const token = await t.keys[0]?.sign(claims(t.now()));
    expect((await t.call(token)).status).toBe(200);
    expect(t.fetches).toEqual([CERTS]);
  });
  it("honours the assertion on the covered hostname only: a genuine token replayed elsewhere authenticates nobody", async () => {
    const t = await setup();
    const token = await t.keys[0]?.sign(claims(t.now()));
    const path = "/api/0/organizations/acme/projects/";
    expect((await t.call(token, path, "api.example.com")).status).toBe(200);
    // workers.dev, an uncovered custom domain, a lookalike and a covered host's subdomain.
    for (const host of [
      "errtraq-api.team.workers.dev",
      "other.example.com",
      "api.example.com.evil.test",
      "x.api.example.com",
    ])
      expect((await t.call(token, path, host)).status).toBe(401);
    // The assertion is ignored there, not even verified: the team's keys were fetched once only.
    expect(t.fetches).toEqual([CERTS]);
    // A client-set Host header cannot move a request onto the covered host.
    const spoofed = await t.handler.fetch(
      new Request(`https://other.example.com${path}`, {
        headers: { host: "api.example.com", "cf-access-jwt-assertion": token },
      }),
    );
    expect(spoofed.status).toBe(401);
  });
  it("still accepts an errtraq Bearer JWT on a host Access does not cover, and ignores an assertion beside it", async () => {
    const t = await setup();
    const token = await t.keys[0]?.sign(claims(t.now()));
    const bearer = await t.ta.headers("acme", ["event:read"], {
      now: Math.floor(t.now() / 1000),
    });
    const path = "/api/0/organizations/acme/projects/";
    for (const host of ["errtraq-api.team.workers.dev", "api.example.com"]) {
      const response = await t.handler.fetch(
        new Request(`https://${host}${path}`, { headers: bearer }),
      );
      expect(response.status).toBe(200);
    }
    const replay = await t.handler.fetch(
      new Request(`https://errtraq-api.team.workers.dev${path}`, {
        headers: { ...bearer, "cf-access-jwt-assertion": token ?? "" },
      }),
    );
    expect(replay.status).toBe(200);
    // On the covered host a bad assertion still refuses, with no fallback to the Bearer token.
    const bad = await t.handler.fetch(
      new Request(`https://api.example.com${path}`, {
        headers: { ...bearer, "cf-access-jwt-assertion": "a.b.c" },
      }),
    );
    expect(bad.status).toBe(401);
  });
  it("trusts no host without delivered hostnames (fail closed)", async () => {
    const t = await setup({ proxyHostnames: [] });
    const token = await t.keys[0]?.sign(claims(t.now()));
    expect((await t.call(token)).status).toBe(401);
    expect(t.fetches).toEqual([]);
  });
  it("parses the delivered Access hostnames and rejects malformed ones", () => {
    expect(cloudflareApiOptions({})).toEqual({});
    expect(
      cloudflareApiOptions({
        ERRTRAQ_PROXY_HOSTNAMES: JSON.stringify(["api.example.com"]),
      }),
    ).toEqual({ proxyHostnames: ["api.example.com"] });
    for (const value of [
      "nope",
      '{"a":1}',
      "[1]",
      '["API.example.com"]',
      '[""]',
    ])
      expect(() =>
        cloudflareApiOptions({ ERRTRAQ_PROXY_HOSTNAMES: value }),
      ).toThrow();
  });
  it("refuses a token when the certs endpoint redirects, without following it", async () => {
    const t = await setup();
    t.redirectCerts("https://evil.example.com/certs");
    const token = await t.keys[0]?.sign(claims(t.now()));
    expect((await t.call(token)).status).toBe(401);
    expect(t.fetches).toEqual([CERTS]);
  });
  it("refuses a request without the assertion or with a forged one, and never reads another header", async () => {
    const t = await setup();
    expect((await t.call()).status).toBe(401);
    expect((await t.call("not-a-jwt")).status).toBe(401);
    const other = await accessKey("k1");
    // A token signed by a key the team never published, under a kid it did.
    expect((await t.call(await other.sign(claims(t.now())))).status).toBe(401);
    // Unsigned algorithm, and a symmetric one.
    for (const alg of ["none", "HS256"]) {
      const body = `${encode({ alg, kid: "k1", typ: "JWT" })}.${encode(claims(t.now()))}`;
      expect((await t.call(`${body}.${encode("x")}`)).status).toBe(401);
    }
    // A plain identity header is not a credential, with or without the assertion header's name.
    const response = await t.handler.fetch(
      new Request(
        "https://api.example.com/api/0/organizations/acme/projects/",
        {
          headers: {
            "cf-access-authenticated-user-email": "operator@example.com",
            "x-forwarded-email": "operator@example.com",
          },
        },
      ),
    );
    expect(response.status).toBe(401);
  });
  it("does not fall back to a Bearer token after a bad assertion", async () => {
    const t = await setup();
    const response = await t.handler.fetch(
      new Request(
        "https://api.example.com/api/0/organizations/acme/projects/",
        {
          headers: {
            "cf-access-jwt-assertion": "a.b.c",
            authorization: "Bearer a.b.c",
          },
        },
      ),
    );
    expect(response.status).toBe(401);
  });
  it("refuses a wrong audience, a wrong issuer and an expired or over-long token", async () => {
    const t = await setup();
    const key = t.keys[0];
    expect(key).toBeDefined();
    const sign = (over: Record<string, unknown>) =>
      key?.sign(claims(t.now(), over));
    expect((await t.call(await sign({ aud: ["b".repeat(64)] }))).status).toBe(
      401,
    );
    expect((await t.call(await sign({ aud: "b".repeat(64) }))).status).toBe(
      401,
    );
    expect(
      (await t.call(await sign({ iss: "https://evil.cloudflareaccess.com" })))
        .status,
    ).toBe(401);
    expect(
      (
        await t.call(
          await sign({
            iat: Math.floor(t.now() / 1000) - 7200,
            exp: Math.floor(t.now() / 1000) - 3600,
          }),
        )
      ).status,
    ).toBe(401);
    // Cloudflare's session duration can reach a month; the default cap is one day (maxLifetimeSec).
    expect(
      (
        await t.call(
          await sign({ exp: Math.floor(t.now() / 1000) + 30 * 24 * 3600 }),
        )
      ).status,
    ).toBe(401);
    // A token for an email without a grant is a 403, not a sign-in.
    expect(
      (await t.call(await sign({ email: "stranger@example.com" }))).status,
    ).toBe(403);
    // The right one still works.
    expect((await t.call(await sign({}))).status).toBe(200);
  });
  it("accepts a month-long Access session only with maxLifetimeSec set to it", async () => {
    const month = 30 * 24 * 3600;
    const t = await setup({ maxLifetimeSec: month });
    const token = await t.keys[0]?.sign(
      claims(t.now(), { exp: Math.floor(t.now() / 1000) + month }),
    );
    expect((await t.call(token)).status).toBe(200);
  });
  it("follows a key rotation within the refetch limits and drops a retired key", async () => {
    const t = await setup();
    const k1 = t.keys[0];
    const k2 = await accessKey("k2");
    expect((await t.call(await k1?.sign(claims(t.now())))).status).toBe(200);
    // Access publishes the next key alongside the old one; the first token of k2 refetches once.
    t.publish([k1 as typeof k2, k2]);
    t.advance(120_000);
    expect((await t.call(await k2.sign(claims(t.now())))).status).toBe(200);
    expect(t.fetches).toHaveLength(2);
    // Forged kids cannot amplify the traffic: further unknown kids within a minute fetch nothing.
    const stray = await accessKey("stray");
    for (let i = 0; i < 5; i++)
      expect((await t.call(await stray.sign(claims(t.now())))).status).toBe(
        401,
      );
    expect(t.fetches.length).toBeLessThanOrEqual(3);
    // The old key is retired: once the cached set expires, tokens it signed are refused.
    t.publish([k2]);
    t.advance(600_000);
    expect((await t.call(await k2.sign(claims(t.now())))).status).toBe(200);
    expect((await t.call(await k1?.sign(claims(t.now())))).status).toBe(401);
  });
  it("fails closed when the team's keys cannot be fetched", async () => {
    const t = await setup();
    t.authFetch.mockImplementation(
      async () => new Response("down", { status: 503 }),
    );
    expect((await t.call(await t.keys[0]?.sign(claims(t.now())))).status).toBe(
      401,
    );
  });
  it("adds CORS headers to the API for the configured origins only, preflight included", async () => {
    const t = await setup({ cors: { origins: ["https://ui.example.com"] } });
    const preflight = await t.handler.fetch(
      new Request("https://api.example.com/api/0/organizations/", {
        method: "OPTIONS",
        headers: {
          origin: "https://ui.example.com",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
    );
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://ui.example.com",
    );
    expect(
      preflight.headers.get("access-control-allow-credentials"),
    ).toBeNull();
    const other = await t.handler.fetch(
      new Request("https://api.example.com/api/0/organizations/", {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.example.com",
          "access-control-request-method": "GET",
        },
      }),
    );
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });
  it("parses the delivered CORS origins and rejects malformed ones", () => {
    expect(cloudflareApiOptions({})).toEqual({});
    expect(
      cloudflareApiOptions({
        ERRTRAQ_API_CORS_ORIGINS: JSON.stringify(["https://ui.example.com"]),
      }),
    ).toEqual({ cors: { origins: ["https://ui.example.com"] } });
    for (const value of ["nope", "[]", '{"a":1}', "[1]"])
      expect(() =>
        cloudflareApiOptions({ ERRTRAQ_API_CORS_ORIGINS: value }),
      ).toThrow();
    // The API app itself refuses a wildcard or a path.
    expect(() =>
      createHandler({
        roles: ["api"],
        http: ["api"],
        adapters: {
          store: new MemoryActiveStore(),
          blob: new MemoryBlobStore(),
          kv: new MemoryKV(),
        },
        cors: { origins: ["*"] },
      }),
    ).toThrow(/Invalid CORS origin/);
  });
});

describe("the web UI shell on the API Worker (M6h)", () => {
  /** As Terraform rendered it into ERRTRAQ_UI_SHELL. */
  const SHELL =
    '<!doctype html><title>errtraq</title><script type="application/json" id="errtraq-config">{"auth":"token"}</script>';
  const handler = (extra: Record<string, unknown> = {}) =>
    createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        kv: new MemoryKV(),
      },
      uiShell: SHELL,
      ...extra,
    });
  const get = (
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    handler().fetch(
      new Request(`https://app.example.com${path}`, { method, headers }),
    );
  const html = { accept: "text/html,application/xhtml+xml" };
  it("answers / and a navigation to an application route with the delivered shell, and revalidates it", async () => {
    const response = await get("/issues/abc123", html);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SHELL);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = response.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect((await get("/auth/callback", html)).status).toBe(200);
    // `/` and `/index.html` run the Worker first: the shell whatever the Accept.
    for (const path of ["/", "/index.html"])
      expect(await (await get(path)).text(), path).toBe(SHELL);
    const again = await get("/", { ...html, "if-none-match": etag ?? "" });
    expect(again.status).toBe(304);
    const head = await get("/issues/1", html, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
  it("never answers a missing script, an API route or an internal route with the shell", async () => {
    // A script or fetch has no text/html in Accept: the Worker's own 404.
    for (const accept of ["*/*", "application/json", "text/javascript"]) {
      const response = await get("/assets/missing-0000.js", { accept });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("<!doctype");
    }
    expect((await get("/assets/missing-0000.js")).status).toBe(404);
    // Even a navigation: the routes are the Worker's, spelled any way.
    for (const path of [
      "/api",
      "/api/",
      "/api/0/",
      "/api/0/nope",
      "/api/1/envelope/",
      "/%61pi/0/",
      "/_errtraq/other",
    ]) {
      const response = await get(path, html);
      expect(await response.text(), path).not.toContain("<!doctype");
    }
    expect(await (await get("/_errtraq/health", html)).json()).toEqual({
      status: "ok",
    });
    expect((await get("/api/0/", html)).status).toBe(401);
  });
  it("answers only GET and HEAD", async () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const response = await handler().fetch(
        new Request("https://app.example.com/issues/1", {
          method,
          headers: html,
        }),
      );
      expect(await response.text(), method).not.toContain("<!doctype");
    }
  });
  it("serves no shell without one or on a Worker that does not serve the API", async () => {
    const plain = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        kv: new MemoryKV(),
      },
    });
    expect(
      (
        await plain.fetch(
          new Request("https://app.example.com/x", { headers: html }),
        )
      ).status,
    ).toBe(404);
    const ingest = createHandler({
      roles: ["ingest"],
      http: ["ingest"],
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        queue: new MemoryQueue(),
        kv: new MemoryKV(),
      },
      uiShell: SHELL,
    });
    expect(
      (
        await ingest.fetch(
          new Request("https://app.example.com/x", { headers: html }),
        )
      ).status,
    ).toBe(404);
  });
});
