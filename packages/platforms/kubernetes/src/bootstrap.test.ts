import { MemoryKV } from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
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
    // A writer landing between the compare and the swap makes the swap refuse (no overwrite).
    await kv.put("bootstrap/n", "new");
    const get = kv.get.bind(kv);
    let rival = true;
    kv.get = async (key: string) => {
      const value = await get(key);
      if (rival) {
        rival = false;
        await kv.put(key, "rival");
      }
      return value;
    };
    expect(await vault.replace("n", "new", "mine")).toEqual({
      identifier: "kv:bootstrap/n",
      value: "rival",
      replaced: false,
    });
    expect(await kv.get("bootstrap/n")).toBe("rival");
    await kv.delete("bootstrap/n");
    await expect(vault.replace("n", "new", "x")).rejects.toThrow(
      "Unable to read bootstrap secret",
    );
  });
  it("claims with a conditional write that never overwrites a document", async () => {
    const kv = new MemoryKV();
    const putIf = vi.spyOn(kv, "putIf");
    const vault = kvBootstrapVault(kv);
    expect(await vault.claim("n", "a")).toMatchObject({
      value: "a",
      created: true,
    });
    const second = await vault.claim("n", "b");
    expect(second.value).toBe("a");
    expect(second.created).toBeUndefined();
    expect(putIf).toHaveBeenCalledWith("bootstrap/n", null, "a");
  });
});
