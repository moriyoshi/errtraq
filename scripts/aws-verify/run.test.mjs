import { describe, expect, it } from "vitest";
import { ALL, PHASES, selectProbes } from "./run.mjs";

describe("probe selection", () => {
  it("runs the live probes by default and keeps the inventory a phase of its own", () => {
    expect(selectProbes({}).map((p) => p.name)).toEqual([
      "auth",
      "sdk",
      "iam",
      "logs",
    ]);
    expect(PHASES.probes).not.toContain("inventory");
    expect(selectProbes({ phase: "inventory" }).map((p) => p.name)).toEqual([
      "inventory",
    ]);
  });
  it("selects by name and rejects unknown names and phases", () => {
    expect(selectProbes({ probes: "logs,auth" }).map((p) => p.name)).toEqual([
      "logs",
      "auth",
    ]);
    expect(() => selectProbes({ probes: "nope" })).toThrow(
      "Unknown probe: nope",
    );
    expect(() => selectProbes({ phase: "nope" })).toThrow(
      "Unknown phase: nope",
    );
    for (const probe of Object.values(ALL))
      expect(typeof probe.run).toBe("function");
  });
});
