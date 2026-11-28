import { describe, expect, it, vi } from "vitest";
import { createLevelLogger } from "./log-level.js";

describe("level logger", () => {
  it.each([
    ["debug", [1, 1, 1, 1]],
    ["info", [0, 1, 1, 1]],
    ["warn", [0, 0, 1, 1]],
    ["error", [0, 0, 0, 1]],
  ] as const)("filters at %s", (level, counts) => {
    const sink = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const logger = createLevelLogger(level, sink, "");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect([
      sink.debug.mock.calls.length,
      sink.info.mock.calls.length,
      sink.warn.mock.calls.length,
      sink.error.mock.calls.length,
    ]).toEqual(counts);
    expect(sink.error).toHaveBeenCalledWith("e", "");
  });
});
