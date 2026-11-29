import { alertPlatformScenario } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandler } from "./app.js";

const call = (
  h: (request: Request) => Promise<Response>,
  url: string,
  init?: RequestInit,
) => h(new Request(url, init));
const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});
const push = (physical: string, deliveries: unknown[]) =>
  new Request(`https://service.test/_errtraq/push/${physical}`, {
    method: "POST",
    body: JSON.stringify({ deliveries }),
  });

/** M7d: the Cloud Run handler's alert wiring, from an ingested event to the channel request. */
afterEach(() => vi.unstubAllGlobals());

describe("Cloud Run alerts", () => {
  it("publishes from the consumer and delivers from the notifier", async () => {
    const s = await alertPlatformScenario();
    // The notifier's sender calls the global `fetch`; the channel host answers from the fake.
    vi.stubGlobal("fetch", s.fetch);
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "direct",
      alerts: s.alerts,
      queuePhysicals: ["ingest"],
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    expect(
      (await consumer(push("ingest", [await s.ingest(1, "cloud run alert")])))
        .status,
    ).toBe(204);
    expect(s.sent.map((item) => item.topic)).toEqual(["notifications"]);
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: s.alerts,
      secretSource: s.secrets,
      queuePhysicals: ["notifications"],
      adapters: { store: s.store, queue: s.queue },
      logger: logger(),
    });
    // A push for a queue this service does not consume is a 404.
    expect((await notifier(push("ingest", []))).status).toBe(404);
    expect(
      (await notifier(push("notifications", s.notifications()))).status,
    ).toBe(204);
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
  it("evaluates in the record role in grouped mode", async () => {
    const s = await alertPlatformScenario();
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "grouped",
      alerts: s.alerts,
      queuePhysicals: ["ingest"],
      adapters: { blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer(push("ingest", [await s.ingest(2, "grouped")]));
    expect(s.sent.map((item) => item.topic)).toEqual(["record"]);
    const record = createHandler({
      roles: ["record"],
      http: [],
      recordMode: "grouped",
      alerts: s.alerts,
      queuePhysicals: ["record"],
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await record(
      push(
        "record",
        s.sent
          .filter((item) => item.topic === "record")
          .map((item, i) => ({
            id: `r${i}`,
            topic: "record",
            attempt: 1,
            message: item.message,
          })),
      ),
    );
    expect(s.sent.map((item) => item.topic)).toEqual([
      "record",
      "notifications",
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
  it("keeps loopback unreachable without the test-only sender option", async () => {
    const s = await alertPlatformScenario();
    const log = logger();
    const global = vi.spyOn(globalThis, "fetch");
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "direct",
      alerts: s.alerts,
      queuePhysicals: ["ingest"],
      adapters: { store: s.store, blob: s.blob, kv: s.kv, queue: s.queue },
      logger: logger(),
    });
    await consumer(push("ingest", [await s.ingest(3, "loopback")]));
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      alerts: s.alerts,
      secretSource: { read: async () => "http://127.0.0.1:9/hook" },
      queuePhysicals: ["notifications"],
      adapters: { store: s.store, queue: s.queue },
      logger: log,
    });
    expect(
      (await notifier(push("notifications", s.notifications()))).status,
    ).toBe(204);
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
