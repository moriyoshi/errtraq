import {
  AlertEmitter,
  type AlertNotification,
  bootstrapProject,
  type EventId,
  type IssueId,
  type Message,
  toTimestamp,
  validateAlertRules,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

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
  await store.projects.put({
    ...boot.project,
    alertRules: validateAlertRules([
      {
        id: "done",
        name: "Resolved",
        enabled: true,
        trigger: "resolved",
        filters: {},
        channels: ["ops"],
        throttleSec: 60,
      },
    ]),
  });
  const sent: Message[] = [];
  const state = { fail: false };
  const logger = { debug() {}, info() {}, warn() {}, error: vi.fn() };
  const alerts = new AlertEmitter({
    kv,
    clock,
    projects: store.projects,
    logger,
    producer: {
      send: async (_topic, messages) => {
        if (state.fail) throw new Error("down");
        sent.push(...messages);
      },
    },
  });
  const ta = await createTestAuth();
  const app = createApiApp({
    store,
    clock,
    kv,
    logger,
    alerts,
    auth: ta.settings,
  });
  const auth = await ta.headers("org");
  const seed = async (n: number) => {
    const at = toTimestamp(new Date(Date.parse(clock.now()) + n * 1000));
    const issueId = `issue-${n}` as IssueId;
    const eventId = `event-${n}` as EventId;
    await store.recordEvent(
      {
        projectId: boot.project.id,
        issueId,
        eventId,
        receivedAt: at,
        timestamp: at,
        fingerprint: `fp-${n}`,
        title: `error ${n}`,
        culprit: "test",
        type: "Error",
        metadata: {},
        level: "error",
      },
      {
        projectId: boot.project.id,
        issueId,
        eventId,
        receivedAt: at,
        timestamp: at,
        level: "error",
        tags: {},
        payload: {},
      },
    );
  };
  const put = (n: number, status: string) =>
    app.request(`/api/0/issues/issue-${n}/`, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ status }),
    });
  return { clock, sent, state, logger, seed, put };
}

describe("the resolved alert trigger on the issue status change", () => {
  it("fires once per change to resolved, not for other statuses or an unchanged status", async () => {
    const c = await setup();
    await c.seed(1);
    expect((await c.put(1, "ignored")).status).toBe(200);
    expect(c.sent).toEqual([]);
    expect((await c.put(1, "resolved")).status).toBe(200);
    expect(c.sent.map((m) => (m.body as AlertNotification).trigger)).toEqual([
      "resolved",
    ]);
    expect(c.sent[0]?.key).toMatch(/^alert\/done\/issue-1\/resolved\//);
    // Resolving an issue that is already resolved is not a change.
    c.clock.advance(61_000);
    expect((await c.put(1, "resolved")).status).toBe(200);
    expect(c.sent).toHaveLength(1);
    // Reopening and resolving again, after the throttle, fires again.
    expect((await c.put(1, "unresolved")).status).toBe(200);
    expect((await c.put(1, "resolved")).status).toBe(200);
    expect(c.sent).toHaveLength(2);
  });
  it("answers the request when the notification cannot be published", async () => {
    const c = await setup();
    await c.seed(2);
    c.state.fail = true;
    const response = await c.put(2, "resolved");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "resolved" });
    expect(c.sent).toEqual([]);
    expect(c.logger.error).toHaveBeenCalledWith("Alert evaluation failed", {
      projectId: expect.any(String),
      error: "Error",
    });
  });
});
