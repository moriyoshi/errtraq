import { InvalidCounterError } from "@moriyoshi/errtraq-core/kv";
import { FakeClock, kvContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import {
  DynamoStoreAccessDeniedError,
  DynamoStoreError,
  DynamoStoreThrottledError,
} from "./errors.js";
import { DynamoStoreKV } from "./kv.js";

type Item = Record<string, Record<string, unknown>>;
type Data = Record<string, unknown>;

/**
 * A DynamoDB that understands exactly what the KV facet sends: single-item Get, Put, Delete and
 * Update with `attribute_not_exists(PK)` or `#r = :previous` conditions, and `SET`, `REMOVE` and
 * `ADD` clauses (with `if_not_exists`). Every request is atomic, as in DynamoDB.
 */
class FakeDynamo {
  readonly items = new Map<string, Item>();
  readonly actions: string[] = [];
  private id(key: Item) {
    return `${key.PK?.S}|${key.SK?.S}`;
  }
  async request(action: string, input: Data): Promise<Data> {
    this.actions.push(action);
    await Promise.resolve();
    const key = (input.Key ?? (input.Item as Item)) as Item;
    const id = this.id(key);
    if (action === "GetItem") {
      const item = this.items.get(id);
      return item ? { Item: structuredClone(item) } : {};
    }
    if (action === "PutItem") {
      const condition = String(input.ConditionExpression ?? "");
      const existing = this.items.get(id);
      const previous = ((input.ExpressionAttributeValues ?? {}) as Item)[
        ":previous"
      ] as Data | undefined;
      const ok =
        condition === ""
          ? true
          : condition === "attribute_not_exists(PK)"
            ? existing === undefined
            : condition === "#r = :previous"
              ? existing?.revision?.S === previous?.S
              : (() => {
                  throw new Error(`Unexpected condition ${condition}`);
                })();
      if (!ok)
        throw new DynamoStoreError(
          "conditional",
          "ConditionalCheckFailedException",
        );
      this.items.set(id, structuredClone(input.Item as Item));
      return {};
    }
    if (action === "DeleteItem") {
      this.items.delete(id);
      return {};
    }
    if (action !== "UpdateItem") throw new Error(`Unexpected ${action}`);
    const names = (input.ExpressionAttributeNames ?? {}) as Record<
      string,
      string
    >;
    const values = (input.ExpressionAttributeValues ?? {}) as Item;
    const existing = this.items.get(id);
    const condition = String(input.ConditionExpression ?? "");
    const ok =
      condition === ""
        ? true
        : condition === "attribute_not_exists(PK)"
          ? existing === undefined
          : condition === "#r = :previous"
            ? existing?.revision?.S === (values[":previous"] as Data).S
            : (() => {
                throw new Error(`Unexpected condition ${condition}`);
              })();
    if (!ok)
      throw new DynamoStoreError(
        "conditional",
        "ConditionalCheckFailedException",
      );
    const item: Item = structuredClone(existing ?? key);
    const value = (token: string): Record<string, unknown> => {
      const guard = /^if_not_exists\((#\w+),\s*(:\w+)\)$/.exec(token);
      if (guard) {
        const attribute = names[guard[1] as string] as string;
        return (
          item[attribute] ??
          (values[guard[2] as string] as Record<string, unknown>)
        );
      }
      return values[token] as Record<string, unknown>;
    };
    const expression = String(input.UpdateExpression);
    for (const clause of expression.split(/\b(?=SET |REMOVE |ADD )/)) {
      const [, verb = "", body = ""] =
        /^(SET|REMOVE|ADD)\s+(.*)$/.exec(clause.trim()) ?? [];
      const parts: string[] = [];
      let depth = 0;
      let current = "";
      for (const char of body) {
        if (char === "(") depth++;
        if (char === ")") depth--;
        if (char === "," && depth === 0) {
          parts.push(current.trim());
          current = "";
        } else current += char;
      }
      if (current.trim()) parts.push(current.trim());
      for (const part of parts) {
        if (verb === "SET") {
          const [name = "", token = ""] = part.split(/\s*=\s*/);
          item[names[name] as string] = value(token);
        } else if (verb === "REMOVE") delete item[names[part] as string];
        else {
          const [name = "", token = ""] = part.split(/\s+/);
          const attribute = names[name] as string;
          const previous = Number(
            (item[attribute] as Data | undefined)?.N ?? 0,
          );
          item[attribute] = {
            N: String(previous + Number((values[token] as Data).N)),
          };
        }
      }
    }
    this.items.set(id, item);
    return input.ReturnValues === "ALL_NEW"
      ? { Attributes: structuredClone(item) }
      : {};
  }
}

const clock = new FakeClock();
kvContract(
  async () => {
    const fake = new FakeDynamo();
    return new DynamoStoreKV({
      table: "store",
      request: (action, input) => fake.request(action, input),
      clock,
    });
  },
  { clock, advance: (ms) => clock.advance(ms) },
);

describe("the DynamoDB store KV facet", () => {
  const make = () => {
    const fake = new FakeDynamo();
    const kv = new DynamoStoreKV({
      table: "store",
      request: (action, input) => fake.request(action, input),
      clock,
    });
    return { fake, kv };
  };
  it("keeps its items under the KV| partition prefix and sets the table TTL attribute", async () => {
    const { fake, kv } = make();
    await kv.put("erasure-suppress/p/abc", "1", { ttlSec: 60 });
    const item = fake.items.get("KV|erasure-suppress/p/abc|DATA");
    expect(item?.value).toEqual({ S: "1" });
    expect(Object.keys(item ?? {})).toContain("ttlEpoch");
    expect(Object.keys(item ?? {})).not.toContain("expiresAt");
    for (const id of fake.items.keys()) expect(id.startsWith("KV|")).toBe(true);
  });
  it("rejects an invalid counter without touching the item", async () => {
    const { fake, kv } = make();
    await kv.put("counter", "abc");
    await expect(kv.increment("counter", 1)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(fake.items.get("KV|counter|DATA")?.value).toEqual({ S: "abc" });
  });
  it("maps store failures to the KV error family", async () => {
    for (const [error, name] of [
      [new DynamoStoreAccessDeniedError("x"), "KVAccessDeniedError"],
      [new DynamoStoreThrottledError("x"), "KVThrottledError"],
      [new DynamoStoreError("x", "Boom"), "KVError"],
    ] as const) {
      const kv = new DynamoStoreKV({
        table: "store",
        request: async () => {
          throw error;
        },
      });
      await expect(kv.get("k")).rejects.toMatchObject({ name });
    }
  });
});
