import { describe, expect, it } from "vitest";
import {
  dragStarts,
  EDGE_DWELL_MS,
  EDGE_PX,
  EDGE_REPEAT_MS,
  edgeStep,
  edgeZone,
  freshEdge,
  pressSlips,
} from "./drag";

describe("dragStarts / pressSlips", () => {
  it("keeps a wobbling click a click and calls a real move a drag", () => {
    expect(dragStarts(2, 2)).toBe(false);
    expect(dragStarts(6, 0)).toBe(true);
    expect(dragStarts(-4, -5)).toBe(true);
  });
  it("lets a touch drift a little and still be a long press", () => {
    expect(pressSlips(5, 5)).toBe(false);
    expect(pressSlips(12, 0)).toBe(true);
  });
});

describe("edgeZone", () => {
  it("is the strip inside each side, or beyond it", () => {
    expect(edgeZone(100, 100, 500)).toBe(-1);
    expect(edgeZone(100 + EDGE_PX, 100, 500)).toBe(-1);
    expect(edgeZone(100 + EDGE_PX + 1, 100, 500)).toBe(0);
    expect(edgeZone(500 - EDGE_PX, 100, 500)).toBe(1);
    expect(edgeZone(900, 100, 500)).toBe(1);
  });
});

describe("edgeStep", () => {
  const run = (zones: [number, -1 | 0 | 1][]) => {
    let state = freshEdge();
    const shifts: [number, number][] = [];
    for (const [at, zone] of zones) {
      const step = edgeStep(state, zone, at);
      state = step.state;
      if (step.shift) shifts.push([at, step.shift]);
    }
    return shifts;
  };
  it("turns once after the dwell, then at the repeat interval while held", () => {
    const ticks: [number, -1 | 0 | 1][] = [];
    for (let t = 0; t <= 2000; t += 50) ticks.push([t, 1]);
    // The first tick enters the zone at t = 0.
    expect(run(ticks)).toEqual([
      [EDGE_DWELL_MS, 1],
      [EDGE_DWELL_MS + EDGE_REPEAT_MS, 1],
      [EDGE_DWELL_MS + 2 * EDGE_REPEAT_MS, 1],
    ]);
  });
  it("starts over when the pointer leaves or crosses to the other side", () => {
    expect(
      run([
        [0, -1],
        [300, -1],
        [350, 0],
        [400, -1],
        [800, -1],
      ]),
    ).toEqual([]);
    expect(
      run([
        [0, -1],
        [400, -1],
        [450, 1],
        [900, 1],
      ]),
    ).toEqual([[900, 1]]);
  });
  it("never turns outside a zone", () => {
    expect(
      run([
        [0, 0],
        [5000, 0],
      ]),
    ).toEqual([]);
  });
});
