import { describe, expect, it } from "vitest";
import { archiveStoreContract, assertPendingKnown } from "./contracts.js";
import { MemoryArchiveStore } from "./memory-other.js";

const EMPTY_BATCH = "rejects an empty batch and appends nothing";

/** Accepts an empty batch, which the contract's empty-batch case rejects. */
class LenientArchive extends MemoryArchiveStore {
  override async append(
    ...args: Parameters<MemoryArchiveStore["append"]>
  ): ReturnType<MemoryArchiveStore["append"]> {
    if (args[0].rows.length === 0) return { rowCount: 0, snapshotId: "0" };
    return super.append(...args);
  }
}

// The store breaks one case; declaring it pending keeps the suite green and lists the case as
// skipped ("... (pending: ...)") in the vitest report instead of passing it or dropping it.
archiveStoreContract(() => new LenientArchive(), {
  rowDelete: "deletion-vector",
  pending: { [EMPTY_BATCH]: "empty batches are not rejected yet" },
});

describe("assertPendingKnown", () => {
  it("accepts titles that name a case and rejects the rest", () => {
    const known = new Set(["a", "b"]);
    expect(() => assertPendingKnown(known, { a: "r" })).not.toThrow();
    expect(() => assertPendingKnown(known, {})).not.toThrow();
    expect(() => assertPendingKnown(known, { a: "r", c: "r", d: "r" })).toThrow(
      /"c", "d"/,
    );
  });
});
