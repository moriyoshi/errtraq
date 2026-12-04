import { describe, expect, it } from "vitest";
import { createPubSubDeadLetterSource } from "./dlq-pubsub.js";
import { replayDeadLetters } from "./dlq-replay.js";

const topic = "projects/example-project/topics/app-record";
const subscription = "projects/example-project/subscriptions/app-record-dlq";
interface Body {
  maxMessages: number;
  messages: Record<string, unknown>[];
  ackIds: string[];
  ackDeadlineSeconds: number;
}
interface Held {
  ackId: string;
  data: string;
  attributes: Record<string, string>;
  orderingKey?: string;
  leased: boolean;
}
/** A Pub/Sub stand-in with one pull subscription and one topic; every call is recorded in order. */
function fakePubSub(
  options: { publishStatus?: number; ackStatus?: number } = {},
) {
  const dlq: Held[] = ["a", "b", "c"].map((name, i) => ({
    ackId: `ack-${i}`,
    data: btoa(name),
    attributes: {
      "errtraq-topic": "record",
      CloudPubSubDeadLetterSourceDeliveryCount: "5",
      CloudPubSubDeadLetterSourceSubscription: "app-record",
    },
    ...(i === 0 ? { orderingKey: "k1" } : {}),
    leased: false,
  }));
  const published: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const urls: string[] = [];
  const tokens = {
    getAccessToken: async () => "ya29.operator-token",
  };
  const fetcher = (async (url: unknown, init?: RequestInit) => {
    const text = String(url);
    urls.push(text);
    const verb = text.split(":").at(-1) as string;
    calls.push(verb);
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer ya29.operator-token",
    );
    const body = JSON.parse(String(init?.body)) as Body;
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status });
    if (verb === "pull") {
      const batch = dlq.filter((m) => !m.leased).slice(0, body.maxMessages);
      for (const m of batch) m.leased = true;
      return json({
        receivedMessages: batch.map((m) => ({
          ackId: m.ackId,
          message: {
            data: m.data,
            attributes: m.attributes,
            ...(m.orderingKey ? { orderingKey: m.orderingKey } : {}),
          },
        })),
      });
    }
    if (verb === "publish") {
      if (options.publishStatus)
        return json(
          { error: { status: "UNAVAILABLE" } },
          options.publishStatus,
        );
      published.push(...body.messages);
      return json({
        messageIds: body.messages.map((_: unknown, i: number) => `${i}`),
      });
    }
    if (verb === "acknowledge") {
      if (options.ackStatus) return json({}, options.ackStatus);
      for (const id of body.ackIds)
        dlq.splice(
          dlq.findIndex((m) => m.ackId === id),
          1,
        );
      return json({});
    }
    if (verb === "modifyAckDeadline") {
      expect(body.ackDeadlineSeconds).toBe(0);
      for (const id of body.ackIds)
        for (const m of dlq) if (m.ackId === id) m.leased = false;
      return json({});
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { fetcher, tokens, dlq, published, calls, urls };
}
const open = (world: ReturnType<typeof fakePubSub>) =>
  createPubSubDeadLetterSource({
    tokens: world.tokens,
    topic,
    subscription,
    region: "europe-west1",
    fetch: world.fetcher,
  });

describe("Pub/Sub dead-letter replay", () => {
  it("a dry run pulls, counts and returns every message unacknowledged", async () => {
    const world = fakePubSub();
    const report = await replayDeadLetters(open(world), {
      max: 100,
      execute: false,
    });
    expect(report.found).toMatchObject({ count: 3, exact: true });
    expect(world.dlq).toHaveLength(3);
    expect(world.dlq.every((m) => !m.leased)).toBe(true);
    expect(world.published).toEqual([]);
    expect(world.calls).not.toContain("acknowledge");
    expect(world.calls).not.toContain("publish");
  });

  it("execute publishes to the source topic, then acknowledges", async () => {
    const world = fakePubSub();
    const report = await replayDeadLetters(open(world), {
      max: 100,
      execute: true,
    });
    expect(report).toMatchObject({ moved: 3, duplicated: 0, returned: 0 });
    expect(world.dlq).toEqual([]);
    expect(world.published).toHaveLength(3);
    expect(world.calls.indexOf("publish")).toBeLessThan(
      world.calls.indexOf("acknowledge"),
    );
  });

  it("forwards data, attributes and the ordering key, without the dead-letter bookkeeping attributes", async () => {
    const world = fakePubSub();
    await replayDeadLetters(open(world), { max: 100, execute: true });
    expect(world.published[0]).toEqual({
      data: btoa("a"),
      attributes: { "errtraq-topic": "record" },
      orderingKey: "k1",
    });
    // Ordered messages go to the region's endpoint, as the producer sends them.
    expect(world.urls.find((u) => u.endsWith(`${topic}:publish`))).toBe(
      `https://europe-west1-pubsub.googleapis.com/v1/${topic}:publish`,
    );
  });

  it("a failed publish returns the messages and acknowledges nothing", async () => {
    const world = fakePubSub({ publishStatus: 503 });
    const report = await replayDeadLetters(open(world), {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.failure).toBe(
      "Pub/Sub publish failed (HTTP 503 UNAVAILABLE)",
    );
    expect(world.calls).not.toContain("acknowledge");
    expect(world.calls).toContain("modifyAckDeadline");
    expect(world.dlq).toHaveLength(3);
    expect(world.dlq.every((m) => !m.leased)).toBe(true);
  });

  it("counts messages published but not acknowledged as duplicates", async () => {
    const world = fakePubSub({ ackStatus: 500 });
    const report = await replayDeadLetters(open(world), {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.duplicated).toBe(3);
    expect(world.published).toHaveLength(3);
    expect(world.dlq).toHaveLength(3);
  });

  it("respects --max", async () => {
    const world = fakePubSub();
    const report = await replayDeadLetters(open(world), {
      max: 2,
      execute: true,
    });
    expect(report.moved).toBe(2);
    expect(world.dlq).toHaveLength(1);
  });
});
