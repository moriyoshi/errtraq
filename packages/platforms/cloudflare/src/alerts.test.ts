import { alertPlatformScenario } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHandler,
  type QueueBatchLike,
  type WorkerHandler,
} from "./app.js";

const call = (h: WorkerHandler, url: string, init?: RequestInit) =>
  h.fetch(new Request(url, init));
const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});
const batch = (deliveries: unknown[]): QueueBatchLike =>
  Object.assign({ queue: "errtraq", messages: [] }, { deliveries });

/** M7d: the Workers handler's alert wiring (direct recording only), from an event to the channel request. */
afterEach(() => vi.unstubAllGlobals());

describe("Workers alerts", () => {
  it("publishes from the consumer and delivers from the notifier", async () => {
    const s = await alertPlatformScenario();
    // The notifier's sender calls the global `fetch`; the channel host answers from the fake.
    vi.stubGlobal("fetch", s.fetch);
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer.queue(batch([await s.ingest(1, "workers alert")]));
    expect(s.sent.map((item) => item.topic)).toEqual(["notifications"]);
    // The notifier Worker is bound to the store and the queue only.
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: s.alerts,
      secretSource: s.secrets,
      adapters: { store: s.store, queue: s.queue },
      logger: logger(),
    });
    await notifier.queue(batch(s.notifications()));
    expect(s.fetch.mock.calls.map((call) => String(call[0])).sort()).toEqual([
      "https://chat.example.test/services/abc",
      "https://hooks.example.test/errtraq",
    ]);
    expect([...new Set(s.secrets.reads)].sort()).toEqual([
      "alerts/chat-url",
      "alerts/hook-secret",
      "alerts/hook-url",
    ]);
  });
  it("refuses a notifier without the alerts section or a secret source", () => {
    expect(() =>
      createHandler({
        roles: ["notifier"],
        http: [],
        adapters: { store: {} as never, queue: {} as never },
      }),
    ).toThrow("The notifier needs the stack's alerts and a secret source");
  });
  it("retries a notification on a Worker that has no notifier role", async () => {
    const s = await alertPlatformScenario();
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer.queue(batch([await s.ingest(2, "misrouted")]));
    // A Worker without the role keeps the retry-until-dead-letter behaviour for the topic.
    const results: { action: string }[] = [];
    const inner = s.queue.push as unknown as {
      handle: (
        event: unknown,
        handler: unknown,
      ) => Promise<{ action: string }[]>;
    };
    const queue = {
      ...s.queue,
      push: {
        handle: async (event: unknown, handler: unknown) => {
          const out = await inner.handle(event, handler);
          results.push(...out);
          return out;
        },
      },
    } as unknown as typeof s.queue;
    const other = createHandler({
      roles: ["consumer"],
      http: [],
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue },
      logger: logger(),
    });
    await other.queue(batch(s.notifications()));
    expect(results.map((r) => r.action)).toEqual(["retry"]);
  });
  it("keeps loopback unreachable without the test-only sender option", async () => {
    const s = await alertPlatformScenario();
    const log = logger();
    const global = vi.spyOn(globalThis, "fetch");
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer.queue(batch([await s.ingest(3, "loopback")]));
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: s.alerts,
      secretSource: { read: async () => "http://127.0.0.1:9/hook" },
      adapters: { store: s.store, queue: s.queue },
      logger: log,
    });
    await notifier.queue(batch(s.notifications()));
    expect(global).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      "Alert delivery failed permanently",
      expect.objectContaining({ reason: "policy" }),
    );
    global.mockRestore();
  });

  it("forwards the version protocol of the rules API through its CORS policy", async () => {
    const s = await alertPlatformScenario();
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      alerts: s.alerts,
      cors: { origins: ["https://ui.example.test"] },
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    const origin = "https://ui.example.test";
    const url = "https://service.test/api/0/projects/org/a/rules/1/";
    const preflight = await call(handler, url, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "DELETE",
        "access-control-request-headers": "authorization,if-match",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "DELETE",
    );
    expect(
      preflight.headers.get("access-control-allow-headers")?.toLowerCase(),
    ).toContain("if-match");
    const read = await call(handler, url, { headers: { origin } });
    expect(read.headers.get("access-control-expose-headers")).toContain("ETag");
  });
});
