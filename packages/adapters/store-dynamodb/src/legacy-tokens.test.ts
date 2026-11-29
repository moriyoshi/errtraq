import { describe, expect, it } from "vitest";
import { partition, sortKey } from "./keys.js";
import { purgeLegacyTokens } from "./legacy-tokens.js";
import type { Driver, Item } from "./repository-base.js";
import { s } from "./repository-base.js";

/** A table keyed by PK/SK that answers the entity-list Query and BatchWriteItem. */
function fakeDriver(initial: Item[], unprocessedOnce = false) {
  const table = new Map<string, Item>();
  const key = (i: Item) => `${i.PK?.S}\u0000${i.SK?.S}`;
  for (const item of initial) table.set(key(item), item);
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  let throttled = !unprocessedOnce;
  const driver: Driver = {
    table: "t",
    async request(action, input) {
      calls.push({ action, input });
      if (action === "Query") {
        const pk = (
          input.ExpressionAttributeValues as Record<string, Item[string]>
        )[":pk"]?.S;
        const rows = [...table.values()]
          .filter((i) => i.GSI7PK?.S === pk)
          .sort((a, b) => ((a.GSI7SK?.S ?? "") < (b.GSI7SK?.S ?? "") ? -1 : 1));
        const after = (input.ExclusiveStartKey as Item | undefined)?.GSI7SK?.S;
        const rest = after
          ? rows.filter((r) => (r.GSI7SK?.S ?? "") > after)
          : rows;
        const limit = input.Limit as number;
        const slice = rest.slice(0, limit);
        const last = slice.at(-1);
        return {
          Items: slice.map(({ data: _d, ...row }) => row),
          ...(rest.length > limit && last
            ? {
                LastEvaluatedKey: {
                  PK: last.PK,
                  SK: last.SK,
                  GSI7PK: last.GSI7PK,
                  GSI7SK: last.GSI7SK,
                },
              }
            : {}),
        };
      }
      if (action === "BatchWriteItem") {
        const requests =
          (
            input.RequestItems as Record<
              string,
              { DeleteRequest: { Key: Item } }[]
            >
          ).t ?? [];
        expect(requests.length).toBeLessThanOrEqual(25);
        let todo = requests;
        let unprocessed: typeof requests = [];
        if (!throttled) {
          throttled = true;
          unprocessed = requests.slice(-1);
          todo = requests.slice(0, -1);
        }
        for (const r of todo) table.delete(key(r.DeleteRequest.Key));
        return unprocessed.length
          ? { UnprocessedItems: { t: unprocessed } }
          : {};
      }
      throw new Error(`unexpected ${action}`);
    },
  };
  return { driver, table, calls };
}
const tokenItems = (orgId: string, id: string): Item[] => [
  {
    PK: s(partition("TOKEN", `hash-of-${id}`)),
    SK: s("DATA"),
    data: s(JSON.stringify({ id, tokenHash: `hash-of-${id}` })),
    GSI7PK: s(partition("ENTITY", "tokens", orgId)),
    GSI7SK: s(sortKey(id)),
  },
  { PK: s(partition("KEYID", "token", id)), SK: s("DATA"), owner: s("x") },
];
const bystander: Item = {
  PK: s(partition("ORG", "o1")),
  SK: s("DATA"),
  data: s("{}"),
};

describe("purgeLegacyTokens", () => {
  it("lists ids without deleting by default", async () => {
    const { driver, table, calls } = fakeDriver([
      bystander,
      ...tokenItems("o1", "t1"),
      ...tokenItems("o1", "t2"),
    ]);
    const before = table.size;
    const result = await purgeLegacyTokens(driver, "o1", { execute: false });
    expect(result.tokenIds.sort()).toEqual(["t1", "t2"]);
    expect(result.deleted).toBe(0);
    expect(table.size).toBe(before);
    expect(calls.every((c) => c.action === "Query")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("hash-of");
  });
  it("deletes the items and markers of one organization only, in batches, idempotently", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `tok-${i}`);
    const { driver, table, calls } = fakeDriver(
      [
        bystander,
        ...tokenItems("o2", "other"),
        ...ids.flatMap((id) => tokenItems("o1", id)),
      ],
      true,
    );
    const result = await purgeLegacyTokens(driver, "o1", { execute: true });
    expect(result.deleted).toBe(30);
    expect(
      calls.filter((c) => c.action === "BatchWriteItem").length,
    ).toBeGreaterThanOrEqual(3);
    expect([...table.values()].map((i) => i.PK?.S).sort()).toEqual(
      [bystander, ...tokenItems("o2", "other")].map((i) => i.PK?.S).sort(),
    );
    expect(await purgeLegacyTokens(driver, "o1", { execute: true })).toEqual({
      tokenIds: [],
      deleted: 0,
    });
  });
  it("never deletes an index row whose key is not a TOKEN item", async () => {
    const rogue: Item = {
      PK: s(partition("ORG", "o1")),
      SK: s("DATA"),
      GSI7PK: s(partition("ENTITY", "tokens", "o1")),
      GSI7SK: s(sortKey("r")),
    };
    const { driver, table } = fakeDriver([rogue]);
    const result = await purgeLegacyTokens(driver, "o1", { execute: true });
    expect(result).toEqual({ tokenIds: [], deleted: 0 });
    expect(table.size).toBe(1);
  });
});
