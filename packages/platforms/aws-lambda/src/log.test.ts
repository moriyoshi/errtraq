import { describe, expect, it, vi } from "vitest";
import { createLambdaLogger } from "./log.js";

function sink() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("Lambda JSON logger", () => {
  it("writes single-line JSON records with level and message", () => {
    const out = sink();
    const logger = createLambdaLogger("debug", out);
    logger.debug("d");
    logger.info("hello", { eventId: "e1" });
    logger.warn("w");
    logger.error("boom", { reason: "x" });
    const parse = (fn: ReturnType<typeof vi.fn>) =>
      JSON.parse(String(fn.mock.calls[0]?.[0]));
    expect(parse(out.debug)).toEqual({ level: "DEBUG", message: "d" });
    expect(parse(out.info)).toEqual({
      level: "INFO",
      message: "hello",
      eventId: "e1",
    });
    expect(parse(out.warn)).toEqual({ level: "WARN", message: "w" });
    expect(parse(out.error)).toEqual({
      level: "ERROR",
      message: "boom",
      reason: "x",
    });
    for (const fn of Object.values(out))
      expect(fn.mock.calls[0]).toHaveLength(1);
    expect(String(out.info.mock.calls[0]?.[0])).not.toContain("\n");
  });

  it("applies the threshold and never lets a field replace level or message", () => {
    const out = sink();
    const logger = createLambdaLogger("warn", out);
    logger.info("hidden");
    logger.warn("shown", { level: "DEBUG", message: "spoof" });
    expect(out.info).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.warn.mock.calls[0]?.[0]))).toEqual({
      level: "WARN",
      message: "shown",
    });
  });

  it("keeps the record when a field cannot be serialized", () => {
    const out = sink();
    createLambdaLogger("info", out).info("big", { n: 1n });
    expect(JSON.parse(String(out.info.mock.calls[0]?.[0]))).toEqual({
      level: "INFO",
      message: "big",
    });
  });
});
