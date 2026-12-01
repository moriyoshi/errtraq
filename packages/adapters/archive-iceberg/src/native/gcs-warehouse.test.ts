import { describe, expect, it } from "vitest";
import { GcsWarehouseBlobStore } from "./gcs-warehouse.js";
import { fakeGcs } from "./test-support/fake-gcs.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const read = async (stream: ReadableStream<Uint8Array> | null) =>
  stream
    ? new TextDecoder().decode(await new Response(stream).arrayBuffer())
    : null;
const make = (gcs = fakeGcs()) => ({
  gcs,
  store: new GcsWarehouseBlobStore({
    bucket: "whouse",
    accessToken: () => "tok-1",
    fetch: gcs.fetch,
    sleep: async () => {},
  }),
});

describe("GcsWarehouseBlobStore", () => {
  it("puts, heads, reads ranges and deletes, with a past-the-end range reading as empty", async () => {
    const { store, gcs } = make();
    await store.put("wh/t/data/a.parquet", bytes("0123456789"), {
      contentType: "application/octet-stream",
      size: 10,
    });
    expect(await store.head("wh/t/data/a.parquet")).toEqual({
      size: 10,
      contentType: "application/octet-stream",
    });
    expect(await store.head("wh/t/missing")).toBeNull();
    expect(await read(await store.get("wh/t/data/a.parquet"))).toBe(
      "0123456789",
    );
    expect(
      await read(
        await store.get("wh/t/data/a.parquet", {
          range: { offset: 2, length: 3 },
        }),
      ),
    ).toBe("234");
    expect(
      await read(
        await store.get("wh/t/data/a.parquet", { range: { offset: 7 } }),
      ),
    ).toBe("789");
    expect(
      await read(
        await store.get("wh/t/data/a.parquet", { range: { offset: 10 } }),
      ),
    ).toBe("");
    expect(
      await read(
        await store.get("wh/t/data/a.parquet", {
          range: { offset: 3, length: 0 },
        }),
      ),
    ).toBe("");
    expect(await store.get("wh/t/missing")).toBeNull();
    expect(
      await store.get("wh/t/missing", { range: { offset: 5, length: 1 } }),
    ).toBeNull();
    await store.delete("wh/t/data/a.parquet");
    await store.delete("wh/t/data/a.parquet");
    expect(gcs.objects.size).toBe(0);
    // Every request carries the caller's own token.
    expect(
      gcs.requests.every(
        (r) => r.headers.get("authorization") === "Bearer tok-1",
      ),
    ).toBe(true);
  });

  it("lists ascending pages with a resumable cursor and rejects a mismatched one", async () => {
    const { store } = make();
    for (const n of ["e", "b", "d", "a", "c"])
      await store.put(`p/${n}`, bytes(n));
    await store.put("q/x", bytes("x"));
    const first = await store.list("p/", undefined, 2);
    expect(first.items).toEqual(["p/a", "p/b"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await store.list("p/", first.nextCursor ?? undefined, 2);
    expect(second.items).toEqual(["p/c", "p/d"]);
    const third = await store.list("p/", second.nextCursor ?? undefined, 2);
    expect(third).toEqual({ items: ["p/e"], nextCursor: null });
    await expect(
      store.list("q/", first.nextCursor ?? undefined, 2),
    ).rejects.toThrow();
  });

  it("rejects a wrong declared size and an invalid range or key", async () => {
    const { store } = make();
    await expect(store.put("a/b", bytes("abc"), { size: 4 })).rejects.toThrow(
      "Size mismatch",
    );
    await expect(
      store.get("a/b", { range: { offset: -1 } }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(store.put("../x", bytes("x"))).rejects.toThrow();
    expect(
      () =>
        new GcsWarehouseBlobStore({
          bucket: "Bad Bucket",
          accessToken: () => "t",
        }),
    ).toThrow("Invalid GCS bucket name");
  });

  it("maps denial, a missing bucket and retries throttling without leaking the token", async () => {
    const { store, gcs } = make();
    gcs.state.fail = () => new Response("{}", { status: 403 });
    const denied = await store.head("a/b").catch((e) => e);
    expect(denied.name).toBe("BlobAccessDeniedError");
    expect(String(denied.message)).not.toContain("tok-1");
    gcs.state.fail = () => new Response("{}", { status: 429 });
    await expect(store.put("a/b", bytes("x"))).rejects.toMatchObject({
      name: "BlobThrottledError",
    });
    let calls = 0;
    gcs.state.fail = () =>
      ++calls < 3 ? new Response("{}", { status: 503 }) : undefined;
    await store.put("a/b", bytes("x"));
    expect(calls).toBe(3);
    const other = new GcsWarehouseBlobStore({
      bucket: "other",
      accessToken: () => "t",
      fetch: gcs.fetch,
      sleep: async () => {},
    });
    gcs.state.fail = undefined;
    await expect(other.list("a/")).rejects.toMatchObject({
      name: "BlobBucketNotFoundError",
    });
  });
});
