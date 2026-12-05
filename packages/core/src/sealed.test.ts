import { describe, expect, it } from "vitest";
import { generateClientSecret } from "./client-secret.js";
import { importSealingKey, MAX_SEALED_LENGTH, seal, unseal } from "./sealed.js";

const key = async () => importSealingKey((await generateClientSecret()).secret);

describe("sealed values", () => {
  it("round-trips a payload for its purpose until it expires", async () => {
    const k = await key();
    const sealed = await seal(k, "state", { a: 1, b: "x" }, 1000);
    expect(await unseal(k, "state", sealed, 999)).toEqual({ a: 1, b: "x" });
    expect(await unseal(k, "state", sealed, 1000)).toBeUndefined();
  });

  it("never opens for another purpose or under another key", async () => {
    const k = await key();
    const sealed = await seal(k, "state", { a: 1 }, 1000);
    expect(await unseal(k, "code", sealed, 0)).toBeUndefined();
    expect(await unseal(await key(), "state", sealed, 0)).toBeUndefined();
  });

  it("refuses altered, malformed and oversized values", async () => {
    const k = await key();
    const sealed = await seal(k, "state", { a: 1 }, 1000);
    const flipped = `${sealed.slice(0, 20)}${sealed[20] === "A" ? "B" : "A"}${sealed.slice(21)}`;
    expect(await unseal(k, "state", flipped, 0)).toBeUndefined();
    expect(await unseal(k, "state", "not base64!", 0)).toBeUndefined();
    expect(await unseal(k, "state", "", 0)).toBeUndefined();
    expect(
      await unseal(k, "state", "A".repeat(MAX_SEALED_LENGTH + 1), 0),
    ).toBeUndefined();
  });

  it("seals each value with a fresh IV", async () => {
    const k = await key();
    expect(await seal(k, "state", { a: 1 }, 1000)).not.toBe(
      await seal(k, "state", { a: 1 }, 1000),
    );
  });

  it("takes a key made by errtraq token secret generate, and nothing shorter", async () => {
    await expect(importSealingKey("short")).rejects.toThrow(/32 random bytes/);
    await expect(importSealingKey("A".repeat(44))).rejects.toThrow();
  });
});
