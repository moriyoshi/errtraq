import { fakeCatalog } from "../packages/adapters/archive-iceberg/src/native/test-support/fake-catalog.js";
import { fakeR2 } from "../packages/adapters/archive-iceberg/src/native/test-support/fake-r2.js";
import { create as createArchive } from "../packages/adapters/archive-iceberg/src/workers.js";
import { S3BlobStore } from "../packages/adapters/blob-s3/src/runtime.js";
import { DynamoKV } from "../packages/adapters/kv-dynamodb/src/runtime.js";
import { SqsQueue } from "../packages/adapters/queue-sqs/src/runtime.js";
import { DynamoStore } from "../packages/adapters/store-dynamodb/src/runtime.js";
export default {
  async fetch(_request: Request, env: { ENDPOINT: string }) {
    const environment = {
      AWS_ACCESS_KEY_ID: "fixture",
      AWS_SECRET_ACCESS_KEY: "fixture",
    };
    const blob = new S3BlobStore({
      allowedPrefixes: [""],
      bucket: "bucket",
      region: "us-east-1",
      endpoint: env.ENDPOINT,
      forcePathStyle: true,
      credentials: () => ({
        accessKeyId: "fixture",
        secretAccessKey: "fixture",
      }),
    });
    const queue = new SqsQueue({
      region: "us-east-1",
      environment,
      endpoint: env.ENDPOINT,
      bindings: { URL: `${env.ENDPOINT}/queue` },
      topics: { ingest: { physical: "shared", producerBinding: "URL" } },
      consumers: [
        {
          physical: "shared",
          topics: ["ingest"],
          eventSource: "arn:aws:sqs:us-east-1:123456789012:test",
        },
      ],
    });
    const kv = new DynamoKV({
      table: "table",
      region: "us-east-1",
      environment,
      endpoint: env.ENDPOINT,
    });
    await blob.put("object", new Uint8Array([1]));
    await queue.producer.send("ingest", [{ key: "key", body: 1 }]);
    await kv.put("key", "value");
    const store = new DynamoStore({
      table: "store",
      region: "us-east-1",
      environment,
      endpoint: env.ENDPOINT,
    });
    await store.migrate();
    if ((await store.projects.getKey("missing")) !== null)
      throw new Error("Unexpected store key");
    const result = await queue.push.handle(
      {
        Records: [
          {
            messageId: "id",
            receiptHandle: "receipt",
            body: JSON.stringify({
              topic: "ingest",
              message: { key: "key", body: 1 },
            }),
            attributes: { ApproximateReceiveCount: "1" },
            eventSourceARN: "arn:aws:sqs:us-east-1:123456789012:test",
          },
        ],
      },
      async (batch) =>
        batch.map((item) => ({
          deliveryId: item.id,
          action: "retry" as const,
          delaySec: 2,
        })),
    );
    if (result.batchItemFailures[0]?.itemIdentifier !== "id")
      throw new Error("Unexpected queue failure result");
    // The native Workers archive (`r2CatalogArchive`): built from its delivered bindings over an
    // in-memory R2 bucket and Iceberg REST catalog (no network), then a write and a read, which
    // run the Parquet and Avro writers and readers in workerd.
    const catalog = fakeCatalog({ refuseMetricsProperties: true });
    const archive = createArchive({
      config: { accountId: "0123456789abcdef0123456789abcdef" },
      environment: {
        ERRTRAQ_ARCHIVE_BUCKET: "wh",
        ERRTRAQ_ARCHIVE_CATALOG_URI: "http://fake.test",
        ERRTRAQ_ARCHIVE_WAREHOUSE: "w",
      },
      bindings: {
        ERRTRAQ_ARCHIVE_R2: fakeR2().bucket,
        ERRTRAQ_ARCHIVE_CATALOG_TOKEN: "token",
        fetch: catalog.handler,
        orphanGraceFloorMs: 1_200_000,
      },
      dependencies: {},
    } as unknown as Parameters<typeof createArchive>[0]);
    await archive.append({
      batchId: "b1",
      dayRange: ["2024-03-01", "2024-03-01"],
      rows: [
        {
          projectId: "p1",
          eventId: "e1",
          issueId: "i1",
          timestamp: "2024-03-01T00:00:01.000Z",
          receivedAt: "2024-03-01T00:00:01.000Z",
          level: "error",
          tags: {},
          event: { event_id: "e1" },
        },
      ],
    } as unknown as Parameters<typeof archive.append>[0]);
    if (!(await archive.hasBatch("b1", ["2024-03-01", "2024-03-01"] as never)))
      throw new Error("The archive lost the batch it appended");
    if (!(await archive.getEvent("p1" as never, "e1" as never)))
      throw new Error("The archive cannot read the event it appended");
    return new Response("ok");
  },
};
