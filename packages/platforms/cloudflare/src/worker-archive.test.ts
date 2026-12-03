import type { DeployedPlan } from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import {
  archiveOrphanGraceFloorMs,
  DEFAULT_CRON_BUDGET_MS,
  ORPHAN_GRACE_MARGIN_MS,
} from "./app.js";
import { defineWorker } from "./worker.js";

/** A plan with an archive and a blob selection, each recording the bindings its `create` got. */
function setup() {
  const plan: DeployedPlan = {
    variables: undefined,
    selections: ["archive", "blob"].map((kind) => ({
      path: kind,
      id: `fake-${kind}`,
      kind: kind as "archive" | "blob",
      runtimeModule: `fake-${kind}`,
      config: {},
      dependsOn: {},
      bindings: [],
    })),
    topics: {},
    queueConsumers: [],
  };
  const seen: Record<string, Record<string, unknown>> = {};
  const module = (kind: string) => ({
    create: async (context: { bindings: Record<string, unknown> }) => {
      seen[kind] = context.bindings;
      return {};
    },
  });
  const worker = defineWorker({
    plan,
    modules: { "fake-archive": module("archive"), "fake-blob": module("blob") },
    kinds: { archive: "archive", blob: "blob" },
    roles: ["api"],
    http: ["api"],
  });
  return { worker, seen };
}

describe("the archive store's orphan grace floor on Workers", () => {
  it("hands the archive adapter the lease-based floor the cron sweep uses, and no other adapter", async () => {
    const { worker, seen } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Whatever the handler makes of this request, the adapters were constructed first.
    await worker.fetch(new Request("https://api.example.com/health"), {});
    // Twice the 300 s budget plus ten minutes: 1200 s.
    expect(seen.archive?.orphanGraceFloorMs).toBe(
      archiveOrphanGraceFloorMs(DEFAULT_CRON_BUDGET_MS),
    );
    expect(seen.archive?.orphanGraceFloorMs).toBe(1_200_000);
    expect(seen.blob).not.toHaveProperty("orphanGraceFloorMs");
  });

  it("is twice the budget plus the margin", () => {
    expect(archiveOrphanGraceFloorMs(120_000)).toBe(
      2 * 120_000 + ORPHAN_GRACE_MARGIN_MS,
    );
  });
});
