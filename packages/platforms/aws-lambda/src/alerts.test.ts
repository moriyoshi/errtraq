import { alertPlatformScenario } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandler } from "./handler.js";

const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

/** M7d: the Lambda handler's alert wiring, from an ingested event to the channel request. */
afterEach(() => vi.unstubAllGlobals());

describe("Lambda alerts", () => {
  it("publishes from the consumer and delivers from the notifier", async () => {
    const s = await alertPlatformScenario();
    // The notifier's sender calls the global `fetch`; the channel host answers from the fake.
    vi.stubGlobal("fetch", s.fetch);
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "direct",
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer({
      Records: [],
      ...s.pushEvent([await s.ingest(1, "lambda alert")]),
    });
    expect(s.sent.map((item) => item.topic)).toEqual(["notifications"]);
    // The notifier holds the store and the queue only: no blob, no volatile KV (its grants).
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: s.alerts,
      secretSource: s.secrets,
      // The last-fired time of a rule (`alert:last:<ruleId>`) is a durable-group write: the
      // store's KV facet here, or the stack's `durableKv`.
      adapters: { store: s.store, queue: s.queue },
      logger: logger(),
    });
    const results = (await notifier({
      Records: [],
      ...s.pushEvent(s.notifications()),
    })) as { action: string }[];
    expect(results.map((r) => r.action)).toEqual(["ack"]);
    // The last-fired time of the one rule (id "new") the scenario defines.
    expect(await s.store.kv.get("alert:last:new")).toMatch(/^\d{4}-\d\d-\d\dT/);
    const urls = s.fetch.mock.calls.map((call) => String(call[0])).sort();
    expect(urls).toEqual([
      "https://chat.example.test/services/abc",
      "https://hooks.example.test/errtraq",
    ]);
    const webhook = s.fetch.mock.calls.find((call) =>
      String(call[0]).startsWith("https://hooks."),
    );
    expect(webhook).toBeDefined();
    expect(
      ((webhook ?? [])[1] as { headers: Record<string, string> }).headers,
    ).toHaveProperty("sentry-hook-signature");
    expect([...new Set(s.secrets.reads)].sort()).toEqual([
      "alerts/chat-url",
      "alerts/hook-secret",
      "alerts/hook-url",
    ]);
  });
  it("records nothing when the stack left the last-fired grants out", async () => {
    const s = await alertPlatformScenario();
    vi.stubGlobal("fetch", s.fetch);
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "direct",
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer({
      Records: [],
      ...s.pushEvent([await s.ingest(1, "lambda alert")]),
    });
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: { ...s.alerts, lastFired: false },
      secretSource: s.secrets,
      adapters: { store: s.store, queue: s.queue },
      logger: logger(),
    });
    const results = (await notifier({
      Records: [],
      ...s.pushEvent(s.notifications()),
    })) as { action: string }[];
    // Delivered all the same, nothing recorded.
    expect(results.map((r) => r.action)).toEqual(["ack"]);
    expect(s.fetch).toHaveBeenCalled();
    expect(await s.store.kv.get("alert:last:new")).toBeNull();
  });
  it("does not evaluate in the grouped consumer, only in the record role", async () => {
    const s = await alertPlatformScenario();
    // Grouped recording hands records on; the consumer never learns `isNew`, so it publishes none.
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "grouped",
      alerts: s.alerts,
      adapters: { blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer({
      Records: [],
      ...s.pushEvent([await s.ingest(2, "grouped")]),
    });
    expect(s.sent.map((item) => item.topic)).toEqual(["record"]);
    const record = createHandler({
      roles: ["record"],
      http: [],
      recordMode: "grouped",
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await record({
      Records: [],
      ...s.pushEvent(
        s.sent
          .filter((item) => item.topic === "record")
          .map((item, i) => ({
            id: `r${i}`,
            topic: "record",
            attempt: 1,
            message: item.message,
          })),
      ),
    });
    expect(s.sent.map((item) => item.topic)).toEqual([
      "record",
      "notifications",
    ]);
  });
  it("refuses a notifier without the alerts section or a secret source", () => {
    const s = { queue: {} as never, store: {} as never };
    expect(() =>
      createHandler({ roles: ["notifier"], http: [], adapters: s }),
    ).toThrow("The notifier needs the stack's alerts and a secret source");
  });
  it("keeps loopback unreachable without the test-only sender option", async () => {
    const s = await alertPlatformScenario();
    const log = logger();
    const global = vi.spyOn(globalThis, "fetch");
    const secrets = {
      read: async () => "http://127.0.0.1:9/hook",
    };
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "direct",
      alerts: s.alerts,
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer({
      Records: [],
      ...s.pushEvent([await s.ingest(3, "loopback")]),
    });
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: s.alerts,
      secretSource: secrets,
      adapters: { store: s.store, queue: s.queue },
      logger: log,
    });
    const results = (await notifier({
      Records: [],
      ...s.pushEvent(s.notifications()),
    })) as { action: string }[];
    // A policy refusal is permanent: acknowledged, logged by channel and class, never fetched.
    expect(results.map((r) => r.action)).toEqual(["ack"]);
    expect(global).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      "Alert delivery failed permanently",
      expect.objectContaining({ reason: "policy" }),
    );
    global.mockRestore();
  });
});
