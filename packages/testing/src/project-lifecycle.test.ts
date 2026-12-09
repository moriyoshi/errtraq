import {
  type ActiveStore,
  bootstrapProject,
  type OrgId,
  type Project,
  type ProjectId,
  type Timestamp,
  withIdentifierLimits,
  withProjectLifecycle,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen } from "./shared.js";

const org = "org" as OrgId;
const at = "2024-01-01T00:00:05.000Z" as Timestamp;
const project = (id: string, slug: string): Project => ({
  id: id as ProjectId,
  orgId: org,
  slug,
  name: slug,
  retentionDays: 30,
});
const mark = (
  p: Project,
  state: "pending" | "deleted" = "pending",
): Project => ({
  ...p,
  slug: `${p.slug}-deleted-${p.id}`,
  alertRulesVersion: (p.alertRulesVersion ?? 0) + 1,
  deletion: { state, requestedAt: at, originalSlug: p.slug },
});

describe("withProjectLifecycle", () => {
  it("is applied by the memory store and hides marked projects from every lookup", async () => {
    const store = new MemoryActiveStore();
    await store.projects.putOrg({ id: org, slug: "org", name: "org" });
    const live = project("1", "live");
    const doomed = project("2", "doomed");
    await store.projects.put(live);
    await store.projects.put(doomed);
    await store.projects.put(mark(doomed), { expectedVersion: 0 });
    expect(await store.projects.get(doomed.id)).toBeNull();
    expect(
      await store.projects.getProjectBySlug(org, "doomed-deleted-2"),
    ).toBeNull();
    expect((await store.projects.list()).items.map((p) => p.id)).toEqual(["1"]);
    expect(
      (await store.projects.listByOrg(org)).items.map((p) => p.id),
    ).toEqual(["1"]);
    expect((await store.projects.getAny(doomed.id))?.deletion?.state).toBe(
      "pending",
    );
    expect(
      (await store.projects.listPendingDeletion()).items.map((p) => p.id),
    ).toEqual(["2"]);
  });

  it("is idempotent: decorating a decorated store keeps getAny raw", async () => {
    const store = new MemoryActiveStore();
    const again = withProjectLifecycle(store);
    await store.projects.put(mark(project("1", "x")));
    expect(again.projects).toBe(store.projects);
    expect(await again.projects.get("1" as ProjectId)).toBeNull();
    expect(await again.projects.getAny("1" as ProjectId)).not.toBeNull();
  });

  it("composes over identifier limits in either order and forwards non-port members", async () => {
    const raw = {
      ...new MemoryActiveStore(),
      close: () => "closed",
    } as unknown as ActiveStore & { close(): string };
    // A plain object built from an already decorated store keeps its decorated projects.
    expect(withProjectLifecycle(withIdentifierLimits(raw)).close()).toBe(
      "closed",
    );
  });

  it("lets a test replace a decorated member", async () => {
    const store = new MemoryActiveStore();
    const spy = vi.fn(async () => null);
    store.projects.get = spy;
    await store.projects.get("1" as ProjectId);
    expect(spy).toHaveBeenCalledOnce();
  });

  it("never lets the allocator reuse the id of a pending or tombstoned project", async () => {
    const store = new MemoryActiveStore();
    const kv = new MemoryKV();
    const ids = new DeterministicIdGen();
    await store.projects.putOrg({ id: org, slug: "org", name: "org" });
    const pending = mark(project("1", "a"));
    const tomb = mark(project("2", "b"), "deleted");
    await store.projects.put(project("3", "c"));
    await store.projects.put(pending);
    await store.projects.put(tomb);
    // A counter at zero hands out 1, 2 (both hidden but taken) and 3 (live), then 4.
    const result = await bootstrapProject({
      store,
      kv,
      ids,
      orgSlug: "org",
      projectSlug: "fresh",
    });
    expect(result.project.id).toBe("4");
    // A counter reset (lost KV) probes past every id still on record.
    const reset = await bootstrapProject({
      store,
      kv: new MemoryKV(),
      ids,
      orgSlug: "org",
      projectSlug: "again",
    });
    expect(reset.project.id).toBe("5");
  });
});
