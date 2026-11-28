import {
  BlobAccessDeniedError,
  BlobBucketNotFoundError,
  BlobCorruptError,
  BlobInvalidKeyError,
  BlobThrottledError,
  BlobUnavailableError,
} from "@moriyoshi/errtraq-core/blob";
import { blobStoreContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { FakeR2Bucket } from "./fake.testing.js";
import { create, PART_SIZE, R2BlobStore } from "./runtime.js";
import {
  configSchema,
  infra,
  manifest,
  R2_BLOB_BINDING,
  R2_BLOB_PREFIXES,
  R2_SUBJECT_INDEX_BINDING,
  r2Blob,
} from "./stack.js";

const accountId = "0123456789abcdef0123456789abcdef";
const streamOf = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
const text = async (stream: ReadableStream<Uint8Array> | null) =>
  new TextDecoder().decode(
    new Uint8Array(await new Response(stream).arrayBuffer()),
  );

describe("R2 blob adapter triple", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(new URL("./stack.ts", import.meta.url));
  });
  it("accepts account, placement and retention and rejects anything else", () => {
    expect(
      configSchema.parse({ accountId, location: "weur", jurisdiction: "eu" }),
    ).toEqual({ accountId, location: "weur", jurisdiction: "eu" });
    for (const bad of [
      {},
      { accountId: "ABC" },
      { accountId, location: "mars" },
      { accountId, jurisdiction: "moon" },
      { accountId, storageClass: "Glacier" },
      { accountId, recordClaimRetentionDays: 14 },
      { accountId, extra: 1 },
    ])
      expect(configSchema.safeParse(bad).success).toBe(false);
  });
  it("declares a Workers blob adapter without presign", () => {
    expect(manifest).toMatchObject({
      id: "blob-r2-binding",
      kind: "blob",
      runtimes: ["workers"],
      requires: [],
    });
    const store = create({
      config: { accountId },
      bindings: { [R2_BLOB_BINDING]: new FakeR2Bucket() },
      dependencies: {},
      topics: {},
    });
    expect("presign" in store).toBe(false);
  });
  it("describes the cloudflare/r2 module and its whole-bucket platform bindings", () => {
    expect(infra.module).toEqual({
      provider: "cloudflare",
      component: "r2",
      outputs: { bucket_name: "string" },
    });
    expect(infra.bindings).toEqual([
      expect.objectContaining({
        name: R2_BLOB_BINDING,
        kind: "platform",
        platformType: "r2",
        purpose: "primary",
      }),
      expect.objectContaining({
        name: R2_SUBJECT_INDEX_BINDING,
        kind: "platform",
        platformType: "r2",
        purpose: "subject-index",
      }),
    ]);
    for (const capability of ["read", "write", "delete", "list"])
      expect(infra.capabilities[capability]).toEqual({
        primary: null,
        "subject-index": null,
      });
    expect(r2Blob({ accountId }).runtimeModule).toBe(
      "@moriyoshi/errtraq-blob-r2-binding/runtime",
    );
  });
  it("passes defaults that match the S3 module's retention", () => {
    const inputs = infra.inputs({ accountId }, {} as never);
    expect(inputs).toMatchObject({
      account_id: accountId,
      location: null,
      jurisdiction: null,
      storage_class: null,
      raw_retention_days: 14,
      artifact_chunk_retention_days: 7,
      record_claim_retention_days: 30,
      max_event_retention_days: 30,
      overflow_orphan_margin_days: 7,
    });
  });
  it("fails creation without the binding", () => {
    expect(() =>
      create({
        config: { accountId },
        bindings: {},
        dependencies: {},
        topics: {},
      }),
    ).toThrow("Missing R2 bucket binding");
  });
});

describe("R2 blob store over a fake bucket", () => {
  const open = (options: { allowedPrefixes?: readonly string[] } = {}) => {
    const bucket = new FakeR2Bucket();
    return {
      bucket,
      store: new R2BlobStore({ bucket, allowedPrefixes: [""], ...options }),
    };
  };
  blobStoreContract(async () => open().store);

  it("serves only the delivered purposes by default and rejects invalid keys first", async () => {
    const bucket = new FakeR2Bucket();
    const store = create({
      config: { accountId },
      bindings: { [R2_BLOB_BINDING]: bucket },
      dependencies: {},
      topics: {},
    });
    for (const prefix of R2_BLOB_PREFIXES)
      await store.put(`${prefix}x`, new Uint8Array([1]));
    for (const action of [
      () => store.put("other/x", new Uint8Array()),
      () => store.get("other/x"),
      () => store.head("other/x"),
      () => store.delete("other/x"),
      () => store.list("other/"),
      () => store.list(""),
      () => store.list("payload"),
    ])
      await expect(action()).rejects.toBeInstanceOf(BlobAccessDeniedError);
    await expect(store.get("envelopes/../x")).rejects.toBeInstanceOf(
      BlobInvalidKeyError,
    );
    // Nothing reached the bucket for the rejected calls.
    expect(bucket.calls.filter((c) => c === "put")).toHaveLength(
      R2_BLOB_PREFIXES.length,
    );
    expect(bucket.calls).not.toContain("get");
  });
  it("accepts a 1024-byte key and rejects 1025 bytes", async () => {
    const { store } = open();
    const ok = `k/${"a".repeat(1022)}`;
    await store.put(ok, new Uint8Array([1]));
    await expect(store.put(`${ok}a`, new Uint8Array())).rejects.toBeInstanceOf(
      BlobInvalidKeyError,
    );
  });
  it("lists more than R2's page size across calls and paginates by cursor", async () => {
    const { store, bucket } = open();
    const keys = Array.from(
      { length: 2300 },
      (_, i) => `p/${String(i).padStart(5, "0")}`,
    );
    for (const key of keys) await store.put(key, new Uint8Array());
    bucket.calls.length = 0;
    const first = await store.list("p/", undefined, 2000);
    expect(first.items).toEqual(keys.slice(0, 2000));
    expect(bucket.calls.filter((c) => c === "list")).toHaveLength(2);
    const rest = await store.list("p/", first.nextCursor ?? undefined, 2000);
    expect(rest.items).toEqual(keys.slice(2000));
    expect(rest.nextCursor).toBeNull();
    expect(await store.list("none/")).toEqual({ items: [], nextCursor: null });
  });
  it("treats an unsatisfiable range as empty and a missing key as null", async () => {
    const { store } = open();
    await store.put("r", new TextEncoder().encode("abcdef"));
    expect(await text(await store.get("r", { range: { offset: 6 } }))).toBe("");
    expect(
      await text(await store.get("r", { range: { offset: 99, length: 2 } })),
    ).toBe("");
    expect(
      await text(await store.get("r", { range: { offset: 2, length: 0 } })),
    ).toBe("");
    expect(
      await text(await store.get("r", { range: { offset: 4, length: 10 } })),
    ).toBe("ef");
    expect(await store.get("x", { range: { offset: 99 } })).toBeNull();
    for (const range of [
      { offset: -1 },
      { offset: 0.5 },
      { offset: 0, length: -1 },
    ])
      await expect(store.get("r", { range })).rejects.toBeInstanceOf(
        RangeError,
      );
  });
  it("detects a short body", async () => {
    const { store, bucket } = open();
    await store.put("s", new Uint8Array([1, 2, 3]));
    const original = bucket.get.bind(bucket);
    bucket.get = async (key, options) => {
      const object = await original(key, options);
      return object && { ...object, body: streamOf(new Uint8Array([1])) };
    };
    await expect(text(await store.get("s"))).rejects.toBeInstanceOf(
      BlobCorruptError,
    );
  });
  it("buffers streams into equal 8 MiB parts and writes a smaller final part", async () => {
    const { store, bucket } = open();
    const data = new Uint8Array(2 * PART_SIZE + 5).map((_, i) => i % 251);
    const chunks = [];
    for (let i = 0; i < data.length; i += 3_000_017)
      chunks.push(data.subarray(i, i + 3_000_017));
    await store.put("big", streamOf(...chunks), {
      contentType: "x/y",
      size: data.length,
    });
    expect(bucket.calls.filter((c) => c === "uploadPart")).toHaveLength(3);
    expect(
      Buffer.compare(
        bucket.objects.get("big")?.bytes ?? new Uint8Array(),
        data,
      ),
    ).toBe(0);
    expect(await store.head("big")).toMatchObject({ size: data.length });
  });
  it("does not start a multipart upload for a stream under one part, nor for an empty one", async () => {
    const { store, bucket } = open();
    await store.put("a", streamOf(new Uint8Array(PART_SIZE)));
    await store.put("b", streamOf());
    expect(bucket.calls).not.toContain("createMultipartUpload");
    expect((await store.head("a"))?.size).toBe(PART_SIZE);
    expect((await store.head("b"))?.size).toBe(0);
  });
  it("makes a stream of exactly two parts two parts, with no empty third", async () => {
    const { store, bucket } = open();
    await store.put(
      "two",
      streamOf(new Uint8Array(PART_SIZE), new Uint8Array(PART_SIZE)),
    );
    expect(bucket.calls.filter((c) => c === "uploadPart")).toHaveLength(2);
    expect((await store.head("two"))?.size).toBe(2 * PART_SIZE);
  });
  it("aborts the multipart upload on a stream error, a size mismatch and a failed part", async () => {
    const { store, bucket } = open();
    await store.put("keep", new Uint8Array([7]));
    const part = new Uint8Array(PART_SIZE);
    let sent = 0;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 2) controller.enqueue(part);
        else controller.error(new Error("boom"));
      },
    });
    await expect(store.put("keep", failing)).rejects.toThrow("boom");
    await expect(
      store.put("keep", streamOf(part, part, new Uint8Array(1)), {
        size: 2 * PART_SIZE,
      }),
    ).rejects.toThrow("Size mismatch");
    bucket.failNext.set(
      "uploadPart",
      new Error("uploadPart: unavailable (10043)"),
    );
    await expect(
      store.put("keep", streamOf(part, part, part)),
    ).rejects.toBeInstanceOf(BlobUnavailableError);
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.calls.filter((c) => c === "abort")).toHaveLength(3);
    expect(bucket.objects.get("keep")?.bytes).toEqual(new Uint8Array([7]));
  });
  it("reports both errors when the abort itself fails", async () => {
    const { store, bucket } = open();
    const part = new Uint8Array(PART_SIZE);
    bucket.failNext.set("abort", new Error("abort: down (10001)"));
    await expect(
      store.put("k", streamOf(part, part), { size: 2 * PART_SIZE + 1 }),
    ).rejects.toBeInstanceOf(AggregateError);
  });
  it("maps R2 error codes to port errors and passes unknown errors through", async () => {
    const { store, bucket } = open();
    const cases: [string, new (...a: never[]) => Error][] = [
      ["(10006)", BlobBucketNotFoundError],
      ["(10003)", BlobAccessDeniedError],
      ["(10020)", BlobInvalidKeyError],
      ["(10058)", BlobThrottledError],
      ["(10043)", BlobUnavailableError],
    ];
    for (const [code, type] of cases) {
      bucket.failNext.set("head", new Error(`head: failed ${code}`));
      await expect(store.head("k")).rejects.toBeInstanceOf(type);
    }
    const plain = new TypeError("not an R2 error");
    bucket.failNext.set("head", plain);
    await expect(store.head("k")).rejects.toBe(plain);
  });
});
