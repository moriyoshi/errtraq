import { DynamoStoreError } from "./errors.js";
import { partition } from "./keys.js";
import {
  contentionDelay,
  type Driver,
  type Item,
  primary,
  queryIndex,
  s,
} from "./repository-base.js";

/** Token items per BatchWriteItem call: two deletes each (item and owner marker), 25 per call. */
const TOKENS_PER_BATCH = 12;
const PAGE = 100;

export interface LegacyTokenPurge {
  /** Token ids found, in index order (ids only; hashes and secrets are never read). */
  tokenIds: string[];
  /** Tokens whose items were deleted (0 unless `execute`). */
  deleted: number;
}

/** Inverse of `component()`: hex-encoded UTF-8 terminated by `!`. */
function decodeComponent(value: string): string | undefined {
  const match = /^((?:[0-9a-f]{2})+)!$/.exec(value);
  if (!match?.[1]) return undefined;
  const bytes = Uint8Array.from(match[1].match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

async function deleteBatch(driver: Driver, keys: Item[]): Promise<void> {
  let pending: Item[] = keys;
  for (let attempt = 0; pending.length && attempt < 10; attempt++) {
    const result = await driver.request("BatchWriteItem", {
      RequestItems: {
        [driver.table]: pending.map((Key) => ({ DeleteRequest: { Key } })),
      },
    });
    const left = (
      result.UnprocessedItems as
        | Record<string, { DeleteRequest?: { Key: Item } }[]>
        | undefined
    )?.[driver.table];
    pending = (left ?? []).flatMap((entry) =>
      entry.DeleteRequest ? [entry.DeleteRequest.Key] : [],
    );
    if (pending.length) await contentionDelay(attempt);
  }
  if (pending.length)
    throw new DynamoStoreError(
      "DynamoDB did not process the legacy token deletes",
      undefined,
      true,
    );
}

/**
 * List (and, with `execute`, delete) the inert `TOKEN|` items written before AUTH-a for one
 * organization, with their `KEYID|token|` markers. Queries only the `entity-list` partition
 * `tokens:<orgId>` (no table scan), so items written before that index existed are not found.
 * Idempotent. Only items whose key starts with `TOKEN|` are ever deleted.
 */
export async function purgeLegacyTokens(
  driver: Driver,
  orgId: string,
  options: { execute: boolean },
): Promise<LegacyTokenPurge> {
  const hash = partition("ENTITY", "tokens", orgId);
  const result: LegacyTokenPurge = { tokenIds: [], deleted: 0 };
  let start: Item | undefined;
  do {
    const page = await queryIndex(driver, {
      TableName: driver.table,
      IndexName: "entity-list",
      KeyConditionExpression: "#pk = :pk",
      ExpressionAttributeNames: { "#pk": "GSI7PK" },
      ExpressionAttributeValues: { ":pk": s(hash) },
      Limit: PAGE,
      ...(start ? { ExclusiveStartKey: start } : {}),
    });
    const targets: { id: string; keys: Item[] }[] = [];
    for (const row of (page.Items ?? []) as Item[]) {
      const PK = row.PK?.S,
        SK = row.SK?.S,
        id = decodeComponent(row.GSI7SK?.S ?? "");
      if (!PK?.startsWith("TOKEN|") || SK !== "DATA" || id === undefined)
        continue;
      targets.push({
        id,
        keys: [primary(PK), primary(partition("KEYID", "token", id))],
      });
    }
    result.tokenIds.push(...targets.map((target) => target.id));
    if (options.execute)
      for (let i = 0; i < targets.length; i += TOKENS_PER_BATCH) {
        const slice = targets.slice(i, i + TOKENS_PER_BATCH);
        await deleteBatch(
          driver,
          slice.flatMap((target) => target.keys),
        );
        result.deleted += slice.length;
      }
    start = page.LastEvaluatedKey as Item | undefined;
  } while (start);
  return result;
}
