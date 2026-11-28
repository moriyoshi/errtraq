import { randomUUID } from "node:crypto";
import { signAwsRequest } from "@moriyoshi/errtraq-aws-signing";
import {
  blobStoreContract,
  fixtureLease,
  parquetIndexFixture,
  subjectIndexContract,
} from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it } from "vitest";
import { S3BlobStore } from "./runtime.js";

const endpoint = process.env.ERRTRAQ_S3_EMULATOR;
const local = endpoint ? new URL(endpoint) : undefined;
if (local && (local.protocol !== "http:" || local.hostname !== "127.0.0.1"))
  throw new Error("S3 contract endpoint must be loopback");
const active: { bucket: string; store: S3BlobStore }[] = [];
const credentials = { accessKeyId: "emulator", secretAccessKey: "emulator" };
async function bucketRequest(bucket: string, method: string) {
  const signed = await signAwsRequest({
    url: `${endpoint}/${bucket}`,
    method,
    ...credentials,
    service: "s3",
    region: "us-east-1",
  });
  const response = await fetch(signed.url, { method, headers: signed.headers });
  if (!response.ok)
    throw new Error(`Bucket ${method} failed (${response.status})`);
}

async function makeStore() {
  const bucket = `errtraq-${randomUUID().replaceAll("-", "")}`;
  await bucketRequest(bucket, "PUT");
  const store = new S3BlobStore({
    allowedPrefixes: [""],
    bucket,
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: () => credentials,
  });
  active.push({ bucket, store });
  return store;
}

describe.skipIf(!endpoint)("S3 emulator", () => {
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
  blobStoreContract(makeStore);
  // The Parquet subject index over real S3 semantics: whole-object puts, listing and range reads.
  subjectIndexContract(
    "parquet on S3",
    async () =>
      (await parquetIndexFixture(undefined, { blobs: await makeStore() }))
        .index,
  );
  it("lists, compacts and reads back concurrent subject index appends", async () => {
    const { index } = await parquetIndexFixture(undefined, {
      blobs: await makeStore(),
    });
    const project = "1" as never;
    const key = { field: "email" as const, version: "n1.p1", digest: "d" };
    const entry = (n: number) => ({
      projectId: project,
      subject: key,
      issueId: "i" as never,
      eventId: `e${String(n).padStart(3, "0")}` as never,
      receivedAt: "2024-01-01T00:00:01.000Z" as never,
    });
    await Promise.all(
      Array.from({ length: 40 }, (_, n) =>
        index.append([entry(n)], [`delivery-${n}`]),
      ),
    );
    const read = async () =>
      (
        await index.lookup(
          project,
          [key],
          "2024-01-02T00:00:00.000Z" as never,
          {
            limit: 100,
          },
        )
      ).items.length;
    expect(await read()).toBe(40);
    await index.compact(project, "2024-01-01" as never, fixtureLease(project));
    expect(await read()).toBe(40);
  }, 30000);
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
