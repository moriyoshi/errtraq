import { describe, expect, it } from "vitest";
import { nearEnd, virtualWindow } from "./virtual";

const base = { rowHeight: 20, viewport: 100, overscan: 2 };

describe("virtualWindow", () => {
  it("renders nothing for an empty list", () => {
    expect(virtualWindow({ ...base, count: 0, scrollTop: 0 })).toEqual({
      start: 0,
      end: 0,
      before: 0,
      after: 0,
    });
  });

  it("renders the visible rows plus overscan at the top", () => {
    // 100px / 20px = 5 visible, one partial, two overscan below.
    expect(virtualWindow({ ...base, count: 1000, scrollTop: 0 })).toEqual({
      start: 0,
      end: 8,
      before: 0,
      after: 992 * 20,
    });
  });

  it("keeps the spacers summing to the full height", () => {
    for (const scrollTop of [0, 1, 19, 20, 777, 5000, 19_900, 50_000]) {
      const w = virtualWindow({ ...base, count: 1000, scrollTop });
      expect(w.before + (w.end - w.start) * 20 + w.after).toBe(1000 * 20);
      expect(w.end - w.start).toBeLessThanOrEqual(5 + 1 + 2 * 2);
    }
  });

  it("starts overscan rows above the first visible one", () => {
    // Row 40 starts at 800px.
    const w = virtualWindow({ ...base, count: 1000, scrollTop: 800 });
    expect(w.start).toBe(38);
    expect(w.before).toBe(38 * 20);
    expect(w.end).toBe(40 + 5 + 1 + 2);
  });

  it("subtracts the header, which scrolls with the content", () => {
    const w = virtualWindow({
      ...base,
      count: 1000,
      scrollTop: 800,
      headerHeight: 40,
    });
    // 760px into the rows is row 38.
    expect(w.start).toBe(36);
  });

  it("clamps at the end and for a scroll past it", () => {
    const w = virtualWindow({ ...base, count: 30, scrollTop: 10_000 });
    expect(w.end).toBe(30);
    expect(w.after).toBe(0);
    expect(w.start).toBeLessThan(30);
    expect(virtualWindow({ ...base, count: 3, scrollTop: 0 })).toMatchObject({
      start: 0,
      end: 3,
      before: 0,
      after: 0,
    });
  });

  it("ignores a negative scroll and a zero viewport", () => {
    expect(virtualWindow({ ...base, count: 50, scrollTop: -30 }).start).toBe(0);
    const w = virtualWindow({ ...base, count: 50, scrollTop: 0, viewport: 0 });
    expect(w.end).toBeGreaterThan(0);
  });
});

describe("nearEnd", () => {
  it("is true when the last rows are inside the window", () => {
    const w = virtualWindow({ ...base, count: 100, scrollTop: 0 });
    expect(nearEnd(w, 100)).toBe(false);
    expect(nearEnd(w, 12)).toBe(true);
    expect(nearEnd(w, 0)).toBe(true);
  });
});
