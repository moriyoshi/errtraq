import { MemoryKV } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { kvBootstrapVault } from "./bootstrap.js";

describe("kvBootstrapVault", () => {
  it("replaces the document only while it is still the expected one", async () => {
    const kv = new MemoryKV();
    const vault = kvBootstrapVault(kv);
    await vault.claim("n", "old");
    expect(await vault.replace("n", "old", "new")).toEqual({
      identifier: "kv:bootstrap/n",
      value: "new",
      replaced: true,
    });
    // A stale expectation writes nothing and reports the current document.
    expect(await vault.replace("n", "old", "late")).toEqual({
      identifier: "kv:bootstrap/n",
      value: "new",
      replaced: false,
    });
    expect(await kv.get("bootstrap/n")).toBe("new");
    await kv.delete("bootstrap/n");
    await expect(vault.replace("n", "new", "x")).rejects.toThrow(
      "Unable to read bootstrap secret",
    );
  });
});
