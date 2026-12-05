import { randomUUID } from "node:crypto";
import { signAwsRequest } from "@moriyoshi/errtraq-aws-signing";
import {
  manifestBlobKey,
  overflowManifestKey,
  variable,
} from "@moriyoshi/errtraq-core";
import {
  blobStoreContract,
  parquetIndexFixture,
  subjectIndexContract,
} from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it } from "vitest";
import { create, S3BlobStore } from "./runtime.js";
import { existingS3Blob } from "./stack.js";

// Supabase Storage's S3 endpoint (`pnpm test:supabase` starts `supabase start` and sets these):
//   ERRTRAQ_TEST_SUPABASE_S3_URL        http://127.0.0.1:54321/storage/v1/s3 locally
//   ERRTRAQ_TEST_SUPABASE_S3_KEY_ID     the S3 access key id (`supabase status` prints the local pair)
//   ERRTRAQ_TEST_SUPABASE_S3_SECRET     its secret
//   ERRTRAQ_TEST_SUPABASE_S3_REGION     `local` locally, the project's region otherwise
// Each case works in a bucket of its own, created and removed over the S3 API, so an owner-run
// check against a real project (https://<ref>.storage.supabase.co/storage/v1/s3) leaves only what
// it created behind (and needs a key pair that may create buckets).
const endpoint = process.env.ERRTRAQ_TEST_SUPABASE_S3_URL;
const region = process.env.ERRTRAQ_TEST_SUPABASE_S3_REGION ?? "local";
const credentials = {
  accessKeyId: process.env.ERRTRAQ_TEST_SUPABASE_S3_KEY_ID ?? "",
  secretAccessKey: process.env.ERRTRAQ_TEST_SUPABASE_S3_SECRET ?? "",
};
const active: { bucket: string; store: S3BlobStore }[] = [];

async function bucketRequest(bucket: string, method: string) {
  const signed = await signAwsRequest({
    url: `${endpoint}/${bucket}`,
    method,
    ...credentials,
    service: "s3",
    region,
  });
  const response = await fetch(signed.url, { method, headers: signed.headers });
  if (!response.ok)
    throw new Error(
      `Bucket ${method} failed (${response.status}): ${await response.text()}`,
    );
}

function storeOn(bucket: string) {
  return new S3BlobStore({
    allowedPrefixes: [""],
    bucket,
    endpoint,
    region,
    forcePathStyle: true,
    credentials: () => credentials,
  });
}

async function makeStore() {
  const bucket = `errtraq-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  await bucketRequest(bucket, "PUT");
  const store = storeOn(bucket);
  active.push({ bucket, store });
  return store;
}

describe.skipIf(!endpoint)("Supabase Storage S3", () => {
  afterEach(async () => {
    for (const { bucket, store } of active.splice(0)) {
      let page = await store.list("");
      while (page.items.length) {
        for (const key of page.items) await store.delete(key);
        page = await store.list("");
      }
      await bucketRequest(bucket, "DELETE");
    }
  });
  it("serves a bucket selected with existingS3Blob, credentials from a secret source", async () => {
    const bucket = `errtraq-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    await bucketRequest(bucket, "PUT");
    active.push({ bucket, store: storeOn(bucket) });
    const selection = existingS3Blob({
      bucket,
      region,
      endpoint: endpoint as string,
      forcePathStyle: true,
      accessKeyId: variable("ID"),
      secretAccessKey: variable("KEY"),
    });
    const store = create({
      config: selection.config as never,
      bindings: {
        ERRTRAQ_BLOB_BUCKET: bucket,
        ERRTRAQ_BLOB_ACCESS_KEY_ID: "id",
        ERRTRAQ_BLOB_SECRET_ACCESS_KEY: "key",
      },
      dependencies: {},
      secretSource: {
        read: async (name) =>
          name === "id" ? credentials.accessKeyId : credentials.secretAccessKey,
      },
    });
    await store.put("payloads/p/a", new TextEncoder().encode("hello"));
    expect(await store.head("payloads/p/a")).toMatchObject({ size: 5 });
    expect((await store.list("payloads/p/")).items).toEqual(["payloads/p/a"]);
    expect(await store.head("payloads/p/missing")).toBeNull();
  });
  // Supabase Storage rejects keys outside a small ASCII set; errtraq's keys stay inside it.
  blobStoreContract(makeStore, { asciiKeysOnly: true });
  // The Parquet subject index over Supabase's S3 semantics: whole-object puts, listing and range reads.
  subjectIndexContract(
    "parquet on Supabase Storage",
    async () =>
      (await parquetIndexFixture(undefined, { blobs: await makeStore() }))
        .index,
  );
  it("accepts the key shapes errtraq builds (Supabase refuses a percent sign in a key)", async () => {
    const store = await makeStore();
    const staged = `envelopes/1/2024-01-02T03:04:05.678Z/${"a".repeat(32)}/${randomUUID()}`;
    const manifest = manifestBlobKey(
      "1" as never,
      "b".repeat(40),
      "2024-01-02T03:04:05.678Z",
    );
    const overflow = overflowManifestKey("1", 7, randomUUID(), 0);
    for (const key of [staged, manifest, overflow])
      await store.put(key, new TextEncoder().encode("x"));
    expect((await store.list("envelopes/")).items).toEqual([staged]);
    expect((await store.list("artifacts/manifests/")).items).toEqual([
      manifest,
    ]);
    expect((await store.list("archive-overflow/")).items).toEqual([overflow]);
    expect(await store.head(staged)).toMatchObject({ size: 1 });
  });
  it("uploads unknown-length multipart and empty streams", async () => {
    const store = await makeStore();
    const chunk = new Uint8Array(5 * 1024 * 1024).fill(7);
    await store.put(
      "big",
      new ReadableStream({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      }),
    );
    expect((await store.head("big"))?.size).toBe(chunk.length + 3);
    const tail = await store.get("big", {
      range: { offset: chunk.length, length: 3 },
    });
    expect(new Uint8Array(await new Response(tail).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    await store.put(
      "empty",
      new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    );
    expect((await store.head("empty"))?.size).toBe(0);
  }, 30000);
});
