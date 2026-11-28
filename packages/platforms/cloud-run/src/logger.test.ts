import { describe, expect, it, vi } from "vitest";
import { createCloudRunLogger } from "./logger.js";

describe("Cloud Run logger", () => {
  it.each([
    ["debug", [1, 1, 1, 1]],
    ["info", [0, 1, 1, 1]],
    ["warn", [0, 0, 1, 1]],
    ["error", [0, 0, 0, 1]],
  ] as const)("filters below %s", (level, counts) => {
    const sink = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const logger = createCloudRunLogger(level, sink);
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e", { detail: 1 });
    expect([
      sink.debug.mock.calls.length,
      sink.info.mock.calls.length,
      sink.warn.mock.calls.length,
      sink.error.mock.calls.length,
    ]).toEqual(counts);
    expect(sink.error).toHaveBeenCalledWith("e", { detail: 1 });
  });
  it("defaults to info and warns once for an unknown runtime value without logging it", () => {
    const sink = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const logger = createCloudRunLogger("sensitive-invalid-value", sink);
    logger.debug("hidden");
    logger.info("visible");
    expect(sink.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sink.warn.mock.calls)).not.toContain(
      "sensitive-invalid-value",
    );
    expect(sink.debug).not.toHaveBeenCalled();
    expect(sink.info).toHaveBeenCalledTimes(1);
    sink.warn.mockClear();
    createCloudRunLogger(undefined, sink).info("default");
    expect(sink.warn).not.toHaveBeenCalled();
  });
});
