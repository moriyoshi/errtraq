import { randomUUID } from "node:crypto";
import type {
  IssueId,
  Occurrence,
  ProjectId,
  StoredEvent,
} from "@moriyoshi/errtraq-core";
import { RecordGroupTooLarge, RecordHandler } from "@moriyoshi/errtraq-core";
import { FirestoreRestClient } from "@moriyoshi/errtraq-firestore-rest";
import {
  activeStoreContract,
  MemoryBlobStore,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { FirestoreStore } from "./runtime.js";

// Opt-in: set ERRTRAQ_FIRESTORE_EMULATOR (or FIRESTORE_EMULATOR_HOST) to host:port of the
// Cloud SDK Firestore emulator. The emulator ignores indexes; coverage is proved offline.
const host =
  process.env.ERRTRAQ_FIRESTORE_EMULATOR ?? process.env.FIRESTORE_EMULATOR_HOST;
if (host && !/^(127\.0\.0\.1|localhost):\d+$/.test(host))
  throw new Error("Firestore emulator must be loopback host:port");

// Each store gets its own project id so documents never collide between tests.
async function makeStore() {
  const store = new FirestoreStore({
    client: new FirestoreRestClient({
      projectId: `errtraq-${randomUUID().slice(0, 8)}`,
      endpoint: `http://${host}`,
      requestTimeoutMs: 60000,
      transactionTimeoutMs: 120000,
      maxTransactionAttempts: 200,
    }),
  });
  await store.migrate();
  return store;
}

describe.skipIf(!host)("Firestore store emulator", () => {
  // The emulator serialises contended transactions far below real Firestore (200 concurrent
  // increments were exact there, TODO.md "hot KV counter"); 50 never finish within 120 s.
  activeStoreContract(makeStore, { parallelIncrements: 10 });
  it("rejects a large transaction atomically and records its deliveries in bounded groups", async () => {
    const store = await makeStore();
    const projectId = "1" as ProjectId;
    const issueId = "large-issue" as IssueId;
    // The record handler drops deliveries of a project that does not exist.
    await store.projects.put({
      id: projectId,
      orgId: "org" as never,
      slug: "large",
      name: "large",
      retentionDays: 30,
    });
    const at = "2024-01-01T00:00:01.000Z" as StoredEvent["receivedAt"];
    const wide = Array.from({ length: 13 }, () =>
      btoa(
        String.fromCharCode(...crypto.getRandomValues(new Uint8Array(60000))),
      ),
    ).join("");
    const group = Array.from({ length: 10 }, (_, i) => {
      const eventId = `large${i}` as StoredEvent["eventId"];
      const occurrence: Occurrence = {
        projectId,
        issueId,
        eventId,
        fingerprint: "fp",
        receivedAt: at,
        timestamp: at,
        title: "t",
        culprit: "",
        level: "error",
        type: "e",
        metadata: {},
      };
      const event: StoredEvent = {
        projectId,
        issueId,
        eventId,
        receivedAt: at,
        timestamp: at,
        level: "error",
        tags: {},
        payload: { wide },
      };
      return { occurrence, event };
    });
    await expect(store.recordEvents(group)).rejects.toBeInstanceOf(
      RecordGroupTooLarge,
    );
    expect(await store.issues.get(projectId, issueId)).toBeNull();
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const handler = new RecordHandler({
      store,
      blobs: new MemoryBlobStore(),
      logger,
    });
    const deliveries = group.map((input, i) => ({
      id: String(i),
      topic: "record",
      attempt: 1,
      message: {
        key: input.event.eventId,
        groupKey: issueId,
        body: { version: 1, ...input },
      },
    }));
    expect(
      (await handler.handle(deliveries)).every((row) => row.action === "ack"),
    ).toBe(true);
    expect((await store.issues.get(projectId, issueId))?.count).toBe(10);
  }, 120000);
  it("counts exactly under concurrent recordOccurrence on one issue", async () => {
    const store = await makeStore();
    const project = "1" as ProjectId;
    const issueId = "i1" as IssueId;
    const at = "2024-01-01T00:00:01.000Z" as StoredEvent["receivedAt"];
    const make = (i: number): [Occurrence, StoredEvent] => {
      const eventId = `c${i}` as StoredEvent["eventId"];
      return [
        {
          projectId: project,
          issueId,
          eventId,
          fingerprint: "fp",
          receivedAt: at,
          timestamp: at,
          title: "t",
          culprit: "c",
          level: "error",
          type: "e",
          metadata: {},
        },
        {
          projectId: project,
          eventId,
          issueId,
          timestamp: at,
          receivedAt: at,
          level: "error",
          tags: {},
          payload: {},
        },
      ];
    };
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => store.recordEvent(...make(i))),
    );
    expect((await store.issues.get(project, issueId))?.count).toBe(50);
  });
});
