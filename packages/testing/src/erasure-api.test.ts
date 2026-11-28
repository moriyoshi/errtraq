import {
  bootstrapProject,
  ErasureService,
  ErasureSuppression,
  ErasureWorker,
  type EventId,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore, MemoryKV } from "./memory-other.js";
import {
  IdentitySubjectReducer,
  MemorySubjectIndex,
} from "./memory-subject.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

const base = "/api/0/projects/org/project/erasure-requests/";
const ALL = ["event:read", "event:write", "erasure:read", "erasure:write"];

async function setup() {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const boot = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const ta = await createTestAuth();
  const suppression = new ErasureSuppression(
    kv,
    "secret",
    new IdentitySubjectReducer(),
  );
  const erasure = new ErasureService({
    meta: store.meta,
    suppression,
    reducer: new IdentitySubjectReducer(new Set(["username" as const])),
    kv,
    clock,
  });
  const app = createApiApp({
    store,
    clock,
    blobs: new MemoryBlobStore(),
    kv,
    auth: ta.settings,
    erasure,
  });
  return {
    store,
    clock,
    kv,
    boot,
    app,
    erasure,
    suppression,
    ta,
    admin: await ta.headers("org", ALL),
    plain: await ta.headers("org", ["event:read", "event:write"]),
    reader: await ta.headers("org", [
      "event:read",
      "event:write",
      "erasure:read",
    ]),
  };
}
const post = (
  c: Awaited<ReturnType<typeof setup>>,
  body: unknown,
  headers: object = c.admin,
  path = base,
) =>
  c.app.request(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("erasure-requests API (M4j)", () => {
  it("creates a request, suppresses the subject at once and shows the kind only", async () => {
    const c = await setup();
    const response = await post(c, { kind: "email", value: "pii@example.org" });
    expect(response.status).toBe(202);
    const created = await response.json();
    expect(created).toMatchObject({
      projectId: c.boot.project.id,
      state: "received",
      selector: { kind: "email" },
    });
    expect(JSON.stringify(created)).not.toContain("pii@example.org");
    expect(
      await c.suppression.matches({
        projectId: c.boot.project.id,
        eventId: "x" as EventId,
        receivedAt: c.clock.now(),
        user: { email: "pii@example.org" },
      }),
    ).toBe(true);
    const got = await c.app.request(`${base}${created.id}`, {
      headers: c.admin,
    });
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(created);
    const list = await c.app.request(`${base}?state=received`, {
      headers: c.admin,
    });
    expect(await list.json()).toEqual([created]);
    expect(
      await (
        await c.app.request(`${base}?state=done`, { headers: c.admin })
      ).json(),
    ).toEqual([]);
    expect(
      (await c.app.request(`${base}?state=bogus`, { headers: c.admin })).status,
    ).toBe(400);
  });

  it("shows an event-id selector as a count and a finished request as a hash", async () => {
    const c = await setup();
    const created = await (
      await post(c, { kind: "eventIds", eventIds: ["a", "b", "a"] })
    ).json();
    expect(created.selector).toEqual({ kind: "eventIds", count: 2 });
    const worker = new ErasureWorker({
      store: c.store,
      blobs: new MemoryBlobStore(),
      reducer: new IdentitySubjectReducer(),
      index: new MemorySubjectIndex(c.store),
      suppression: c.suppression,
      kv: c.kv,
      queue: { capabilities: { retentionSec: 1 } },
      logger: { info() {}, warn() {}, error() {} },
      clock: c.clock,
      drainMarginSec: 0,
    });
    await worker.run();
    c.clock.advance(2000);
    await worker.run();
    const done = await (
      await c.app.request(`${base}${created.id}`, { headers: c.admin })
    ).json();
    expect(done).toMatchObject({ state: "done" });
    expect(done.selectorHash).toMatch(/^[0-9a-f]{64}$/);
    expect(done).not.toHaveProperty("selector");
  });

  it("requires the erasure scopes on top of the event scopes", async () => {
    const c = await setup();
    expect(
      (await post(c, { kind: "email", value: "a@b" }, c.plain)).status,
    ).toBe(403);
    expect(
      (await post(c, { kind: "email", value: "a@b" }, c.reader)).status,
    ).toBe(403);
    expect((await c.app.request(base, { headers: c.plain })).status).toBe(403);
    expect((await c.app.request(base, { headers: c.reader })).status).toBe(200);
    const created = await (
      await post(c, { kind: "email", value: "a@b" })
    ).json();
    expect(
      (await c.app.request(`${base}${created.id}`, { headers: c.plain }))
        .status,
    ).toBe(403);
    expect(
      (await post(c, "", c.reader, `${base}${created.id}/confirm-drain`))
        .status,
    ).toBe(403);
    expect((await c.app.request(base)).status).toBe(401);
    // Nothing was suppressed by the refused calls except the one admin request.
    expect((await c.store.meta.listErasureRequests({})).items).toHaveLength(1);
  });

  it("rejects malformed bodies and unsupported fields without recording a request", async () => {
    const c = await setup();
    for (const body of [
      "not json",
      {},
      { kind: "email" },
      { kind: "email", value: "" },
      { kind: "phone", value: "1" },
      { kind: "eventIds", eventIds: [] },
      { kind: "eventIds", eventIds: [1] },
      { kind: "email", value: "x".repeat(1025) },
    ])
      expect((await post(c, body)).status).toBe(400);
    expect((await post(c, { kind: "username", value: "bob" })).status).toBe(
      400,
    );
    expect((await c.store.meta.listErasureRequests({})).items).toEqual([]);
  });

  it("is scoped to the token organization and the project", async () => {
    const c = await setup();
    await c.store.projects.putOrg({
      id: "other-org-id" as never,
      slug: "other-org",
      name: "other",
    });
    const foreign = await c.ta.headers("other-org", ALL);
    expect(
      (await post(c, { kind: "email", value: "a@b" }, foreign)).status,
    ).toBe(404);
    expect(
      (
        await c.app.request("/api/0/projects/org/nope/erasure-requests/", {
          headers: c.admin,
        })
      ).status,
    ).toBe(404);
    expect(
      (await c.app.request(`${base}missing`, { headers: c.admin })).status,
    ).toBe(404);
  });

  it("confirms the drain for an open request and 404s for an unknown one", async () => {
    const c = await setup();
    const created = await (
      await post(c, { kind: "email", value: "a@b" })
    ).json();
    const confirm = (id: string) =>
      post(c, "", c.admin, `${base}${id}/confirm-drain`);
    expect((await confirm(created.id)).status).toBe(202);
    expect((await confirm("missing")).status).toBe(404);
  });

  it("keeps answering 501 where no erasure service is wired", async () => {
    const c = await setup();
    const bare = createApiApp({
      store: c.store,
      clock: c.clock,
      kv: c.kv,
      auth: c.ta.settings,
    });
    for (const method of ["GET", "POST"])
      expect(
        (await bare.request(base, { method, headers: c.admin })).status,
      ).toBe(501);
  });
});
