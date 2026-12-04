import type { OrgId, Project, ProjectId } from "@moriyoshi/errtraq-core";
import { VersionConflictError } from "@moriyoshi/errtraq-core/store";
import { describe, expect, it } from "vitest";
import { DynamoStoreError } from "./errors.js";
import { projectRepository } from "./projects.js";
import type { Driver, Item } from "./repository-base.js";

type Condition = {
  ConditionExpression?: string;
  ExpressionAttributeValues?: Record<string, Item[string]>;
};
type TransactItem = {
  Put?: Condition & { Item: Item };
  Delete?: Condition & { Key: Item };
};

/** A table keyed by PK/SK that answers GetItem and all-or-nothing TransactWriteItems. */
function fakeDriver() {
  const table = new Map<string, Item>();
  const key = (i: Item) => `${i.PK?.S}\u0000${i.SK?.S}`;
  const passes = (existing: Item | undefined, c: Condition) => {
    const values = c.ExpressionAttributeValues ?? {};
    switch (c.ConditionExpression) {
      case undefined:
        return true;
      case "attribute_not_exists(PK)":
        return existing === undefined;
      case "#rev = :rev":
        return existing?.revision?.S === values[":rev"]?.S;
      case "attribute_not_exists(PK) OR #owner = :owner":
        return (
          existing === undefined || existing.owner?.S === values[":owner"]?.S
        );
      case "#owner = :owner":
        return existing?.owner?.S === values[":owner"]?.S;
      default:
        throw new Error(`unexpected condition ${c.ConditionExpression}`);
    }
  };
  const driver: Driver = {
    table: "t",
    async request(action, input) {
      // Yield so that concurrent callers interleave their reads and transactions.
      await Promise.resolve();
      if (action === "GetItem") {
        const item = table.get(key((input as { Key: Item }).Key));
        return item ? { Item: item } : {};
      }
      if (action === "TransactWriteItems") {
        const items = (input as { TransactItems: TransactItem[] })
          .TransactItems;
        for (const entry of items) {
          const target = entry.Put
            ? { at: entry.Put.Item, c: entry.Put }
            : entry.Delete
              ? { at: entry.Delete.Key, c: entry.Delete }
              : undefined;
          if (!target || !passes(table.get(key(target.at)), target.c))
            throw new DynamoStoreError(
              "cancelled",
              "TransactionCanceledException",
            );
        }
        for (const entry of items) {
          if (entry.Put) table.set(key(entry.Put.Item), entry.Put.Item);
          if (entry.Delete) table.delete(key(entry.Delete.Key));
        }
        return {};
      }
      throw new Error(`unexpected ${action}`);
    },
  };
  return { driver, table };
}

const base: Project = {
  id: "30" as ProjectId,
  orgId: "org" as OrgId,
  slug: "cas",
  name: "Cas",
  retentionDays: 30,
};

describe("DynamoDB ProjectRepo.put with expectedVersion", () => {
  it("writes on a matching version and leaves the record alone on a stale one", async () => {
    const { driver } = fakeDriver();
    const repo = projectRepository(driver);
    await expect(repo.put(base, { expectedVersion: 0 })).rejects.toBeInstanceOf(
      VersionConflictError,
    );
    expect(await repo.get(base.id)).toBeNull();
    await repo.put(base);
    // An absent version reads as 0 (records written before the field existed).
    await repo.put(
      { ...base, name: "One", alertRulesVersion: 1 },
      { expectedVersion: 0 },
    );
    for (const expectedVersion of [0, 2])
      await expect(
        repo.put(
          { ...base, name: "Stale", alertRulesVersion: 9 },
          { expectedVersion },
        ),
      ).rejects.toBeInstanceOf(VersionConflictError);
    expect(await repo.get(base.id)).toEqual({
      ...base,
      name: "One",
      alertRulesVersion: 1,
    });
    await repo.put({ ...base, name: "Two", alertRulesVersion: 2 });
    expect((await repo.get(base.id))?.name).toBe("Two");
  });

  it("lets exactly one of two writers from the same base version win", async () => {
    const { driver } = fakeDriver();
    const repo = projectRepository(driver);
    await repo.put(base);
    const results = await Promise.allSettled(
      ["a", "b"].map((name) =>
        repo.put(
          { ...base, name, alertRulesVersion: 1 },
          { expectedVersion: 0 },
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected");
    expect(
      lost?.status === "rejected" ? lost.reason : undefined,
    ).toBeInstanceOf(VersionConflictError);
    const winner = results[0]?.status === "fulfilled" ? "a" : "b";
    expect(await repo.get(base.id)).toEqual({
      ...base,
      name: winner,
      alertRulesVersion: 1,
    });
  });
});
