import { describe, expect, it } from "vitest";
import type { Frame } from "../api/entries";
import {
  contextLines,
  frameLocation,
  hasFoldableFrames,
  prepareFrames,
} from "./frames";

const f = (name: string, in_app?: boolean): Frame => ({
  filename: name,
  in_app,
});

describe("prepareFrames", () => {
  it("lists the most recent call first", () => {
    const items = prepareFrames([f("a", true), f("b", true)]);
    expect(
      items.map((i) => (i.kind === "frame" ? i.frame.filename : "?")),
    ).toEqual(["b", "a"]);
  });

  it("folds runs of non-in-app frames", () => {
    // oldest first: app, lib, lib, app, lib
    const items = prepareFrames([
      f("a", true),
      f("l1", false),
      f("l2"),
      f("b", true),
      f("l3", false),
    ]);
    expect(items.map((i) => i.kind)).toEqual([
      "frame",
      "frame",
      "collapsed",
      "frame",
    ]);
    const run = items[2];
    expect(
      run?.kind === "collapsed" && run.frames.map((x) => x.frame.filename),
    ).toEqual(["l2", "l1"]);
  });

  it("keeps a lone library frame visible", () => {
    const items = prepareFrames([f("a", true), f("l", false), f("b", true)]);
    expect(items.map((i) => i.kind)).toEqual(["frame", "frame", "frame"]);
  });

  it("shows everything when no frame is in-app or when asked", () => {
    expect(
      prepareFrames([f("x"), f("y", false), f("z", false)]).every(
        (i) => i.kind === "frame",
      ),
    ).toBe(true);
    expect(
      prepareFrames(
        [f("a", true), f("l1", false), f("l2", false), f("b", true)],
        true,
      ).every((i) => i.kind === "frame"),
    ).toBe(true);
  });

  it("handles empty input", () => {
    expect(prepareFrames([])).toEqual([]);
  });

  it("folds consecutive identical call sites into the most recent, with a count", () => {
    const rec = (lineno: number, vars?: Record<string, unknown>): Frame => ({
      filename: "w.js",
      function: "render",
      lineno,
      in_app: true,
      vars,
    });
    // oldest first: main, render:9 (the first call), render:8 x3 (recursion), render:10 (throw)
    const items = prepareFrames([
      f("main", true),
      rec(9),
      rec(8, { depth: 3 }),
      rec(8, { depth: 2 }),
      rec(8, { depth: 1 }),
      rec(10),
    ]);
    expect(
      items.map((i) =>
        i.kind === "frame"
          ? [i.frame.lineno ?? i.frame.filename, i.repeat]
          : [],
      ),
    ).toEqual([
      [10, 1],
      [8, 3],
      [9, 1],
      ["main", 1],
    ]);
    // The kept frame is the most recent of the run, so its vars are the innermost level's.
    const run = items[1];
    expect(run?.kind === "frame" && run.frame.vars).toEqual({ depth: 1 });
    expect(run?.kind === "frame" && run.index).toBe(4);
  });

  it("folds repeats inside a library run and when nothing is in-app; expandAll keeps all", () => {
    const lib = (): Frame => ({ filename: "l.js", lineno: 1, in_app: false });
    const items = prepareFrames([f("a", true), lib(), lib(), f("x", false)]);
    expect(items.map((i) => i.kind)).toEqual(["collapsed", "frame"]);
    const run = items[0];
    expect(
      run?.kind === "collapsed" && run.frames.map((x) => x.repeat),
    ).toEqual([1, 2]);
    expect(
      prepareFrames([lib(), lib(), lib()]).map((i) =>
        i.kind === "frame" ? i.repeat : 0,
      ),
    ).toEqual([3]);
    expect(prepareFrames([lib(), lib()], true)).toHaveLength(2);
  });

  it("does not fold frames that differ in any call-site field", () => {
    const a: Frame = { filename: "w.js", function: "g", lineno: 1, colno: 2 };
    expect(prepareFrames([a, { ...a, colno: 3 }])).toHaveLength(2);
    expect(prepareFrames([a, { ...a, function: "h" }])).toHaveLength(2);
    expect(prepareFrames([a, { ...a, colno: undefined }])).toHaveLength(2);
    expect(
      prepareFrames([{ filename: "w.js" }, { filename: "w.js", lineno: null }]),
    ).toHaveLength(1);
  });

  it("offers the toggle only when something folds", () => {
    expect(hasFoldableFrames([f("a", true), f("b", true)])).toBe(false);
    expect(hasFoldableFrames([f("a", true), f("l", false)])).toBe(false);
    expect(
      hasFoldableFrames([f("a", true), f("l1", false), f("l2", false)]),
    ).toBe(true);
    expect(hasFoldableFrames([f("a", true), f("a", true)])).toBe(true);
  });

  it("keeps original indexes", () => {
    const items = prepareFrames([f("a", true), f("b", true)]);
    expect(items.map((i) => (i.kind === "frame" ? i.index : -1))).toEqual([
      1, 0,
    ]);
  });
});

describe("contextLines", () => {
  it("numbers lines around the failing one and marks it", () => {
    const lines = contextLines({
      lineno: 10,
      context_line: "boom()",
      pre_context: ["a", "b"],
      post_context: ["c"],
    });
    expect(lines.map((l) => [l.lineno, l.text, l.current])).toEqual([
      [8, "a", false],
      [9, "b", false],
      [10, "boom()", true],
      [11, "c", false],
    ]);
  });

  it("omits numbers without lineno and returns nothing without a context line", () => {
    expect(
      contextLines({ context_line: "x", pre_context: ["w"] }).map(
        (l) => l.lineno,
      ),
    ).toEqual([null, null]);
    expect(contextLines({ pre_context: ["w"] })).toEqual([]);
  });
});

describe("frameLocation", () => {
  it("joins file, line and column", () => {
    expect(frameLocation({ filename: "a.js", lineno: 3, colno: 7 })).toBe(
      "a.js:3:7",
    );
    expect(frameLocation({ abs_path: "/x.js" })).toBe("/x.js");
    expect(frameLocation({})).toBe("(unknown)");
  });
});
