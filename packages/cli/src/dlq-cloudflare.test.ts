import { describe, expect, it } from "vitest";
import { createCloudflareDeadLetterSource } from "./dlq-cloudflare.js";
import { replayDeadLetters } from "./dlq-replay.js";

const account = "0123456789abcdef0123456789abcdef";
interface Body {
  batch_size: number;
  messages: { body: string; content_type: string }[];
  acks: { lease_id: string }[];
  retries: { lease_id: string }[];
}
interface Held {
  id: string;
  lease: string;
  body: string;
  leased: boolean;
}
/** The Cloudflare Queues HTTP API for one source queue and its dead-letter queue. */
function fakeCloudflare(
  options: { sendStatus?: number; ackCount?: number } = {},
) {
  const dlq: Held[] = ["a", "b", "c"].map((body, i) => ({
    id: `m${i}`,
    lease: `lease-${i}`,
    body,
    leased: false,
  }));
  const sent: { body: string; content_type: string }[] = [];
  const calls: string[] = [];
  const fetcher = (async (url: unknown, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(
      `/client/v4/accounts/${account}`,
      "",
    );
    calls.push(`${init?.method} ${path}`);
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer cf-token",
    );
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Body)
      : ({} as Body);
    const json = (result: unknown, status = 200) =>
      new Response(
        JSON.stringify(
          status < 300
            ? { success: true, result }
            : {
                success: false,
                errors: [{ code: 10000, message: "secret detail" }],
              },
        ),
        { status },
      );
    if (path === "/queues")
      return Response.json({
        success: true,
        result: [
          { queue_id: "q-main", queue_name: "app-shared" },
          { queue_id: "q-dlq", queue_name: "app-shared-dlq" },
        ],
        result_info: { total_pages: 1 },
      });
    if (path === "/queues/q-dlq/messages/pull") {
      const batch = dlq.filter((m) => !m.leased).slice(0, body.batch_size);
      for (const m of batch) m.leased = true;
      return json({
        message_backlog_count: 0,
        messages: batch.map((m) => ({
          id: m.id,
          lease_id: m.lease,
          body: m.body,
        })),
      });
    }
    if (path === "/queues/q-main/messages/batch") {
      if (options.sendStatus) return json({}, options.sendStatus);
      sent.push(...body.messages);
      return json({});
    }
    if (path === "/queues/q-dlq/messages/ack") {
      for (const ack of body.acks as { lease_id: string }[])
        dlq.splice(
          dlq.findIndex((m) => m.lease === ack.lease_id),
          1,
        );
      for (const retry of body.retries as { lease_id: string }[])
        for (const m of dlq) if (m.lease === retry.lease_id) m.leased = false;
      return json({
        ackCount: options.ackCount ?? body.acks.length,
        retryCount: body.retries.length,
      });
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { fetcher, dlq, sent, calls };
}
const open = (world: ReturnType<typeof fakeCloudflare>) =>
  createCloudflareDeadLetterSource({
    accountId: account,
    token: "cf-token",
    sourceName: "app-shared",
    deadLetterName: "app-shared-dlq",
    fetch: world.fetcher,
  });

describe("Cloudflare dead-letter replay", () => {
  it("a dry run pulls and returns the messages, sending and acknowledging nothing", async () => {
    const world = fakeCloudflare();
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: false,
    });
    expect(report.found).toMatchObject({ count: 3, exact: true });
    expect(world.sent).toEqual([]);
    expect(world.dlq).toHaveLength(3);
    expect(world.dlq.every((m) => !m.leased)).toBe(true);
    expect(world.calls).not.toContain("POST /queues/q-main/messages/batch");
  });

  it("execute sends text messages to the source queue, then acknowledges them", async () => {
    const world = fakeCloudflare();
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: true,
    });
    expect(report).toMatchObject({ moved: 3, duplicated: 0, returned: 0 });
    expect(world.sent).toEqual([
      { body: "a", content_type: "text" },
      { body: "b", content_type: "text" },
      { body: "c", content_type: "text" },
    ]);
    expect(world.dlq).toEqual([]);
    expect(
      world.calls.indexOf("POST /queues/q-main/messages/batch"),
    ).toBeLessThan(world.calls.indexOf("POST /queues/q-dlq/messages/ack"));
  });

  it("a refused send returns the messages and prints no API text", async () => {
    const world = fakeCloudflare({ sendStatus: 500 });
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.failure).toBe(
      "Cloudflare Queues send messages failed (HTTP 500 code 10000)",
    );
    expect(JSON.stringify(report)).not.toContain("secret detail");
    expect(JSON.stringify(report)).not.toContain("cf-token");
    expect(world.dlq).toHaveLength(3);
    expect(world.dlq.every((m) => !m.leased)).toBe(true);
  });

  it("counts a message the acknowledgement missed as a duplicate", async () => {
    const world = fakeCloudflare({ ackCount: 2 });
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(2);
    expect(report.duplicated).toBe(1);
  });

  it("names the missing queue when the dead-letter queue is not in the account", async () => {
    const world = fakeCloudflare();
    await expect(
      createCloudflareDeadLetterSource({
        accountId: account,
        token: "cf-token",
        sourceName: "app-shared",
        deadLetterName: "app-other-dlq",
        fetch: world.fetcher,
      }),
    ).rejects.toThrow("Cloudflare Queues find queue failed (HTTP 404)");
  });
});
