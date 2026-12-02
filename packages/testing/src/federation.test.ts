import {
  type EventId,
  EventQueryService,
  type IssueId,
  type ProjectId,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import { federationSuite } from "./federation.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryArchiveStore } from "./memory-other.js";

federationSuite(async () => new MemoryActiveStore());

describe("EventQueryService without an archive", () => {
  it("is a pass-through: source cursors and results are untouched", async () => {
    const store = new MemoryActiveStore();
    const projectId = "1" as ProjectId;
    for (let i = 0; i < 3; i++) {
      const receivedAt = new Date(
        Date.UTC(2024, 0, 1, 0, 0, i),
      ).toISOString() as Timestamp;
      const base = {
        projectId,
        issueId: "iss" as IssueId,
        eventId: `e${i}` as EventId,
        timestamp: receivedAt,
        receivedAt,
        level: "error" as const,
      };
      await store.recordEvent(
        {
          ...base,
          fingerprint: "fp",
          title: "t",
          culprit: "",
          type: "error",
          metadata: {},
        },
        { ...base, tags: {}, payload: {} },
      );
    }
    const service = new EventQueryService({ store });
    const direct = await store.events.listByIssue({ projectId, limit: 2 });
    expect(await service.listByIssue({ projectId, limit: 2 })).toEqual(direct);
    expect((await service.getEvent(projectId, "e1" as EventId))?.eventId).toBe(
      "e1",
    );
    expect(await service.getEvent(projectId, "zz" as EventId)).toBeNull();
  });
});

describe("EventQueryService archive-state reads", () => {
  it("shares one read among concurrent queries, reads again afterwards, and keeps no failed read", async () => {
    const store = new MemoryActiveStore();
    const projectId = "1" as ProjectId;
    const service = new EventQueryService({
      store,
      archive: new MemoryArchiveStore(),
    });
    const reads = vi.spyOn(store.meta, "getArchiveState");
    const query = (order: "asc" | "desc") =>
      service.listByIssue({
        projectId,
        issueId: "iss" as IssueId,
        order,
        limit: 1,
      });
    await Promise.all([query("asc"), query("desc")]);
    expect(reads).toHaveBeenCalledTimes(1);
    await query("asc");
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRejectedValueOnce(new Error("down"));
    await expect(Promise.all([query("asc"), query("desc")])).rejects.toThrow(
      "down",
    );
    expect(reads).toHaveBeenCalledTimes(3);
    await query("asc");
    expect(reads).toHaveBeenCalledTimes(4);
  });
});
