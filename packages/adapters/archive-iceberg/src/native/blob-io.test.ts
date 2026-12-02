import { BlobCorruptError } from "@moriyoshi/errtraq-core";
import { MemoryBlobStore } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import {
  blobAsyncBuffer,
  gsLocationMapper,
  s3LocationMapper,
} from "./blob-io.js";

describe("gsLocationMapper", () => {
  const mapper = gsLocationMapper({ bucket: "wh" });
  it("maps gs locations to bucket keys and back, keeping the key prefix", () => {
    const location = "gs://wh/warehouse/0192-uuid/0193-uuid/metadata/v1.json";
    expect(mapper.toKey(location)).toBe(
      "warehouse/0192-uuid/0193-uuid/metadata/v1.json",
    );
    expect(mapper.toLocation(mapper.toKey(location))).toBe(location);
  });
  it("rejects a foreign bucket so the writer can not leave the warehouse", () => {
    expect(() => mapper.toKey("gs://other/warehouse/a")).toThrow(/outside/);
    expect(() => mapper.toKey("gs://wh-x/a")).toThrow(/outside/);
  });
  it("rejects every other scheme and a location without a key", () => {
    for (const location of [
      "s3://wh/a",
      "s3a://wh/a",
      "gcs://wh/a",
      "https://storage.googleapis.com/wh/a",
      "gs://wh",
      "gs://wh/",
      "wh/a",
    ])
      expect(() => mapper.toKey(location), location).toThrow();
  });
  it("is not the s3 mapper", () => {
    expect(() =>
      s3LocationMapper({ bucket: "wh" }).toKey("gs://wh/a"),
    ).toThrow();
  });
});

describe("blobAsyncBuffer", () => {
  class Counting extends MemoryBlobStore {
    heads = 0;
    gets: string[] = [];
    override head(key: string) {
      this.heads++;
      return super.head(key);
    }
    override get(key: string, options?: Parameters<MemoryBlobStore["get"]>[1]) {
      this.gets.push(`${options?.range?.offset}+${options?.range?.length}`);
      return super.get(key, options);
    }
  }
  const text = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer);
  async function stored(value = "0123456789") {
    const blobs = new Counting();
    await blobs.put("f", new TextEncoder().encode(value));
    return blobs;
  }

  it("takes a recorded size without a head and serves slices inside a fetched span from memory", async () => {
    const blobs = await stored();
    const buffer = await blobAsyncBuffer(blobs, "f", 10);
    expect(buffer.byteLength).toBe(10);
    expect(blobs.heads).toBe(0);
    expect(text(await buffer.slice(2))).toBe("23456789");
    expect(text(await buffer.slice(3, 5))).toBe("34");
    expect(text(await buffer.slice(8, 20))).toBe("89");
    expect(blobs.gets).toEqual(["2+8"]);
    expect(text(await buffer.slice(0, 3))).toBe("012");
    expect(text(await buffer.slice(1, 2))).toBe("1");
    expect(blobs.gets).toEqual(["2+8", "0+3"]);
    // a slice spanning two cached spans is fetched whole
    expect(text(await buffer.slice(1, 4))).toBe("123");
    expect(blobs.gets).toHaveLength(3);
    expect(await buffer.slice(5, 5)).toHaveProperty("byteLength", 0);
  });
  it("heads the object when no size is recorded", async () => {
    const blobs = await stored();
    const buffer = await blobAsyncBuffer(blobs, "f");
    expect(blobs.heads).toBe(1);
    expect(buffer.byteLength).toBe(10);
    await expect(blobAsyncBuffer(blobs, "missing")).rejects.toBeInstanceOf(
      BlobCorruptError,
    );
  });
  it("treats an object shorter than its recorded size, or missing, as corrupt", async () => {
    const blobs = await stored();
    const longer = await blobAsyncBuffer(blobs, "f", 12);
    await expect(longer.slice(4)).rejects.toBeInstanceOf(BlobCorruptError);
    const missing = await blobAsyncBuffer(blobs, "gone", 10);
    await expect(missing.slice(0)).rejects.toBeInstanceOf(BlobCorruptError);
  });
});
