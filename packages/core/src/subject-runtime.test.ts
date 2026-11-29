import { describe, expect, it } from "vitest";
import { createParquetSubjectIndex } from "./subject-index.js";
import {
  createSubjectRuntime,
  SUBJECT_INDEX_ROLES,
} from "./subject-runtime.js";

const options = {
  config: {
    suppressionSecretId: "suppress",
    peppers: [{ id: "p1", secretId: "pepper" }],
    writePepper: "p1",
  },
  secrets: { read: async () => "secret" },
  store: { meta: {} as never },
  blobs: {} as never,
  kv: {} as never,
  clock: { now: () => "2026-01-01T00:00:00.000Z" as never },
};

describe("createSubjectRuntime", () => {
  it("builds the Parquet index only when given the factory", () => {
    const without = createSubjectRuntime(options);
    expect(without.service).toBeDefined();
    expect(without.suppression).toBeDefined();
    // Roles that never index (API, record) must not need, and cannot use, the index.
    expect(() => without.index.days("p" as never)).toThrow(
      "The subject index is not built on this function",
    );
    const withIndex = createSubjectRuntime({
      ...options,
      createIndex: createParquetSubjectIndex,
    });
    expect(withIndex.index.constructor.name).toBe("ParquetSubjectIndex");
  });
  it("names the roles that build the index", () => {
    expect([...SUBJECT_INDEX_ROLES]).toEqual(["consumer", "archive", "cron"]);
  });
});
