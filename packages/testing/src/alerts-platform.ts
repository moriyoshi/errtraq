import {
  type AlertsStackConfig,
  type BatchHandler,
  type BatchResult,
  bootstrapProject,
  type Delivery,
  type EventId,
  type Message,
  type ProjectId,
  type Queue,
  validateAlertRules,
} from "@moriyoshi/errtraq-core";
import { vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore, MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const eventId = (n: number) => n.toString(16).padStart(32, "0") as EventId;

/** What a function platform's alert test needs: the ports, a queue that records, a fake channel. */
export interface AlertPlatformScenario {
  store: MemoryActiveStore;
  kv: MemoryKV;
  blob: MemoryBlobStore;
  projectId: ProjectId;
  /** The stack's `alerts` section: one webhook channel `hook` (signed) and one `chat` (Slack). */
  alerts: AlertsStackConfig;
  /** The secret source the notifier reads the channel references through; counts its reads. */
  secrets: { read: (identifier: string) => Promise<string>; reads: string[] };
  /** The queue adapter: records every `send`, and its push source feeds `{ deliveries }` events. */
  queue: Queue;
  /** Everything the producers sent, in order. */
  sent: { topic: string; message: Message }[];
  /** The fake `fetch` the notifier's sender uses (a channel receiver that answers 200). */
  fetch: ReturnType<typeof vi.fn>;
  /** An `ingest` delivery whose envelope holds one event with this message (the blob is stored). */
  ingest(n: number, message: string): Promise<Delivery>;
  /** The messages the producers sent on `notifications`, as deliveries for the notifier. */
  notifications(): Delivery[];
  /** Run a push event the way each platform's push source would: `{ deliveries }`. */
  pushEvent(deliveries: Delivery[]): { deliveries: Delivery[] };
}

/**
 * A project with one `new-issue` rule that names both channels, memory adapters and a queue whose
 * push source hands `{ deliveries }` to the platform's dispatcher. The platform tests wrap the
 * queue in whatever shape the platform delivers (an SQS event, a Pub/Sub push, a Workers batch).
 */
export async function alertPlatformScenario(): Promise<AlertPlatformScenario> {
  const clock = new FakeClock();
  const store = new MemoryActiveStore();
  const kv = new MemoryKV(clock);
  const blob = new MemoryBlobStore();
  const { project } = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "a",
  });
  await store.projects.put({
    ...project,
    alertRules: validateAlertRules([
      {
        id: "new",
        name: "New issues",
        enabled: true,
        trigger: "new-issue",
        filters: {},
        channels: ["hook", "chat"],
        throttleSec: 60,
      },
    ]),
  });
  const alerts: AlertsStackConfig = {
    channels: {
      hook: {
        type: "webhook",
        urlRef: "alerts/hook-url",
        signingSecretRef: "alerts/hook-secret",
      },
      chat: { type: "slack", urlRef: "alerts/chat-url" },
    },
  };
  const values: Record<string, string> = {
    "alerts/hook-url": "https://hooks.example.test/errtraq",
    "alerts/hook-secret": "s3cret",
    "alerts/chat-url": "https://chat.example.test/services/abc",
  };
  const reads: string[] = [];
  const secrets = {
    reads,
    read: async (identifier: string) => {
      reads.push(identifier);
      const value = values[identifier];
      if (value === undefined) throw new Error("missing secret");
      return value;
    },
  };
  const sent: { topic: string; message: Message }[] = [];
  const queue = {
    capabilities: {
      delivery: "push",
      maxBytes: 1 << 20,
      delay: true,
      dlq: true,
      grouping: "none",
    },
    producer: {
      send: async (topic: string, messages: Message[]) => {
        for (const message of messages)
          sent.push({ topic, message: structuredClone(message) });
      },
    },
    push: {
      // The event is `{ deliveries }` (SQS, Workers) or a push request whose JSON body has them.
      handle: async (
        event: { deliveries?: Delivery[]; body?: string },
        handler: BatchHandler,
      ): Promise<BatchResult & { status: number }> => {
        const deliveries =
          event.deliveries ??
          (JSON.parse(event.body ?? "{}") as { deliveries: Delivery[] })
            .deliveries;
        return Object.assign(await handler(deliveries), { status: 204 });
      },
    },
  } as unknown as Queue;
  let seq = 0;
  return {
    store,
    kv,
    blob,
    projectId: project.id,
    alerts,
    secrets,
    queue,
    sent,
    fetch: vi.fn(async () => new Response(null, { status: 200 })),
    ingest: async (n, message) => {
      const blobKey = `envelopes/${project.id}/${++seq}`;
      const text = `{}\n{"type":"event"}\n${JSON.stringify({ event_id: eventId(n), message })}\n`;
      const bytes = new TextEncoder().encode(text);
      await blob.put(blobKey, bytes, { size: bytes.length });
      return {
        id: `d${seq}`,
        topic: "ingest",
        attempt: 1,
        message: {
          key: eventId(n),
          body: { projectId: project.id, blobKey, receivedAt: clock.now() },
        },
      };
    },
    notifications: () =>
      sent
        .filter((item) => item.topic === "notifications")
        .map((item, i) => ({
          id: `n${i}`,
          topic: "notifications",
          attempt: 1,
          message: item.message,
        })),
    pushEvent: (deliveries) => ({ deliveries }),
  };
}
