import { describe, expect, it } from "vitest";
import { isR2Bucket, R2WarehouseBlobStore } from "./r2-warehouse.js";
import { fakeR2 } from "./test-support/fake-r2.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const read = async (stream: ReadableStream<Uint8Array> | null) =>
  stream
    ? new TextDecoder().decode(await new Response(stream).arrayBuffer())
    : null;

describe("R2WarehouseBlobStore", () => {
  it("puts, heads, reads ranges and deletes, with an empty or past-the-end range reading as empty", async () => {
    const r2 = fakeR2();
    const store = new R2WarehouseBlobStore(r2.bucket);
    await store.put("data/a.parquet", bytes("0123456789"), {
      contentType: "application/octet-stream",
      size: 10,
    });
    expect(await store.head("data/a.parquet")).toEqual({
      size: 10,
      contentType: "application/octet-stream",
    });
    expect(await store.head("data/missing")).toBeNull();
    expect(await read(await store.get("data/a.parquet"))).toBe("0123456789");
    expect(
      await read(
        await store.get("data/a.parquet", { range: { offset: 2, length: 3 } }),
      ),
    ).toBe("234");
    expect(
      await read(await store.get("data/a.parquet", { range: { offset: 7 } })),
    ).toBe("789");
    // R2 rejects these ranges; the store answers them as the other blob stores do.
    expect(
      await read(await store.get("data/a.parquet", { range: { offset: 10 } })),
    ).toBe("");
    expect(
      await read(
        await store.get("data/a.parquet", { range: { offset: 3, length: 0 } }),
      ),
    ).toBe("");
    expect(
      await store.get("data/missing", { range: { offset: 0, length: 1 } }),
    ).toBeNull();
    await store.delete("data/a.parquet");
    expect(await store.head("data/a.parquet")).toBeNull();
    await store.delete("data/a.parquet");
  });

  it("reads a satisfiable range with one get, and heads only after R2 refuses one", async () => {
    const r2 = fakeR2();
    const store = new R2WarehouseBlobStore(r2.bucket);
    await store.put("data/b.parquet", bytes("0123456789"), { size: 10 });
    r2.calls.length = 0;
    expect(
      await read(
        await store.get("data/b.parquet", { range: { offset: 4, length: 2 } }),
      ),
    ).toBe("45");
    expect(r2.calls).toEqual(["get data/b.parquet"]);
    r2.calls.length = 0;
    expect(
      await read(await store.get("data/b.parquet", { range: { offset: 12 } })),
    ).toBe("");
    expect(r2.calls).toEqual(["get data/b.parquet", "head data/b.parquet"]);
  });

  it("buffers a stream body and rejects a wrong declared size or an invalid range or key", async () => {
    const r2 = fakeR2();
    const store = new R2WarehouseBlobStore(r2.bucket);
    await store.put(
      "m/x",
      new Response("stream").body as ReadableStream<Uint8Array>,
    );
    expect(await read(await store.get("m/x"))).toBe("stream");
    await expect(store.put("m/y", bytes("abc"), { size: 4 })).rejects.toThrow(
      "Size mismatch",
    );
    await expect(
      store.get("m/x", { range: { offset: -1 } }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(store.put("../escape", bytes("x"))).rejects.toThrow();
  });

  it("lists in ascending order across truncated pages with a cursor scoped to the prefix", async () => {
    const r2 = fakeR2();
    const store = new R2WarehouseBlobStore(r2.bucket);
    for (const key of ["data/c", "data/a", "data/b", "metadata/z"])
      await store.put(key, bytes("x"));
    const first = await store.list("data/", undefined, 2);
    expect(first.items).toEqual(["data/a", "data/b"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await store.list("data/", first.nextCursor ?? undefined, 2);
    expect(second).toEqual({ items: ["data/c"], nextCursor: null });
    await expect(
      store.list("metadata/", first.nextCursor ?? undefined, 2),
    ).rejects.toThrow();
    expect((await store.list("")).items).toEqual([
      "data/a",
      "data/b",
      "data/c",
      "metadata/z",
    ]);
  });

  it("recognises a bucket binding by its methods", () => {
    expect(isR2Bucket(fakeR2().bucket)).toBe(true);
    expect(isR2Bucket({ get() {} })).toBe(false);
    expect(isR2Bucket(null)).toBe(false);
  });
});
