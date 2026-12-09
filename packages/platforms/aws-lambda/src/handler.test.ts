import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import {
  bootstrapProject,
  createParquetSubjectIndex,
  createSubjectRuntime,
  type Message,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { createApiApp, createUiHandler } from "@moriyoshi/errtraq-http";
import {
  createTestAuth,
  DeterministicIdGen,
  FakeClock,
  MemoryActiveStore,
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
  scenario,
} from "@moriyoshi/errtraq-testing";
import { expect, it, vi } from "vitest";
import { functionUrlEvent } from "./aws-event-fixtures.js";
import {
  createHandler,
  lambdaIngestUrl,
  lambdaRateLimit,
  lambdaReleaseUrl,
  retryableInitialization,
} from "./handler.js";

it("retries failed initialization and shares an in-flight success", async () => {
  let attempts = 0;
  const get = retryableInitialization(async () => {
    attempts++;
    if (attempts === 1) throw new Error("temporary");
    await Promise.resolve();
    return { ready: true };
  });
  await expect(get()).rejects.toThrow("temporary");
  const first = get();
  const second = get();
  expect(first).toBe(second);
  expect(await Promise.all([first, second])).toEqual([
    { ready: true },
    { ready: true },
  ]);
  expect(await get()).toEqual({ ready: true });
  expect(attempts).toBe(2);
});

it("routes Lambda URL requests through the configured Hono apps", async () => {
  const handler = createHandler({
    roles: ["ingest", "api"],
    http: ["ingest", "api"],
    adapters: {
      store: new MemoryActiveStore(),
      blob: new MemoryBlobStore(),
      queue: new MemoryQueue(),
      kv: new MemoryKV(),
    },
  });
  const event = {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/api/1/envelope/",
    rawQueryString: "",
    headers: { host: "example.test" },
    body: null,
    isBase64Encoded: false,
    requestContext: {
      http: {
        method: "OPTIONS",
        path: "/api/1/envelope/",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "test",
      },
      domainName: "example.test",
      requestId: "test",
      stage: "$default",
      time: "",
      timeEpoch: 0,
      accountId: "",
      apiId: "",
    },
  };
  const result = await handler(event);
  expect(result).toMatchObject({ statusCode: 204 });
  expect(result).not.toHaveProperty("headers.access-control-allow-origin");
  expect(result).not.toHaveProperty("headers.access-control-allow-methods");
  const post = await handler({
    ...event,
    requestContext: {
      ...event.requestContext,
      http: { ...event.requestContext.http, method: "POST" },
    },
  });
  expect(post).toMatchObject({ statusCode: 401 });
  expect(post).not.toHaveProperty("headers.access-control-allow-origin");
  expect(post).not.toHaveProperty("headers.access-control-expose-headers");
});
it("delegates SQS to the queue push source with the consumer handler", async () => {
  const memory = new MemoryQueue();
  const push = vi.fn(
    async (
      _event: unknown,
      handler: NonNullable<typeof memory.push>["handle"] extends (
        event: unknown,
        handler: infer H,
      ) => unknown
        ? H
        : never,
    ) => {
      await handler([]);
      return { batchItemFailures: [] };
    },
  );
  const handler = createHandler({
    roles: ["consumer"],
    http: [],
    adapters: {
      store: new MemoryActiveStore(),
      blob: new MemoryBlobStore(),
      queue: {
        ...memory,
        producer: memory.producer,
        capabilities: memory.capabilities,
        push: { handle: push },
      },
    },
  });
  const event = { Records: [] };
  expect(await handler(event)).toEqual({ batchItemFailures: [] });
  expect(push).toHaveBeenCalledWith(event, expect.any(Function));
});
it("routes record deliveries to the record handler in grouped mode", async () => {
  const memory = new MemoryQueue();
  const push = vi.fn(
    async (
      _event: unknown,
      handler: import("@moriyoshi/errtraq-core").BatchHandler,
    ) => {
      const results = await handler([
        {
          id: "poison",
          topic: "record",
          attempt: 1,
          message: { key: "bad", groupKey: "issue", body: {} },
        },
      ]);
      return {
        batchItemFailures: results
          .filter((result) => result.action === "retry")
          .map((result) => ({ itemIdentifier: result.deliveryId })),
      };
    },
  );
  const handler = createHandler({
    roles: ["record"],
    recordMode: "grouped",
    http: [],
    adapters: {
      store: new MemoryActiveStore(),
      blob: new MemoryBlobStore(),
      queue: {
        ...memory,
        producer: memory.producer,
        capabilities: memory.capabilities,
        push: { handle: push },
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  expect(await handler({ Records: [] })).toEqual({
    batchItemFailures: [{ itemIdentifier: "poison" }],
  });
  expect(push).toHaveBeenCalledOnce();
});
it("does not add ingest CORS to API routes when roles are combined", async () => {
  const adapters = {
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
    queue: new MemoryQueue(),
    kv: new MemoryKV(),
  };
  const event = {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/api/0/issues/123",
    rawQueryString: "",
    headers: { host: "example.test" },
    body: null,
    isBase64Encoded: false,
    requestContext: {
      http: {
        method: "GET",
        path: "/api/0/issues/123",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "test",
      },
      domainName: "example.test",
      requestId: "test",
      stage: "$default",
      time: "",
      timeEpoch: 0,
      accountId: "",
      apiId: "",
    },
  };
  const combinedHandler = createHandler({
    roles: ["ingest", "api"],
    http: ["ingest", "api"],
    adapters,
  });
  const apiHandler = createHandler({
    roles: ["api"],
    http: ["api"],
    adapters,
  });
  for (const method of ["GET", "OPTIONS"]) {
    event.requestContext.http.method = method;
    const combined = await combinedHandler(event);
    const apiOnly = await apiHandler(event);
    expect(combined).toEqual(apiOnly);
    expect(combined).not.toHaveProperty("headers.access-control-allow-origin");
  }
});
it("dispatches known cron jobs and fails the invocation for unknown or missing jobs", async () => {
  const cronHandler = vi.fn(async () => {});
  const handler = createHandler({
    roles: ["cron"],
    http: [],
    adapters: {},
    cronHandler,
  });
  await handler({ job: "retention" });
  expect(cronHandler).toHaveBeenCalledWith("retention", expect.any(String));
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const fallback = createHandler({
    roles: ["cron"],
    http: [],
    adapters: {},
    logger,
  });
  await expect(fallback({ job: "retention" })).resolves.toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith("Cron job not implemented", {
    job: "retention",
  });
  await expect(fallback({ job: "unknown" })).rejects.toThrow(
    "Unknown or missing cron job: unknown",
  );
  await expect(fallback({})).rejects.toThrow(
    "Unknown or missing cron job: none",
  );
  // The documented default shape of an EventBridge scheduled event carries no job.
  await expect(
    fallback({
      version: "0",
      id: "e",
      source: "aws.events",
      "detail-type": "Scheduled Event",
      detail: {},
    }),
  ).rejects.toThrow("Unknown or missing cron job: none");
  await expect(fallback(null)).rejects.toThrow("Unknown or missing cron job");
  await expect(fallback("invalid")).rejects.toThrow(
    "Unknown or missing cron job",
  );
  expect(logger.error).toHaveBeenCalledTimes(5);
  expect(logger.error).toHaveBeenCalledWith("Unknown or missing cron job", {
    job: "unknown",
  });
});

it("executes staged-envelope recovery through its delivered blob and queue adapters", async () => {
  const blobs = new MemoryBlobStore();
  const queue = new MemoryQueue();
  const send = vi.spyOn(queue.producer, "send");
  const key =
    "envelopes/1/2020-01-01T00%3A00%3A00.000Z/00000000000000000000000000000001";
  await blobs.put(key, new TextEncoder().encode("staged"));
  const handler = createHandler({
    roles: ["cron"],
    http: [],
    adapters: { blob: blobs, queue },
  });
  await handler({ job: "staged-recovery" });
  expect(send).toHaveBeenCalledWith("ingest", [
    expect.objectContaining({
      body: expect.objectContaining({ blobKey: key, recovered: true }),
    }),
  ]);
});

it("runs bundle-cleanup through the store and blob adapters of the cron role", async () => {
  const store = new MemoryActiveStore();
  const list = vi.spyOn(store.projects, "list");
  const handler = createHandler({
    roles: ["cron"],
    http: [],
    adapters: { store, blob: new MemoryBlobStore() },
  });
  await handler({ job: "bundle-cleanup" });
  expect(list).toHaveBeenCalledTimes(1);
  const bare = createHandler({ roles: ["cron"], http: [], adapters: {} });
  await expect(bare({ job: "bundle-cleanup" })).rejects.toThrow(
    "Bundle cleanup adapters are missing",
  );
});

it("enforces the configured limit independently for each DSN key and can disable it", async () => {
  const store = new MemoryActiveStore();
  vi.spyOn(store.projects, "getKey").mockImplementation(async (key) => ({
    id: key as import("@moriyoshi/errtraq-core").ProjectKeyId,
    publicKey: key,
    projectId: "1" as import("@moriyoshi/errtraq-core").ProjectId,
  }));
  const adapters = {
    store,
    blob: new MemoryBlobStore(),
    queue: new MemoryQueue(),
    kv: new MemoryKV(),
  };
  const make = (rateLimit: number | null) =>
    createHandler({ roles: ["ingest"], http: ["ingest"], adapters, rateLimit });
  const event = (key: string) => ({
    version: "2.0",
    routeKey: "$default",
    rawPath: "/api/1/envelope/",
    rawQueryString: `sentry_key=${key}`,
    headers: {
      host: "example.test",
      "content-type": "application/x-sentry-envelope",
    },
    body: '{}\n{"type":"event"}\n{"message":"test"}\n',
    isBase64Encoded: false,
    requestContext: {
      http: {
        method: "POST",
        path: "/api/1/envelope/",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "test",
      },
      domainName: "example.test",
      requestId: "test",
      stage: "$default",
      time: "",
      timeEpoch: 0,
      accountId: "",
      apiId: "",
    },
  });
  const limited = make(lambdaRateLimit("1") ?? 1);
  expect(await limited(event("first"))).toMatchObject({ statusCode: 200 });
  expect(await limited(event("first"))).toMatchObject({ statusCode: 429 });
  expect(await limited(event("second"))).toMatchObject({ statusCode: 200 });
  const disabled = make(lambdaRateLimit("disabled") ?? null);
  expect(await disabled(event("first"))).toMatchObject({ statusCode: 200 });
  expect(await disabled(event("first"))).toMatchObject({ statusCode: 200 });
  expect(lambdaRateLimit(undefined)).toBeUndefined();
  for (const invalid of ["0", "1.5", "-1", "NaN", "9007199254740992"])
    expect(() => lambdaRateLimit(invalid)).toThrow(
      "Invalid Lambda ingest rate limit",
    );
});

it("accepts rate-rejection configuration for an idle handler", () => {
  expect(() =>
    createHandler({
      roles: [],
      http: [],
      adapters: {},
      rateRejection: { issueRateLimit: { events: 1, windowSec: 60 } },
    }),
  ).not.toThrow();
});

it("wires KV and rate rejection to the API role only when configured", () => {
  const adapters = {
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
  };
  const options = {
    roles: ["api"] as const,
    http: ["api"] as const,
    adapters,
    rateRejection: { newIssueCap: { issues: 1, windowSec: 60 } },
  };
  expect(() => createHandler(options)).toThrow(
    "Rate rejection API requires KV",
  );
  expect(() =>
    createHandler({
      ...options,
      adapters: { ...adapters, kv: new MemoryKV() },
    }),
  ).not.toThrow();
  expect(() =>
    createHandler({ ...options, rateRejection: undefined }),
  ).not.toThrow();
});

/** Run one ingest claim of three events through a grouped consumer-only handler. */
async function groupedConsumerRun(
  rateRejection: import("@moriyoshi/errtraq-core").RateRejectionConfig,
  options: { withStore: boolean; issueEvents?: number },
) {
  const clock = new FakeClock();
  const store = new MemoryActiveStore();
  const kv = new MemoryKV(clock);
  const blobs = new MemoryBlobStore();
  const { project } = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "web",
  });
  if (options.issueEvents)
    await store.projects.put({
      ...project,
      rateLimits: { issueEvents: options.issueEvents },
    });
  const read = vi.spyOn(store.projects, "get");
  const write = vi.spyOn(store, "recordEvent");
  const sent: Message[] = [];
  const memory = new MemoryQueue();
  const text = `{}\n${[1, 2, 3]
    .map(
      (n) =>
        `{"type":"event"}\n${JSON.stringify({ event_id: n.toString(16).padStart(32, "0"), message: "x" })}\n`,
    )
    .join("")}`;
  const bytes = new TextEncoder().encode(text);
  await blobs.put("envelopes/one", bytes, { size: bytes.length });
  const queue = {
    ...memory,
    capabilities: memory.capabilities,
    producer: {
      send: async (_topic: string, messages: Message[]) => {
        sent.push(...messages);
      },
    },
    push: {
      handle: async (
        _event: unknown,
        handler: import("@moriyoshi/errtraq-core").BatchHandler,
      ) => {
        await handler([
          {
            id: "d1",
            topic: "ingest",
            attempt: 1,
            message: {
              key: "1".padStart(32, "0"),
              body: {
                projectId: project.id,
                blobKey: "envelopes/one",
                receivedAt: clock.now(),
              },
            },
          },
        ]);
        return {};
      },
    },
  } as unknown as import("@moriyoshi/errtraq-core").Queue;
  const handler = createHandler({
    roles: ["consumer"],
    recordMode: "grouped",
    http: [],
    rateRejection,
    adapters: {
      ...(options.withStore ? { store } : {}),
      blob: blobs,
      queue,
      kv,
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  await handler({ Records: [] });
  return { sent, read, write };
}

it("gives the grouped consumer project reads only, and only for a per-issue limit", async () => {
  const issue = { issueRateLimit: { events: 3, windowSec: 60 } };
  // A project override tightens the per-issue limit; the consumer never writes the store.
  const tight = await groupedConsumerRun(issue, {
    withStore: true,
    issueEvents: 1,
  });
  expect(tight.sent).toHaveLength(1);
  expect(tight.read).toHaveBeenCalledTimes(1);
  expect(tight.write).not.toHaveBeenCalled();
  const loose = await groupedConsumerRun(issue, { withStore: true });
  expect(loose.sent).toHaveLength(3);
  // Without the per-issue limit the consumer receives no store access and reads no project.
  const capOnly = await groupedConsumerRun(
    { newIssueCap: { issues: 5, windowSec: 60 } },
    { withStore: true, issueEvents: 1 },
  );
  expect(capOnly.sent).toHaveLength(3);
  expect(capOnly.read).not.toHaveBeenCalled();
  // A missing grant must not silently ignore project overrides.
  await expect(groupedConsumerRun(issue, { withStore: false })).rejects.toThrow(
    "project read access",
  );
});

it("hosts the archive worker, the planner and housekeeping on the archive role (D6)", async () => {
  const memory = new MemoryQueue();
  const store = new MemoryActiveStore();
  const archive = new MemoryArchiveStore();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const send = vi.spyOn(memory.producer, "send");
  const push = vi.fn(
    async (
      _event: unknown,
      handler: import("@moriyoshi/errtraq-core").BatchHandler,
    ) =>
      handler([
        {
          id: "a",
          topic: "archive.project",
          attempt: 1,
          // An unknown project is acknowledged by the worker without touching the archive.
          message: { key: "k", body: { projectId: "404" } },
        },
        {
          id: "b",
          topic: "ingest",
          attempt: 1,
          message: { key: "i", body: {} },
        },
      ]),
  );
  const handler = createHandler({
    roles: ["archive"],
    http: [],
    adapters: {
      store,
      blob: new MemoryBlobStore(),
      queue: { ...memory, producer: memory.producer, push: { handle: push } },
      archive,
    },
    archiveRetentionDays: 365,
    archiveInvocationTimeoutMs: 300_000,
    logger,
  });
  // The archive role takes archive.project and never the ingest topic.
  expect(await handler({ Records: [] })).toEqual(
    expect.arrayContaining([
      { deliveryId: "a", action: "ack" },
      { deliveryId: "b", action: "retry" },
    ]),
  );
  await store.projects.putOrg({ id: "o" as never, slug: "o", name: "o" });
  await store.projects.put({
    id: "1" as never,
    orgId: "o" as never,
    slug: "p",
    name: "p",
    retentionDays: 30,
  });
  await handler({ job: "archive-planner" });
  expect(send).toHaveBeenCalledWith("archive.project", [
    expect.objectContaining({ body: { projectId: "1" } }),
  ]);
  // Housekeeping runs from the retention job on this role.
  await handler({ job: "retention" });
  expect(logger.warn).not.toHaveBeenCalledWith("Cron job not implemented", {
    job: "retention",
  });
  // Jobs of the cron role are not hosted here.
  await expect(handler({ job: "staged-recovery" })).rejects.toThrow(
    "Unknown or missing cron job: staged-recovery",
  );
  expect(logger.error).toHaveBeenCalledWith("Unknown or missing cron job", {
    job: "staged-recovery",
  });
  await expect(handler("invalid")).rejects.toThrow(
    "Unknown or missing cron job",
  );
});

it("requires the archive adapters for the archive role and gives the API the archive for federation", () => {
  expect(() =>
    createHandler({
      roles: ["archive"],
      http: [],
      adapters: { store: new MemoryActiveStore() },
    }),
  ).toThrow("Archive adapters are missing");
  expect(() =>
    createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        archive: new MemoryArchiveStore(),
      },
    }),
  ).not.toThrow();
});

it("builds DSNs from the operator-supplied ingest URL and adds no CORS headers itself", async () => {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const boot = await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "web",
  });
  const ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
  const request = (
    handler: (event: unknown) => Promise<unknown>,
    headers: Record<string, string>,
  ) =>
    handler({
      version: "2.0",
      routeKey: "$default",
      rawPath: "/api/0/projects/org/web/keys/",
      rawQueryString: "",
      headers: { host: "api.example.test", ...headers },
      body: null,
      isBase64Encoded: false,
      requestContext: {
        http: {
          method: "GET",
          path: "/api/0/projects/org/web/keys/",
          protocol: "HTTP/1.1",
          sourceIp: "127.0.0.1",
          userAgent: "test",
        },
        domainName: "api.example.test",
        requestId: "test",
        stage: "$default",
        time: "",
        timeEpoch: 0,
        accountId: "",
        apiId: "",
      },
    }) as Promise<{ statusCode: number; body: string; headers: object }>;
  const make = (ingestUrl?: string) =>
    createHandler({
      roles: ["api"],
      http: ["api"],
      ...(ingestUrl ? { ingestUrl } : {}),
      auth: ta.settings,
      adapters: { store, blob: new MemoryBlobStore() },
    });
  const headers = {
    ...(await ta.headers("org", ["event:read"])),
    origin: "https://ui.test",
  };
  const withUrl = await request(make("https://ingest.example.test/"), headers);
  expect(withUrl.statusCode).toBe(200);
  expect(JSON.parse(withUrl.body)[0].dsn.public).toBe(
    `https://${boot.key.publicKey}@ingest.example.test/${boot.project.id}`,
  );
  // The function URL's CORS block carries the browser policy; the app must not duplicate it.
  expect(withUrl.headers).not.toHaveProperty("access-control-allow-origin");
  const without = await request(make(), headers);
  expect(JSON.parse(without.body)[0]).not.toHaveProperty("dsn");
});
it("validates the delivered public ingest URL", () => {
  expect(lambdaIngestUrl(undefined)).toBeUndefined();
  expect(lambdaIngestUrl("")).toBeUndefined();
  expect(lambdaIngestUrl("https://ingest.example.test")).toBe(
    "https://ingest.example.test",
  );
  for (const invalid of ["ingest.example.test", "ftp://x.test", "https://"])
    expect(() => lambdaIngestUrl(invalid)).toThrow("Invalid public ingest URL");
});

it("serves UI files through function URL events with gzip and binary encoding", async () => {
  const files: Record<string, Uint8Array<ArrayBuffer>> = {
    "index.html": new TextEncoder().encode(`<html>${"x".repeat(1500)}</html>`),
    "assets/logo.png": new Uint8Array([0, 255, 1, 128]),
  };
  const ui = createUiHandler({
    read: async (path, encoding) => {
      const data = files[path];
      if (!data) return undefined;
      const body =
        encoding === "br"
          ? brotliCompressSync(data)
          : encoding === "gzip"
            ? gzipSync(data)
            : data;
      return { body, size: body.length };
    },
  });
  const handler = createHandler({
    roles: ["api"],
    http: ["api"],
    adapters: { store: new MemoryActiveStore(), blob: new MemoryBlobStore() },
    ui,
  });
  const request = async (
    rawPath: string,
    headers: Record<string, string> = {},
  ) =>
    (await handler(functionUrlEvent({ method: "GET", rawPath, headers }))) as {
      statusCode: number;
      body: string;
      isBase64Encoded: boolean;
      headers: Record<string, string>;
    };
  for (const path of ["/", "/projects/example"]) {
    const result = await request(path, { accept: "text/html" });
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(true);
    expect(Buffer.from(result.body, "base64").toString()).toContain("<html>");
    expect(result.headers.etag).toBeTruthy();
    // Behind an ALB a cached page must be revalidated, so every load reaches the sign-in rule.
    expect(result.headers["cache-control"]).toBe("no-cache");
    expect(
      (
        await request(path, {
          accept: "text/html",
          "if-none-match": result.headers.etag ?? "",
        })
      ).statusCode,
    ).toBe(304);
  }
  const image = await request("/assets/logo.png");
  expect(image.isBase64Encoded).toBe(true);
  expect(Buffer.from(image.body, "base64")).toEqual(
    Buffer.from(files["assets/logo.png"] ?? []),
  );
  expect(image.headers["content-type"]).toBe("image/png");
  expect(image.headers["cache-control"]).toContain("immutable");
  const br = await request("/", { "accept-encoding": "br, gzip" });
  expect(br.isBase64Encoded).toBe(true);
  expect(br.headers["content-encoding"]).toBe("br");
  expect(
    brotliDecompressSync(Buffer.from(br.body, "base64")).toString(),
  ).toContain("<html>");
  const compressed = await request("/", { "accept-encoding": "gzip" });
  expect(compressed.isBase64Encoded).toBe(true);
  expect(compressed.headers["content-encoding"]).toBe("gzip");
  expect(
    gunzipSync(Buffer.from(compressed.body, "base64")).toString(),
  ).toContain("<html>");
  expect(
    (await request("/", { "accept-encoding": "gzip;q=0" })).headers[
      "content-encoding"
    ],
  ).toBeUndefined();
  expect(
    (await request("/api/0/unknown", { accept: "text/html" })).statusCode,
  ).not.toBe(200);
  expect(
    (await request("/%61pi/0/unknown", { accept: "text/html" })).statusCode,
  ).not.toBe(200);
  expect(
    (await request("/%2e%2e%2fsecret", { accept: "text/html" })).statusCode,
  ).not.toBe(200);
});

it("keeps API routes ahead of UI and never invokes the UI for write methods", async () => {
  const store = new MemoryActiveStore();
  // The Lambda API has no non-/api routes today. This inventory fails when one is added so
  // its precedence over the SPA fallback must be tested alongside that new route.
  const api = createApiApp({ store, clock: new FakeClock() });
  expect(
    api.routes
      .filter((route) => !/^\/api(?:\/|$)/.test(route.path))
      .map((route) => `${route.method} ${route.path}`),
  ).toEqual([]);
  const ui = vi.fn(async () => new Response("UI"));
  const handler = createHandler({
    roles: ["api"],
    http: ["api"],
    adapters: { store, blob: new MemoryBlobStore() },
    ui,
  });
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const response = (await handler(
      functionUrlEvent({
        method,
        rawPath: "/missing",
        headers: { accept: "text/html" },
      }),
    )) as { statusCode: number };
    expect(response.statusCode).toBe(404);
  }
  expect(ui).not.toHaveBeenCalled();
  const apiResponse = (await handler(
    functionUrlEvent({
      method: "GET",
      rawPath: "/api/0/organizations",
      headers: { accept: "text/html" },
    }),
  )) as { statusCode: number; body: string };
  expect(apiResponse.statusCode).toBe(401);
  expect(apiResponse.body).not.toBe("UI");
  expect(ui).not.toHaveBeenCalled();
});

it("bounds Lambda JSON response size for uncompressed text containing quotes", async () => {
  const body = new TextEncoder().encode('"'.repeat(3_500_000));
  const ui = createUiHandler({
    read: async (path) =>
      path === "index.html" ? { body, size: body.length } : undefined,
  });
  const handler = createHandler({
    roles: ["api"],
    http: ["api"],
    adapters: { store: new MemoryActiveStore(), blob: new MemoryBlobStore() },
    ui,
  });
  const result = (await handler(
    functionUrlEvent({ method: "GET", rawPath: "/" }),
  )) as {
    body: string;
    isBase64Encoded: boolean;
    headers: Record<string, string>;
  };
  expect(
    JSON.stringify({ body: '"'.repeat(3_500_000) }).length,
  ).toBeGreaterThan(6_000_000);
  expect(result.isBase64Encoded).toBe(true);
  expect(Buffer.from(result.body, "base64")).toEqual(Buffer.from(body));
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(6_000_000);
  expect(result.headers["x-errtraq-internal-ui"]).toBeUndefined();
}, 30000);

const SUBJECT_INDEX = {
  suppressionSecretId: "ERASURE_SECRET",
  peppers: [{ id: "p1", secretId: "PEPPER_1" }],
  writePepper: "p1",
};
const secretSource = { read: async (id: string) => `value-of-${id}` };

it("serves erasure-requests only when the stack has a subject index (M4k3)", async () => {
  const store = new MemoryActiveStore();
  const kv = new MemoryKV();
  const boot = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "web",
  });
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
  const post = (handler: (event: unknown) => Promise<unknown>) =>
    handler(
      functionUrlEvent({
        method: "POST",
        rawPath: "/api/0/projects/org/web/erasure-requests/",
        headers,
        body: JSON.stringify({ kind: "email", value: "pii@example.org" }),
      }),
    ) as Promise<{ statusCode: number; body: string }>;
  const adapters = { store, blob: new MemoryBlobStore(), kv };
  const plain = createHandler({
    roles: ["api"],
    http: ["api"],
    auth: ta.settings,
    adapters,
  });
  expect((await post(plain)).statusCode).toBe(501);
  const configured = createHandler({
    roles: ["api"],
    http: ["api"],
    auth: ta.settings,
    adapters,
    subjectIndex: SUBJECT_INDEX,
    secretSource,
  });
  const response = await post(configured);
  expect(response.statusCode).toBe(202);
  expect(JSON.parse(response.body)).toMatchObject({
    projectId: boot.project.id,
    state: "received",
  });
  expect(response.body).not.toContain("pii@example.org");
  // A function whose roles use the subject runtime cannot start without its adapters.
  expect(() =>
    createHandler({
      roles: ["api"],
      http: ["api"],
      adapters,
      subjectIndex: SUBJECT_INDEX,
    }),
  ).toThrow("subject index adapters or secret source");
});

it("runs the erasure worker on the cron role without an archive, and not where the adapters are absent", async () => {
  const store = new MemoryActiveStore();
  const kv = new MemoryKV();
  const blob = new MemoryBlobStore();
  const queue = new MemoryQueue();
  const boot = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "web",
  });
  const runtime = createSubjectRuntime({
    createIndex: createParquetSubjectIndex,
    config: SUBJECT_INDEX,
    secrets: secretSource,
    store,
    blobs: blob,
    kv,
    clock: { now: () => toTimestamp(new Date()) },
  });
  const request = await runtime.service.request(boot.project.id, {
    kind: "email",
    value: "pii@example.org",
  });
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const handler = createHandler({
    roles: ["cron"],
    http: [],
    adapters: { store, blob, kv, queue },
    subjectIndex: SUBJECT_INDEX,
    createSubjectIndex: createParquetSubjectIndex,
    secretSource,
    archiveInvocationTimeoutMs: 30_000,
    logger,
  });
  await handler({ job: "erasure-worker" });
  // The job did not log "not implemented": the worker ran and moved the ledger on.
  expect(logger.warn).not.toHaveBeenCalledWith("Cron job not implemented", {
    job: "erasure-worker",
  });
  const after = await runtime.service.get(boot.project.id, request.id);
  expect(after?.state).not.toBe("received");
  // A cron function without the subject-index secret source hosts no erasure worker: it logs.
  // (Every function holds the store, so the adapters alone no longer tell.)
  const bare = createHandler({
    roles: ["cron"],
    http: [],
    adapters: { store, blob, queue },
    subjectIndex: SUBJECT_INDEX,
    logger,
  });
  // A cron function of a stack with an archive does not host it either, secrets or not.
  const archived = createHandler({
    roles: ["cron"],
    http: [],
    stackArchive: true,
    adapters: { store, blob, queue },
    subjectIndex: SUBJECT_INDEX,
    createSubjectIndex: createParquetSubjectIndex,
    secretSource,
    logger,
  });
  await expect(archived({ job: "erasure-worker" })).rejects.toThrow(
    "Unknown or missing cron job: erasure-worker",
  );
  await bare({ job: "erasure-worker" });
  expect(logger.warn).toHaveBeenCalledWith("Cron job not implemented", {
    job: "erasure-worker",
  });
});

it("runs the erasure worker on the archive role with the archive's lease discipline", async () => {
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
    config: SUBJECT_INDEX,
    secrets: secretSource,
    store,
    blobs: blob,
    kv,
    clock: { now: () => toTimestamp(new Date()) },
  });
  const request = await runtime.service.request(boot.project.id, {
    kind: "email",
    value: "pii@example.org",
  });
  const handler = createHandler({
    roles: ["archive"],
    http: [],
    adapters: {
      store,
      blob,
      kv,
      queue: new MemoryQueue(),
      archive: new MemoryArchiveStore(),
    },
    subjectIndex: SUBJECT_INDEX,
    createSubjectIndex: createParquetSubjectIndex,
    secretSource,
  });
  await handler({ job: "erasure-worker" });
  const after = await runtime.service.get(boot.project.id, request.id);
  expect(after?.state).not.toBe("received");
});

it("requires the subject index factory on the roles that build the index and not on the others", () => {
  const adapters = {
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
    kv: new MemoryKV(),
    queue: new MemoryQueue(),
  };
  const base = {
    http: [],
    adapters,
    subjectIndex: SUBJECT_INDEX,
    secretSource,
  };
  for (const role of ["consumer", "archive", "cron"] as const)
    expect(() => createHandler({ ...base, roles: [role] })).toThrow(
      "The subject index factory is missing",
    );
  // The record role only reads the suppression list and the API only files requests: neither
  // needs the factory, so their bundles carry no Parquet code.
  expect(() => createHandler({ ...base, roles: ["record"] })).not.toThrow();
  expect(() =>
    createHandler({ ...base, roles: ["api"], http: ["api"] }),
  ).not.toThrow();
});

it("runs the full sweep and the index maintenance from retention without an archive, and the housekeeping with one", async () => {
  const logger = () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  });
  const maintenance = "Subject index maintenance finished";
  const housekeeping = "Archive housekeeping finished";
  const logged = (log: ReturnType<typeof logger>, message: string) =>
    log.info.mock.calls.some((call) => call[0] === message);
  // The scenario's five expired events are old against the wall clock the handler runs on.
  const s = await scenario(async () => new MemoryActiveStore());
  const common = {
    http: [],
    subjectIndex: SUBJECT_INDEX,
    createSubjectIndex: createParquetSubjectIndex,
    secretSource,
    archiveInvocationTimeoutMs: 30_000,
  };
  const adapters = {
    store: s.store,
    blob: s.blobs,
    kv: new MemoryKV(),
    queue: new MemoryQueue(),
  };
  const cronLog = logger();
  const cron = createHandler({
    ...common,
    roles: ["cron"],
    adapters,
    logger: cronLog,
  });
  const statsSweep = vi.spyOn(
    s.store.stats as object as { deleteBefore: () => unknown },
    "deleteBefore",
  );
  await cron({ job: "retention" });
  expect(logged(cronLog, maintenance)).toBe(true);
  expect(logged(cronLog, housekeeping)).toBe(false);
  // The archive-less cron function sweeps too: expired events and their overflow blobs go, and
  // the statistics buckets expire.
  expect(await s.activeOldIds()).toEqual([]);
  expect(await s.blobs.head("payloads/1/old2")).toBeNull();
  expect(statsSweep).toHaveBeenCalled();
  const archiveLog = logger();
  const archive = createHandler({
    ...common,
    roles: ["archive"],
    adapters: { ...adapters, archive: new MemoryArchiveStore() },
    logger: archiveLog,
  });
  await archive({ job: "retention" });
  expect(logged(archiveLog, maintenance)).toBe(true);
  expect(logged(archiveLog, housekeeping)).toBe(true);
});

it("does not run retention on the cron function of an archive stack", async () => {
  const s = await scenario(async () => new MemoryActiveStore());
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cron = createHandler({
    http: [],
    roles: ["cron"],
    stackArchive: true,
    adapters: { store: s.store, blob: s.blobs, queue: new MemoryQueue() },
    logger: log,
  });
  await expect(cron({ job: "retention" })).rejects.toThrow(
    "Unknown or missing cron job: retention",
  );
  expect(log.error).toHaveBeenCalledWith("Unknown or missing cron job", {
    job: "retention",
  });
  expect(await s.activeOldIds()).toHaveLength(5);
});

it("runs the event sweep from retention on a cron function without a subject index", async () => {
  const s = await scenario(async () => new MemoryActiveStore());
  const cron = createHandler({
    http: [],
    roles: ["cron"],
    adapters: { store: s.store, blob: s.blobs, queue: new MemoryQueue() },
  });
  await cron({ job: "retention" });
  expect(await s.activeOldIds()).toEqual([]);
  expect(await s.blobs.head("payloads/1/old2")).toBeNull();
});

it("serves the release surface and whoami from the release function and nothing else (R2b)", async () => {
  const store = new MemoryActiveStore();
  const blob = new MemoryBlobStore();
  await bootstrapProject({
    store,
    kv: new MemoryKV(new FakeClock()),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "web",
  });
  const ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
  const headers = await ta.headers("org", ["release:write", "event:read"]);
  const send = async (
    handler: (event: unknown) => Promise<unknown>,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    (await handler(
      functionUrlEvent({
        method,
        rawPath: path,
        headers: { ...headers, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )) as { statusCode: number; body: string };
  const release = createHandler({
    roles: ["release"],
    http: ["release"],
    auth: ta.settings,
    adapters: { store, blob },
  });
  expect((await send(release, "GET", "/api/0/")).statusCode).toBe(200);
  // No ingest, no UI and no other API route answers on this origin.
  expect(
    (await send(release, "GET", "/api/0/projects/org/web/keys/")).statusCode,
  ).toBe(404);
  expect((await send(release, "POST", "/api/1/envelope/", {})).statusCode).toBe(
    404,
  );
  const created = await send(
    release,
    "POST",
    "/api/0/organizations/org/releases/",
    { version: "1.0.0", projects: ["web"] },
  );
  expect(created.statusCode).toBe(201);
  // A function without the role in `http` never mounts the surface.
  expect(() =>
    createHandler({ roles: ["release"], http: ["release"], adapters: {} }),
  ).toThrow("Release adapters are missing");
  // The API names the release origin for writes and keeps the reads.
  const api = createHandler({
    roles: ["api"],
    http: ["api"],
    releaseUrl: "https://release.example.test",
    auth: ta.settings,
    adapters: { store, blob },
  });
  const refused = await send(
    api,
    "POST",
    "/api/0/organizations/org/releases/",
    {
      version: "1.0.1",
      projects: ["web"],
    },
  );
  expect(refused.statusCode).toBe(404);
  expect(refused.body).toContain("https://release.example.test");
  expect(
    (await send(api, "GET", "/api/0/organizations/org/releases/")).statusCode,
  ).toBe(200);
  // Without the setting the API serves the surface itself.
  const plain = createHandler({
    roles: ["api"],
    http: ["api"],
    auth: ta.settings,
    adapters: { store, blob },
  });
  expect(
    (
      await send(plain, "POST", "/api/0/organizations/org/releases/", {
        version: "1.0.2",
        projects: ["web"],
      })
    ).statusCode,
  ).toBe(201);
});
it("validates the delivered release origin", () => {
  expect(lambdaReleaseUrl(undefined)).toBeUndefined();
  expect(lambdaReleaseUrl("")).toBeUndefined();
  expect(lambdaReleaseUrl("https://release.example.test")).toBe(
    "https://release.example.test",
  );
  for (const invalid of ["release.example.test", "https://x.test/path"])
    expect(() => lambdaReleaseUrl(invalid)).toThrow();
});
