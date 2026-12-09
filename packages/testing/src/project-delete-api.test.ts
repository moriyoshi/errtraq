import {
  bootstrapProject,
  IngestService,
  type Logger,
  ProjectDeletionWorker,
} from "@moriyoshi/errtraq-core";
import { createApiApp, createIngestApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore, MemoryKV, MemoryQueue } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

const ADMIN = ["project:admin"];
const eventId = `${"0".repeat(31)}1`;
const envelope = `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message: "boom" })}\n`;

async function setup(options: { projectPurge?: boolean } = {}) {
  const store = new MemoryActiveStore();
  if (options.projectPurge === false)
    (store.capabilities as { projectPurge: boolean }).projectPurge = false;
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const blobs = new MemoryBlobStore();
  const queue = new MemoryQueue(clock);
  const boot = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const ta = await createTestAuth();
  const app = createApiApp({ store, clock, auth: ta.settings });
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
  const del = async (
    path = "/api/0/projects/org/project/",
    scopes: readonly string[] = ADMIN,
    org = "org",
  ) =>
    app.request(path, {
      method: "DELETE",
      headers: await ta.headers(org, scopes),
    });
  const get = async (path: string) =>
    app.request(path, {
      headers: await ta.headers("org", ["event:read", "project:read"]),
    });
  return { store, clock, blobs, boot, app, ingest, del, get, logger, ta };
}

describe("DELETE /api/0/projects/:org/:project/", () => {
  it("answers 204, hides the project, refuses the old DSN and runs to the tombstone", async () => {
    const s = await setup();
    const { publicKey } = s.boot.key;
    const send = () =>
      s.ingest.request(
        `/api/${s.boot.project.id}/envelope/?sentry_key=${publicKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-sentry-envelope" },
          body: envelope,
        },
      );
    expect((await send()).status).toBe(200);

    const response = await s.del();
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    for (const path of [
      "/api/0/projects/org/project",
      "/api/0/projects/org/project/keys",
      "/api/0/projects/org/project/issues",
      "/api/0/projects/org/project-deleted-1",
    ])
      expect((await s.get(path)).status, path).toBe(404);
    const list = await s.get("/api/0/organizations/org/projects");
    expect(await list.json()).toEqual([]);
    expect((await send()).status).toBe(403);
    // Already hidden: 404, not a second mark.
    expect((await s.del()).status).toBe(404);

    const worker = new ProjectDeletionWorker({
      store: s.store,
      blobs: s.blobs,
      logger: s.logger,
      clock: s.clock,
      invocationTimeoutMs: 60_000,
    });
    s.clock.advance(3_600_000);
    expect(await worker.run(s.clock.now())).toMatchObject({ completed: 0 });
    s.clock.advance(300_000);
    expect(await worker.run(s.clock.now())).toMatchObject({ completed: 1 });
    const tomb = await s.store.projects.getAny(s.boot.project.id);
    expect(tomb?.deletion).toMatchObject({
      state: "deleted",
      originalSlug: "project",
    });
    expect(await s.store.projects.get(s.boot.project.id)).toBeNull();
  });

  it("answers 404 for another organization or an unknown project", async () => {
    const s = await setup();
    expect((await s.del("/api/0/projects/org/nope/")).status).toBe(404);
    expect((await s.del("/api/0/projects/other/project/")).status).toBe(404);
    expect((await s.get("/api/0/projects/org/project")).status).toBe(200);
  });

  it("answers 501 and changes nothing when the store cannot purge", async () => {
    const s = await setup({ projectPurge: false });
    expect((await s.del()).status).toBe(501);
    expect((await s.get("/api/0/projects/org/project")).status).toBe(200);
    expect(
      (await s.store.projects.listKeys(s.boot.project.id)).every(
        (key) => !key.revokedAt,
      ),
    ).toBe(true);
  });
});
