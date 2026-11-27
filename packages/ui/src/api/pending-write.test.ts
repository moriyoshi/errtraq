import type { QueryClient } from "@tanstack/solid-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bulkUpdateStatus } from "./bulk-update";
import { updateIssueStatus } from "./queries";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("./instance", () => ({ api: { get: mocks.get } }));

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function client(): QueryClient {
  return {
    cancelQueries: vi.fn().mockResolvedValue(undefined),
    getQueriesData: vi.fn().mockReturnValue([]),
    invalidateQueries: vi.fn().mockResolvedValue(undefined),
  } as unknown as QueryClient;
}
function guarded(target: EventTarget) {
  const event = new Event("beforeunload", { cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}
afterEach(() => {
  vi.unstubAllGlobals();
  mocks.get.mockReset();
});

describe("pending UI writes", () => {
  it.each(["success", "failure"])(
    "guards the single-issue request until %s",
    async (result) => {
      const target = new EventTarget();
      vi.stubGlobal("window", target);
      const request = deferred();
      mocks.get.mockReturnValue(request.promise);
      expect(guarded(target)).toBe(false);
      const work = updateIssueStatus("issue", "resolved");
      expect(guarded(target)).toBe(true);
      expect(mocks.get).toHaveBeenCalledWith(
        "/api/0/issues/issue/",
        expect.anything(),
        { method: "PUT", body: { status: "resolved" }, keepalive: true },
      );
      if (result === "success") request.resolve({ status: "resolved" });
      else request.reject(new Error("write failed"));
      if (result === "success")
        await expect(work).resolves.toEqual({ status: "resolved" });
      else await expect(work).rejects.toThrow("write failed");
      expect(guarded(target)).toBe(false);
    },
  );
  it.each(["success", "failure"])(
    "guards all bulk batches until %s",
    async (result) => {
      const target = new EventTarget();
      vi.stubGlobal("window", target);
      const first = deferred();
      const second = deferred();
      mocks.get
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const ids = Array.from({ length: 101 }, (_, index) => `issue-${index}`);
      const work = bulkUpdateStatus(
        client(),
        "org",
        "project",
        ids,
        "resolved",
      );
      expect(guarded(target)).toBe(true);
      await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
      first.resolve({ status: "resolved" });
      await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
      expect(guarded(target)).toBe(true);
      for (const call of mocks.get.mock.calls)
        expect(call[2]).toMatchObject({
          keepalive: true,
          method: "PUT",
          body: { status: "resolved" },
        });
      if (result === "success") second.resolve({ status: "resolved" });
      else second.reject(new Error("write failed"));
      const summary = await work;
      expect(summary.failed).toHaveLength(result === "failure" ? 1 : 0);
      expect(guarded(target)).toBe(false);
    },
  );
  it("keeps the guard while any overlapping write remains", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const a = deferred(),
      b = deferred();
    mocks.get.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = updateIssueStatus("one", "resolved");
    const second = updateIssueStatus("two", "resolved");
    a.resolve({});
    await first;
    expect(guarded(target)).toBe(true);
    b.resolve({});
    await second;
    expect(guarded(target)).toBe(false);
  });
});
