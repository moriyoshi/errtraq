import { encodeFields } from "@moriyoshi/errtraq-firestore-rest";
import { describe, expect, it } from "vitest";
import { create, entityFields } from "./base.js";
import { markerPath } from "./projects.js";
import { makeFakeStore } from "./test-store.js";

async function seed(
  h: ReturnType<typeof makeFakeStore>,
  orgId: string,
  id: string,
) {
  await h.client.commit([
    create(
      `tokens/doc-${id}`,
      entityFields({ id, orgId }, { id, orgId, tokenHash: `hash-of-${id}` }),
    ),
    create(
      markerPath("token-id", id),
      encodeFields({ owner: `tokens/doc-${id}` }),
    ),
  ]);
}

describe("purgeLegacyTokens", () => {
  it("lists ids without deleting by default", async () => {
    const h = makeFakeStore();
    await seed(h, "o1", "t1");
    await seed(h, "o1", "t2");
    const result = await h.store.purgeLegacyTokens("o1", { execute: false });
    expect(result.tokenIds.sort()).toEqual(["t1", "t2"]);
    expect(result.deleted).toBe(0);
    expect(JSON.stringify(result)).not.toContain("hash-of");
    expect(await h.client.get("tokens/doc-t1")).not.toBeNull();
  });
  it("deletes one organization's documents and markers across pages, idempotently", async () => {
    const h = makeFakeStore();
    for (let i = 0; i < 205; i++) await seed(h, "o1", `t${i}`);
    await seed(h, "o2", "keep");
    const result = await h.store.purgeLegacyTokens("o1", { execute: true });
    expect(result.deleted).toBe(205);
    expect(await h.client.get("tokens/doc-t0")).toBeNull();
    expect(await h.client.get(markerPath("token-id", "t0"))).toBeNull();
    expect(await h.client.get("tokens/doc-keep")).not.toBeNull();
    expect(await h.store.purgeLegacyTokens("o1", { execute: true })).toEqual({
      tokenIds: [],
      deleted: 0,
    });
  });
});
