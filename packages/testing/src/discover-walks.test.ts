import {
  bootstrapProject,
  type EventId,
  type IssueId,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

/**
 * The organization events table (Grafana's Discover query) takes at most DISCOVER_MAX_WALKS (5)
 * filtered walks, each examining at most FILTER_EXAMINE_ROWS (1000) events. A filter that fills
 * the page from fewer examined events is served; one that does not is refused with 400.
 */
const NOISE = 5200; // > 5 walks x 1000 examined rows
const MATCHES = 3;
const REFUSAL =
  "The filter matched too few of the events it may examine; narrow the time range";

async function setup(matchAt: "oldest" | "newest") {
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
  const app = createApiApp({ store, clock, kv, auth: ta.settings });
  const headers = await ta.headers("org", ["event:read"]);
  const base = Date.parse(clock.now());
  // Event n is n seconds after the clock; the matches are the oldest or the newest ones.
  for (let n = 0; n < NOISE + MATCHES; n++) {
    const isMatch = matchAt === "oldest" ? n < MATCHES : n >= NOISE;
    const at = toTimestamp(new Date(base + n * 1000));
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
        level: isMatch ? "warning" : "info",
        tags: {},
        payload: { message: `event ${n}` },
      },
    );
  }
  const plain = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  const get = () =>
    app.request(
      `/api/0/organizations/org/events/?field=id&query=level:warning&per_page=100&project=${boot.project.id}&start=${plain(base - 1000)}&end=${plain(base + (NOISE + MATCHES + 1) * 1000)}`,
      { headers },
    );
  return { get };
}

describe("organization events: bounded filtered walks", () => {
  it("refuses a filter that matches too few of the events it may examine", async () => {
    const t = await setup("oldest");
    const response = await t.get();
    expect(response.status).toBe(400);
    expect(((await response.json()) as { detail: string }).detail).toBe(
      REFUSAL,
    );
  });

  it("serves the page when the matches are within the examined events", async () => {
    const t = await setup("newest");
    const response = await t.get();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { id: string }[] };
    expect(body.data.map((r) => r.id)).toEqual([
      `event-${NOISE + 2}`,
      `event-${NOISE + 1}`,
      `event-${NOISE}`,
    ]);
  });
});
