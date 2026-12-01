import { describe, expect, it } from "vitest";
import { gsLocationMapper, s3LocationMapper } from "./blob-io.js";

describe("gsLocationMapper", () => {
  const mapper = gsLocationMapper({ bucket: "wh" });
  it("maps gs locations to bucket keys and back, keeping the key prefix", () => {
    const location = "gs://wh/warehouse/0192-uuid/0193-uuid/metadata/v1.json";
    expect(mapper.toKey(location)).toBe(
      "warehouse/0192-uuid/0193-uuid/metadata/v1.json",
    );
    expect(mapper.toLocation(mapper.toKey(location))).toBe(location);
  });
  it("rejects a foreign bucket so the writer can not leave the warehouse", () => {
    expect(() => mapper.toKey("gs://other/warehouse/a")).toThrow(/outside/);
    expect(() => mapper.toKey("gs://wh-x/a")).toThrow(/outside/);
  });
  it("rejects every other scheme and a location without a key", () => {
    for (const location of [
      "s3://wh/a",
      "s3a://wh/a",
      "gcs://wh/a",
      "https://storage.googleapis.com/wh/a",
      "gs://wh",
      "gs://wh/",
      "wh/a",
    ])
      expect(() => mapper.toKey(location), location).toThrow();
  });
  it("is not the s3 mapper", () => {
    expect(() =>
      s3LocationMapper({ bucket: "wh" }).toKey("gs://wh/a"),
    ).toThrow();
  });
});
