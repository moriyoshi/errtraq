import { composeRoleWorkers } from "@moriyoshi/errtraq-http";
import {
  MemoryActiveStore,
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const clock = { now: () => "2026-12-01T00:00:00.000Z" as never };
const adapters = () => ({
  store: new MemoryActiveStore(),
  blob: new MemoryBlobStore(),
  kv: new MemoryKV(),
  queue: new MemoryQueue(),
  archive: new MemoryArchiveStore(),
});
const compose = (
  roles: Parameters<typeof composeRoleWorkers>[0]["roles"],
  extra: Partial<Parameters<typeof composeRoleWorkers>[0]> = {},
) =>
  composeRoleWorkers({ roles, adapters: adapters(), clock, logger, ...extra });
const delivery = (topic: string, id: string) =>
  ({ id, topic, message: { key: id, body: {} } }) as never;

describe("composeRoleWorkers", () => {
  it("hosts the archive worker, planner and retention on the archive role of an archive stack", () => {
    const workers = compose(["archive"]);
    expect(workers.archival).toBeDefined();
    expect(workers.consumes).toBe(true);
    expect(workers.stackArchive).toBe(true);
    expect([...workers.hostedJobs].sort()).toEqual([
      "archive-planner",
      "project-delete",
      "retention",
    ]);
  });
  it("splits the jobs: the cron role hosts the sweeps, and the planner only where the worker is", () => {
    const withArchive = compose(["cron"], { stackArchive: true });
    expect([...withArchive.hostedJobs].sort()).toEqual([
      "bundle-cleanup",
      "staged-recovery",
    ]);
    expect(withArchive.consumes).toBe(false);
    // Without an archive in the stack the cron role also runs retention, and never the planner.
    const without = compose(["cron"], { stackArchive: false });
    expect([...without.hostedJobs].sort()).toEqual([
      "bundle-cleanup",
      "project-delete",
      "retention",
      "staged-recovery",
    ]);
  });
  it("fails closed when a role lacks its adapters", () => {
    expect(() =>
      composeRoleWorkers({ roles: ["archive"], adapters: {}, clock, logger }),
    ).toThrow("Archive adapters are missing");
    expect(() =>
      composeRoleWorkers({ roles: ["notifier"], adapters: {}, clock, logger }),
    ).toThrow("The notifier needs the stack's alerts and a secret source");
    expect(() =>
      compose(["api"], {
        subjectIndex: { enabled: true } as never,
      }),
    ).toThrow("The subject index adapters or secret source are missing");
  });
  it("dispatches archive deliveries to the worker (an invalid one is acknowledged) and retries topics nothing consumes", async () => {
    const archive = compose(["archive"]);
    expect(
      await archive.dispatch([
        delivery("archive.project", "a"),
        delivery("ingest", "b"),
        delivery("unknown", "c"),
      ]),
    ).toEqual([
      { deliveryId: "b", action: "retry" },
      { deliveryId: "a", action: "ack" },
      { deliveryId: "c", action: "retry" },
    ]);
  });
});
