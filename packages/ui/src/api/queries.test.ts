import { InfiniteQueryObserver, QueryClient } from "@tanstack/solid-query";
import { describe, expect, it, vi } from "vitest";
import { keys, refreshFirstPage, refreshProjectEvents } from "./queries";

vi.mock("./instance", () => ({ api: {} }));

const key = keys.projectEvents("acme", "web", "24h");

/** A list with `loaded` pages in the cache; every fetch returns the page for its cursor. */
async function loadedList(loaded: number) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let round = 0;
  const queryFn = vi.fn(async ({ pageParam }: { pageParam: string }) => ({
    items: [`${pageParam || "head"}@${round}`],
    next: `p${Number(pageParam.slice(1) || 0) + 1}`,
  }));
  // As the hooks do: an observer loads the first page, then scrolling loads the rest.
  const observer = new InfiniteQueryObserver(qc, {
    queryKey: key,
    queryFn,
    initialPageParam: "",
    getNextPageParam: (last: { next: string }) => last.next,
  });
  const unsubscribe = observer.subscribe(() => {});
  await observer.refetch();
  for (let page = 1; page < loaded; page++) await observer.fetchNextPage();
  expect(qc.getQueryData<{ pages: unknown[] }>(key)?.pages).toHaveLength(
    loaded,
  );
  queryFn.mockClear();
  round = 1;
  return { qc, queryFn, unsubscribe };
}

describe("refreshFirstPage", () => {
  it("fetches only the first page again and drops the pages below it", async () => {
    const { qc, queryFn } = await loadedList(3);
    await refreshFirstPage(qc, key);
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(queryFn.mock.calls[0]?.[0].pageParam).toBe("");
    expect(qc.getQueryData(key)).toEqual({
      pages: [{ items: ["head@1"], next: "p1" }],
      pageParams: [""],
    });
  });

  it("refreshes a one-page list in place", async () => {
    const { qc, queryFn } = await loadedList(1);
    await refreshFirstPage(qc, key);
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toMatchObject({
      pages: [{ items: ["head@1"] }],
    });
  });

  it("refreshes the project events list under the key the hook uses", async () => {
    const { qc, queryFn } = await loadedList(2);
    await refreshProjectEvents(qc, "acme", "web", { range: "24h" });
    expect(queryFn).toHaveBeenCalledTimes(1);
  });
});
