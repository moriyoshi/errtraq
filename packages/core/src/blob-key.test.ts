import { describe, expect, it } from "vitest";
import { manifestBlobKey } from "./artifact-bundles.js";
import { timestampKeySegment } from "./blob-key.js";

describe("timestampKeySegment", () => {
  it("keeps an ISO timestamp literal and encodes anything else", () => {
    expect(timestampKeySegment("2024-01-02T03:04:05.678Z")).toBe(
      "2024-01-02T03:04:05.678Z",
    );
    expect(timestampKeySegment("2024-01-02T03:04:05+09:00")).toBe(
      "2024-01-02T03:04:05+09:00",
    );
    expect(timestampKeySegment("a/b c")).toBe("a%2Fb%20c");
  });
  it("builds a manifest key without a percent sign for a timestamp", () => {
    const key = manifestBlobKey(
      "1" as never,
      "checksum",
      "2024-01-02T03:04:05.678Z",
    );
    expect(key).toBe("artifacts/manifests/1/checksum/2024-01-02T03:04:05.678Z");
  });
});
