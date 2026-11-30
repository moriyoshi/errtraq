import { describe, expect, it } from "vitest";
import { dedicatesArchiveRole, topicRoute } from "./stack-requirements.js";

describe("where the archive role lives", () => {
  it("is dedicated on function platforms, and on a long-lived platform that opts in", () => {
    expect(dedicatesArchiveRole({ compute: "function" })).toBe(true);
    expect(dedicatesArchiveRole({ compute: "long-lived" })).toBe(false);
    expect(
      dedicatesArchiveRole({
        compute: "long-lived",
        dedicatedArchiveRole: true,
      }),
    ).toBe(true);
  });
  it("routes archive.project to the archive role only where it is dedicated", () => {
    expect(topicRoute("archive.project", "function").consumer).toBe("archive");
    expect(topicRoute("archive.project", "long-lived").consumer).toBe(
      "consumer",
    );
    expect(topicRoute("archive.project", "long-lived", true)).toEqual({
      producers: ["archive"],
      consumer: "archive",
    });
    // No other topic has a deployed route.
    expect(topicRoute("ingest", "long-lived", true).consumer).toBe("consumer");
  });
});
