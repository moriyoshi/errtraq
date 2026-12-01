import {
  createCronHandler,
  ErasureSuppression,
  type EventId,
  HmacSubjectReducer,
  type ProjectId,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { erasureSuite } from "./erasure.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { IdentitySubjectReducer } from "./memory-subject.js";
import { FakeClock } from "./shared.js";

erasureSuite(async () => new MemoryActiveStore());

// The deployed case: an HMAC reducer and the default `raw` storage, so archived rows hold the
// plaintext and no digest equals it (real account, 2026-12-01: the archive was never masked).
describe("with an HMAC reducer and raw storage", () => {
  erasureSuite(async () => new MemoryActiveStore(), {
    reducer: new HmacSubjectReducer({
      secrets: { read: async () => "pepper-secret" },
      config: {
        fields: { email: "hmac", userId: "hmac" },
        peppers: [{ id: "p1", secretId: "pepper" }],
        writePepper: "p1",
      },
    }),
  });
});

const projectId = "1" as ProjectId;
const at = (iso: string) => iso as Timestamp;

describe("erasure suppression list", () => {
  const setup = () => {
    const kv = new MemoryKV(new FakeClock());
    return {
      kv,
      list: new ErasureSuppression(kv, "secret", new IdentitySubjectReducer()),
    };
  };
  const event = (receivedAt: string, user: object = {}, id = "e1") => ({
    projectId,
    eventId: id as EventId,
    receivedAt: at(receivedAt),
    user,
  });

  it("matches a subject up to and including the request time, per field and project", async () => {
    const { list } = setup();
    await list.publish(
      projectId,
      { kind: "email", value: "a@example.org" },
      at("2024-01-01T00:00:10.000Z"),
      "r1" as never,
    );
    const match = (receivedAt: string, user: object, project = projectId) =>
      list.matches({ ...event(receivedAt, user), projectId: project });
    expect(
      await match("2024-01-01T00:00:10.000Z", { email: "a@example.org" }),
    ).toBe(true);
    expect(
      await match("2024-01-01T00:00:09.000Z", { email: "a@example.org" }),
    ).toBe(true);
    expect(
      await match("2024-01-01T00:00:11.000Z", { email: "a@example.org" }),
    ).toBe(false);
    expect(
      await match("2024-01-01T00:00:00.000Z", { email: "b@example.org" }),
    ).toBe(false);
    // The same value in another field or another project is a different subject.
    expect(
      await match("2024-01-01T00:00:00.000Z", { username: "a@example.org" }),
    ).toBe(false);
    expect(
      await match(
        "2024-01-01T00:00:00.000Z",
        { email: "a@example.org" },
        "2" as ProjectId,
      ),
    ).toBe(false);
    expect(await match("2024-01-01T00:00:00.000Z", {})).toBe(false);
  });

  it("matches event ids at any time and keeps no plaintext in keys or values", async () => {
    const { kv, list } = setup();
    const put: string[] = [];
    const original = kv.put.bind(kv);
    kv.put = async (key, value, options) => {
      put.push(key, value);
      return original(key, value, options);
    };
    await list.publish(
      projectId,
      { kind: "email", value: "pii@example.org" },
      at("2024-01-01T00:00:10.000Z"),
      "r1" as never,
    );
    await list.publish(
      projectId,
      { kind: "eventIds", eventIds: ["abc" as EventId] },
      at("2024-01-01T00:00:10.000Z"),
      "r2" as never,
    );
    expect(put.join(" ")).not.toContain("pii@example.org");
    expect(
      await list.matches(event("2030-01-01T00:00:00.000Z", {}, "abc")),
    ).toBe(true);
    expect(
      await list.matches(event("2030-01-01T00:00:00.000Z", {}, "abd")),
    ).toBe(false);
  });

  it("never narrows a newer request and retracts only its own", async () => {
    const { list } = setup();
    const selector = { kind: "userId" as const, value: "u1" };
    await list.publish(
      projectId,
      selector,
      at("2024-01-02T00:00:00.000Z"),
      "new" as never,
    );
    await list.publish(
      projectId,
      selector,
      at("2024-01-01T00:00:00.000Z"),
      "old" as never,
    );
    const probe = event("2024-01-01T12:00:00.000Z", { id: "u1" });
    expect(await list.matches(probe)).toBe(true);
    await list.retract(projectId, selector, at("2024-01-01T00:00:00.000Z"));
    expect(await list.matches(probe)).toBe(true);
    await list.retract(projectId, selector, at("2024-01-02T00:00:00.000Z"));
    expect(await list.matches(probe)).toBe(false);
  });

  it("hashes a selector with the secret, per request", async () => {
    const { list } = setup();
    const other = new ErasureSuppression(
      new MemoryKV(),
      "other-secret",
      new IdentitySubjectReducer(),
    );
    const selector = { kind: "email" as const, value: "a@example.org" };
    const a = await list.hashSelector(projectId, "r1" as never, selector);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(await list.hashSelector(projectId, "r1" as never, selector));
    expect(a).not.toBe(
      await list.hashSelector(projectId, "r2" as never, selector),
    );
    expect(a).not.toBe(
      await other.hashSelector(projectId, "r1" as never, selector),
    );
    expect(a).not.toContain("example");
  });
});

describe("erasure-worker cron job", () => {
  it("runs the worker on its tick and only logs without one", async () => {
    const logs: string[] = [];
    const logger = {
      info() {},
      error() {},
      warn: (message: string) => void logs.push(message),
    };
    const fired = "2024-01-01T00:00:00.000Z" as Timestamp;
    const runs: Timestamp[] = [];
    const wired = createCronHandler(
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        run: async (at) => {
          runs.push(at as Timestamp);
          return { requests: 0, transitions: 0, completed: 0, blocked: 0 };
        },
      },
    );
    await wired("erasure-worker", fired);
    expect(runs).toEqual([fired]);
    expect(logs).toEqual([]);
    await createCronHandler(logger)("erasure-worker", fired);
    expect(logs).toEqual(["Cron job not implemented"]);
  });
});
