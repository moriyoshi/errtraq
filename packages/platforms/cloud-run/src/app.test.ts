import {
  bootstrapProject,
  createParquetSubjectIndex,
  createSubjectRuntime,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { PubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/runtime";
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
  cloudRunRateLimit,
  createHandler,
  retryableInitialization,
} from "./app.js";
import { createOidcVerifier } from "./auth.js";

const project = "example-project";
const subscription = `projects/${project}/subscriptions/stack-shared`;
const eventId = "0123456789abcdef0123456789abcdef";
/** A push body as Pub/Sub sends it: a claim check whose staged envelope is not in the blob store. */
const pushBody = (extra: Record<string, unknown> = {}, sub = subscription) => ({
  message: {
    data: btoa(
      JSON.stringify({
        key: eventId,
        body: {
          projectId: "1",
          blobKey: "envelopes/1/missing",
          receivedAt: "2026-11-26T00:00:00.000Z",
        },
      }),
    ),
    attributes: { "errtraq-topic": "ingest" },
    messageId: "m-1",
    publishTime: "2026-11-26T00:00:00Z",
  },
  subscription: sub,
  ...extra,
});
const push = (body: unknown, token: string | null = "good") =>
  new Request("https://service.test/_errtraq/push/shared", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
const verify = createOidcVerifier({
  audience: "errtraq-push",
  email: "push@example-project.iam.gserviceaccount.com",
  requireEmail: true,
  verify: async (token) => {
    if (token !== "good") {
      const { GcpTokenVerificationError } = await import(
        "@moriyoshi/errtraq-gcp-auth"
      );
      throw new GcpTokenVerificationError("Invalid ID token signature");
    }
    return {} as never;
  },
});
function consumerHandler(
  overrides: Partial<Parameters<typeof createHandler>[0]> = {},
) {
  const queue = new PubsubQueue({
    projectId: project,
    region: "europe-west1",
    bindings: { SHARED: `projects/${project}/topics/stack-shared` },
    topics: { ingest: { physical: "shared", producerBinding: "SHARED" } },
    consumers: [
      { physical: "shared", eventSource: subscription, topics: ["ingest"] },
    ],
    accessToken: async () => "t",
    verifyPush: async (request) => verify(request.headers as never),
  });
  return createHandler({
    roles: ["consumer"],
    http: [],
    queuePhysicals: ["shared"],
    adapters: {
      store: projectStore(),
      blob: new MemoryBlobStore(),
      kv: new MemoryKV(),
      queue,
    },
    ...overrides,
  });
}
/** The consumer drops an event of a project with no row, so the claim's project exists. */
function projectStore() {
  const store = new MemoryActiveStore();
  void store.projects.put({
    id: "1" as never,
    orgId: "org" as never,
    slug: "p",
    name: "p",
    retentionDays: 30,
  });
  return store;
}
describe("Pub/Sub push route", () => {
  it("rejects a push without a valid OIDC token before decoding it", async () => {
    const handler = consumerHandler();
    expect((await handler(push(pushBody(), null))).status).toBe(401);
    expect((await handler(push(pushBody(), "forged"))).status).toBe(401);
  });
  it("nacks a missing claim until the delivery attempt reaches the floor, then acks", async () => {
    const handler = consumerHandler();
    expect((await handler(push(pushBody({ deliveryAttempt: 1 })))).status).toBe(
      503,
    );
    expect((await handler(push(pushBody({ deliveryAttempt: 5 })))).status).toBe(
      204,
    );
  });
  it("answers 400 for a subscription this function does not consume", async () => {
    const handler = consumerHandler();
    const other = `projects/${project}/subscriptions/other`;
    expect((await handler(push(pushBody({}, other)))).status).toBe(400);
  });
  it("answers 404 for a physical queue the function does not serve", async () => {
    const handler = consumerHandler();
    const response = await handler(
      new Request("https://service.test/_errtraq/push/other", {
        method: "POST",
        headers: { authorization: "Bearer good" },
        body: JSON.stringify(pushBody()),
      }),
    );
    expect(response.status).toBe(404);
  });
  it("does not expose the push route on a function without a consumer role", async () => {
    const handler = consumerHandler({ roles: ["cron"] });
    expect((await handler(push(pushBody()))).status).toBe(404);
  });
});
describe("the archive role (M7g2b)", () => {
  const archivePush = (body: unknown) =>
    new Request("https://service.test/_errtraq/push/archive_project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer good",
      },
      body: JSON.stringify(body),
    });
  const archiveSubscription = `projects/${project}/subscriptions/stack-archive_project`;
  const archivePushBody = (body: unknown) => ({
    message: {
      data: btoa(JSON.stringify({ key: "k", body })),
      attributes: { "errtraq-topic": "archive.project" },
      messageId: "m-1",
      publishTime: "2026-11-26T00:00:00Z",
    },
    subscription: archiveSubscription,
  });
  const make = (
    roles: ("archive" | "cron")[],
    overrides: Partial<Parameters<typeof createHandler>[0]> = {},
  ) => {
    const queue = new PubsubQueue({
      projectId: project,
      region: "europe-west1",
      bindings: {
        ARCHIVE_PROJECT: `projects/${project}/topics/stack-archive_project`,
      },
      topics: {
        "archive.project": {
          physical: "archive_project",
          producerBinding: "ARCHIVE_PROJECT",
        },
      },
      consumers: [
        {
          physical: "archive_project",
          eventSource: archiveSubscription,
          topics: ["archive.project"],
        },
      ],
      accessToken: async () => "t",
      verifyPush: async (request) => verify(request.headers as never),
    });
    return createHandler({
      roles,
      http: [],
      stackArchive: true,
      queuePhysicals: ["archive_project"],
      verifyCron: async (headers) =>
        headers.get("authorization") === "Bearer good",
      invocationTimeoutMs: 100_000,
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        kv: new MemoryKV(),
        queue,
        archive: new MemoryArchiveStore(),
      },
      ...overrides,
    });
  };
  const cron = (job: string) =>
    new Request(`https://service.test/_errtraq/cron/${job}`, {
      method: "POST",
      headers: { authorization: "Bearer good" },
    });
  it("serves the archive.project push route and acknowledges an invalid message without running anything", async () => {
    const handler = make(["archive"]);
    expect(
      (await handler(archivePush(archivePushBody({ projectId: "not-an-id" }))))
        .status,
    ).toBe(204);
  });
  it("retries an archive delivery on a function that does not host the archive worker", async () => {
    const handler = make(["cron"]);
    // The cron role has no queue worker here, so the route does not exist.
    expect(
      (await handler(archivePush(archivePushBody({ projectId: "1" })))).status,
    ).toBe(404);
  });
  it("hosts the planner, retention and housekeeping jobs on the archive role and the sweeps on the cron role, in a stack with an archive", async () => {
    const archiveFn = vi.fn(async () => {});
    const hosted = make(["archive"], { cronHandler: archiveFn });
    expect((await hosted(cron("archive-planner"))).status).toBe(204);
    expect((await hosted(cron("retention"))).status).toBe(204);
    // The archive role does not host the function-platform sweeps.
    expect((await hosted(cron("staged-recovery"))).status).toBe(404);
    const cronFn = vi.fn(async () => {});
    const sweeps = make(["cron"], { cronHandler: cronFn });
    expect((await sweeps(cron("staged-recovery"))).status).toBe(204);
    expect((await sweeps(cron("bundle-cleanup"))).status).toBe(204);
    expect((await sweeps(cron("archive-planner"))).status).toBe(404);
    expect((await sweeps(cron("retention"))).status).toBe(404);
    expect(archiveFn.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      "archive-planner",
      "retention",
    ]);
  });
  it("runs the planner and housekeeping end to end over the archive adapters", async () => {
    const handler = make(["archive"]);
    expect((await handler(cron("archive-planner"))).status).toBe(204);
    expect((await handler(cron("retention"))).status).toBe(204);
  });
});
describe("Cloud Scheduler route", () => {
  const cron = (job: string, token = "good") =>
    new Request(`https://service.test/_errtraq/cron/${job}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
  const make = (cronHandler = vi.fn(async () => {}), allowed = true) => ({
    cronHandler,
    handler: createHandler({
      roles: ["cron"],
      http: [],
      verifyCron: async (headers) =>
        allowed && headers.get("authorization") === "Bearer good",
      cronHandler,
      adapters: {},
    }),
  });
  it("runs a hosted job for an authenticated scheduler call", async () => {
    const { handler, cronHandler } = make();
    expect((await handler(cron("staged-recovery"))).status).toBe(204);
    expect(cronHandler).toHaveBeenCalledWith(
      "staged-recovery",
      expect.stringMatching(/^\d{4}-/),
    );
  });
  it("rejects unauthenticated calls and unknown jobs without running anything", async () => {
    const { handler, cronHandler } = make();
    expect((await handler(cron("staged-recovery", "forged"))).status).toBe(401);
    expect((await handler(cron("no-such-job"))).status).toBe(404);
    // Jobs of the archive role are not hosted here.
    expect((await handler(cron("archive-planner"))).status).toBe(404);
    expect(cronHandler).not.toHaveBeenCalled();
    const closed = make(undefined, false);
    expect((await closed.handler(cron("staged-recovery"))).status).toBe(401);
  });
  it("answers 500 when the job fails so Scheduler retries", async () => {
    const { handler } = make(
      vi.fn(async () => {
        throw new Error("boom with details");
      }),
    );
    const response = await handler(cron("bundle-cleanup"));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });
});
describe("other routes", () => {
  it("serves health and the public Sentry-compatible routes without internal auth", async () => {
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
    const health = await handler(
      new Request("https://service.test/_errtraq/health"),
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    const envelope = await handler(
      new Request("https://service.test/api/1/envelope/", { method: "POST" }),
    );
    expect(envelope.status).toBe(401);
    // Internal routes are absent where the role is not hosted.
    expect(
      (
        await handler(
          new Request("https://service.test/_errtraq/bootstrap", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(404);
  });
  it("gates the bootstrap route behind the operator verifier", async () => {
    const bootstrap = vi.fn(async () => ({ ok: true }));
    const handler = createHandler({
      roles: ["bootstrap"],
      http: [],
      adapters: {},
      bootstrap,
      verifyOperator: async (headers) =>
        headers.get("authorization") === "Bearer operator",
    });
    const call = (token?: string, body = "{}") =>
      handler(
        new Request("https://service.test/_errtraq/bootstrap", {
          method: "POST",
          headers: token ? { authorization: `Bearer ${token}` } : {},
          body,
        }),
      );
    expect((await call()).status).toBe(401);
    expect((await call("forged")).status).toBe(401);
    expect((await call("operator", "not json")).status).toBe(400);
    expect(bootstrap).not.toHaveBeenCalled();
    const ok = await call("operator", '{"version":1}');
    expect(ok.status).toBe(200);
    expect(bootstrap).toHaveBeenCalledWith({ version: 1 });
  });
  it("fails closed when the archive role lacks its adapters", () => {
    expect(() =>
      createHandler({ roles: ["archive"], http: [], adapters: {} }),
    ).toThrow("Archive adapters are missing");
  });
  it("fails closed when HTTP adapters are missing", () => {
    expect(() =>
      createHandler({ roles: ["ingest"], http: ["ingest"], adapters: {} }),
    ).toThrow("Ingest adapters are missing");
  });
  it("parses the delivered rate limit and retries a failed initialization", async () => {
    expect(cloudRunRateLimit(undefined)).toBeUndefined();
    expect(cloudRunRateLimit("disabled")).toBeNull();
    expect(cloudRunRateLimit("30")).toBe(30);
    expect(() => cloudRunRateLimit("0")).toThrow();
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
    const post = (handler: (request: Request) => Promise<Response>) =>
      handler(
        new Request(
          "https://service.test/api/0/projects/org/web/erasure-requests/",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ kind: "email", value: "pii@example.org" }),
          },
        ),
      );
    const adapters = { store, blob, kv };
    const options = {
      roles: ["api" as const],
      http: ["api" as const],
      auth: ta.settings,
      adapters,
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
    const cron = (job: string) =>
      new Request(`https://service.test/_errtraq/cron/${job}`, {
        method: "POST",
        headers: { authorization: "Bearer good" },
      });
    const verifyCron = async () => true;
    const without = createHandler({
      roles: ["cron"],
      http: [],
      verifyCron,
      adapters: { store, blob, queue: new MemoryQueue() },
      subjectIndex,
    });
    // Without the secret source the function cannot build the subject runtime, and since every
    // function holds the store (and its KV facet) the adapters alone no longer tell.
    expect((await without(cron("erasure-worker"))).status).toBe(404);
    // The housekeeping job (`retention`) is hosted on every cron role: the full sweep without an
    // archive, with or without a subject index.
    expect((await without(cron("retention"))).status).toBe(204);
    const hosted = createHandler({
      roles: ["cron"],
      http: [],
      verifyCron,
      invocationTimeoutMs: 30_000,
      adapters: { store, blob, kv, queue: new MemoryQueue() },
      subjectIndex,
      createSubjectIndex: createParquetSubjectIndex,
      secretSource,
    });
    expect((await hosted(cron("erasure-worker"))).status).toBe(204);
    expect((await hosted(cron("retention"))).status).toBe(204);
    const after = await runtime.service.get(boot.project.id, request.id);
    expect(after?.state).not.toBe("received");
    // A stack without the section never hosts it.
    const plain = createHandler({
      roles: ["cron"],
      http: [],
      verifyCron,
      adapters: { store, blob, kv, queue: new MemoryQueue() },
    });
    expect((await plain(cron("erasure-worker"))).status).toBe(404);
    expect((await plain(cron("retention"))).status).toBe(204);
  });
  it("does not host retention on the cron service of an archive stack", async () => {
    const s = await scenario(async () => new MemoryActiveStore());
    const response = await createHandler({
      roles: ["cron"],
      stackArchive: true,
      http: [],
      verifyCron: async () => true,
      clock: s.clock,
      adapters: { store: s.store, blob: s.blobs, queue: new MemoryQueue() },
    })(
      new Request("https://service.test/_errtraq/cron/retention", {
        method: "POST",
        headers: { authorization: "Bearer good" },
      }),
    );
    expect(response.status).toBe(404);
    expect(await s.activeOldIds()).toHaveLength(5);
  });
  it("sweeps expired events, their overflow blobs and statistics from retention without an archive", async () => {
    const s = await scenario(async () => new MemoryActiveStore());
    const statsSweep = vi.spyOn(
      s.store.stats as object as { deleteBefore: () => unknown },
      "deleteBefore",
    );
    const handler = createHandler({
      roles: ["cron"],
      http: [],
      verifyCron: async () => true,
      clock: s.clock,
      adapters: { store: s.store, blob: s.blobs, queue: new MemoryQueue() },
    });
    const response = await handler(
      new Request("https://service.test/_errtraq/cron/retention", {
        method: "POST",
        headers: { authorization: "Bearer good" },
      }),
    );
    expect(response.status).toBe(204);
    expect(await s.activeOldIds()).toEqual([]);
    expect(await s.blobs.head("payloads/1/old2")).toBeNull();
    for (const e of s.fixture.recent)
      expect(await s.store.events.get(e.projectId, e.eventId)).not.toBeNull();
    expect(statsSweep).toHaveBeenCalled();
  });
});

describe("release role (R2b)", () => {
  it("serves the release surface and whoami from the release service and nothing else", async () => {
    const store = new MemoryActiveStore();
    const blob = new MemoryBlobStore();
    await bootstrapProject({
      store,
      kv: new MemoryKV(),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "web",
    });
    const ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
    const headers = {
      ...(await ta.headers("org", ["release:write", "event:read"])),
      "content-type": "application/json",
    };
    const send = (
      handler: (request: Request) => Promise<Response>,
      method: string,
      path: string,
      body?: unknown,
    ) =>
      handler(
        new Request(`https://service.test${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const release = createHandler({
      roles: ["release"],
      http: ["release"],
      auth: ta.settings,
      adapters: { store, blob },
    });
    expect((await send(release, "GET", "/api/0/")).status).toBe(200);
    // No ingest, no UI and no other API route answers on this origin.
    expect(
      (await send(release, "GET", "/api/0/projects/org/web/keys/")).status,
    ).toBe(404);
    expect((await send(release, "POST", "/api/1/envelope/", {})).status).toBe(
      404,
    );
    expect(
      (
        await send(release, "POST", "/api/0/organizations/org/releases/", {
          version: "1.0.0",
          projects: ["web"],
        })
      ).status,
    ).toBe(201);
    expect(() =>
      createHandler({ roles: ["release"], http: ["release"], adapters: {} }),
    ).toThrow("Release adapters are missing");
    // The API names the release origin for writes and keeps the reads.
    const apiOptions = {
      roles: ["api" as const],
      http: ["api" as const],
      auth: ta.settings,
      adapters: { store, blob },
    };
    const api = createHandler({
      ...apiOptions,
      releaseUrl: "https://release.example.test",
    });
    const refused = await send(
      api,
      "POST",
      "/api/0/organizations/org/releases/",
      { version: "1.0.1", projects: ["web"] },
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("https://release.example.test");
    expect(
      (await send(api, "GET", "/api/0/organizations/org/releases/")).status,
    ).toBe(200);
    // The stack deploys the role but no URL is known: still refused.
    const unnamed = createHandler({ ...apiOptions, releaseElsewhere: true });
    expect(
      (
        await send(unnamed, "POST", "/api/0/organizations/org/releases/", {
          version: "1.0.2",
          projects: ["web"],
        })
      ).status,
    ).toBe(403);
    // Without the role the API serves the surface itself.
    const plain = createHandler(apiOptions);
    expect(
      (
        await send(plain, "POST", "/api/0/organizations/org/releases/", {
          version: "1.0.3",
          projects: ["web"],
        })
      ).status,
    ).toBe(201);
  });
});
