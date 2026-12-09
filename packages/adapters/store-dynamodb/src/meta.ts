import type {
  ArchiveState,
  ErasureRequest,
  MetaRepo,
  SubjectManifestRef,
} from "@moriyoshi/errtraq-core";
import {
  SubjectLeaseLostError,
  VersionConflictError,
} from "@moriyoshi/errtraq-core/store";
import { DynamoStoreError, DynamoTransactionCanceledError } from "./errors.js";
import { partition, sortKey } from "./keys.js";
import { indexPartition } from "./projects.js";
import {
  contentionDelay,
  type Driver,
  dataItem,
  get,
  itemData,
  pageIndex,
  s,
} from "./repository-base.js";

export const archivePk = (projectId: string) => partition("ARCHIVE", projectId);
const erasurePk = (projectId: string, id: string) =>
  partition("ERASURE", projectId, id);
const manifestPk = (projectId: string, day: string) =>
  partition("SUBJECTMANIFEST", projectId, day);
const globalHash = partition("ERASUREIDX", "all");
/** The `erasure-project` partition (GSI9) of a project's ledger: every state, keyed by request ID. */
export const projectHash = (projectId: string) =>
  partition("ERASUREIDX", "project", projectId);
/**
 * Sparse `entity-list` (GSI7) pair of a subject manifest, so the project purge can list a project's
 * days. A manifest last written before this pair existed is indexed by its next compare-and-set.
 */
export const manifestIndex = (projectId: string, day: string) => ({
  partition: indexPartition("subject-manifests", projectId),
  sort: sortKey(day),
});
const stateHash = (state: string) => partition("ERASUREIDX", "state", state);
const projectStateHash = (projectId: string, state: string) =>
  partition("ERASUREIDX", "project-state", projectId, state);
async function cas<T extends { version: number }>(
  driver: Driver,
  PK: string,
  expected: number | null,
  next: T,
  attributes: Record<string, { S: string }> = {},
): Promise<void> {
  if (
    (expected !== null && (!Number.isSafeInteger(expected) || expected < 0)) ||
    next.version !== (expected ?? -1) + 1
  )
    throw new VersionConflictError("Version conflict");
  const item = {
    ...dataItem(PK, next),
    version: { N: String(next.version) },
    ...attributes,
  };
  const condition =
    expected === null
      ? { ConditionExpression: "attribute_not_exists(PK)" }
      : {
          ConditionExpression: "#v = :expected",
          ExpressionAttributeNames: { "#v": "version" },
          ExpressionAttributeValues: { ":expected": { N: String(expected) } },
        };
  try {
    await driver.request("PutItem", {
      TableName: driver.table,
      Item: item,
      ...condition,
    });
  } catch (error) {
    if (
      error instanceof DynamoStoreError &&
      !error.ambiguous &&
      error.providerCode === "ConditionalCheckFailedException"
    )
      throw new VersionConflictError("Version conflict");
    throw error;
  }
}
export function metaRepository(driver: Driver): MetaRepo {
  return {
    getSubjectManifest: async (projectId, day) =>
      itemData<SubjectManifestRef>(
        await get(driver, manifestPk(projectId, day)),
      ),
    compareAndSetSubjectManifest: async (
      projectId,
      day,
      expected,
      next,
      lease,
    ) => {
      if (
        next.projectId !== projectId ||
        next.day !== day ||
        next.version !== (expected === null ? 0 : expected + 1) ||
        lease.projectId !== projectId
      )
        throw new VersionConflictError("Version conflict");
      // The owner lives in the stored state; the transaction below fences on the version, which
      // every takeover and renewal advances.
      const state = itemData<ArchiveState>(
        await get(driver, archivePk(projectId)),
      );
      if (
        !state ||
        state.version !== lease.version ||
        state.lease?.owner !== lease.owner
      )
        throw new SubjectLeaseLostError("The archive lease is not current");
      const item = {
        ...dataItem(
          manifestPk(projectId, day),
          next,
          manifestIndex(projectId, day),
        ),
        version: { N: String(next.version) },
      };
      for (let attempt = 0; attempt < 12; attempt++) {
        try {
          await driver.request("TransactWriteItems", {
            TransactItems: [
              {
                // The version alone fences the lease: the owner and expiry live in the same item
                // and change only through `acquire` (a takeover), `renew` and `release`, each a
                // CAS that advances `version`. An unchanged version therefore means the owner read
                // above still holds the lease at commit time, so no owner condition is needed.
                ConditionCheck: {
                  TableName: driver.table,
                  Key: { PK: s(archivePk(projectId)), SK: s("DATA") },
                  ConditionExpression: "#v = :lease",
                  ExpressionAttributeNames: { "#v": "version" },
                  ExpressionAttributeValues: {
                    ":lease": { N: String(lease.version) },
                  },
                },
              },
              {
                Put: {
                  TableName: driver.table,
                  Item: item,
                  ...(expected === null
                    ? { ConditionExpression: "attribute_not_exists(PK)" }
                    : {
                        ConditionExpression: "#v = :expected",
                        ExpressionAttributeNames: { "#v": "version" },
                        ExpressionAttributeValues: {
                          ":expected": { N: String(expected) },
                        },
                      }),
                },
              },
            ],
            ClientRequestToken: crypto.randomUUID(),
          });
          return;
        } catch (error) {
          if (!(error instanceof DynamoTransactionCanceledError)) throw error;
          const codes = error.reasons.map((reason) => reason.code);
          if (codes[0] === "ConditionalCheckFailed")
            throw new SubjectLeaseLostError("The archive lease is not current");
          if (codes[1] === "ConditionalCheckFailed")
            throw new VersionConflictError("Version conflict");
          if (
            !codes.some(
              (code) =>
                code === "TransactionConflict" ||
                code === "ProvisionedThroughputExceeded" ||
                code === "ThrottlingError",
            ) ||
            attempt === 11
          )
            throw error;
          await contentionDelay(attempt);
        }
      }
    },
    getArchiveState: async (projectId) =>
      itemData<ArchiveState>(await get(driver, archivePk(projectId))),
    compareAndSetArchiveState: async (projectId, expected, next) => {
      if (next.projectId !== projectId)
        throw new VersionConflictError("Version conflict");
      await cas(driver, archivePk(projectId), expected, next);
    },
    getErasureRequest: async (projectId, id) =>
      itemData<ErasureRequest>(await get(driver, erasurePk(projectId, id))),
    compareAndSetErasureRequest: async (projectId, id, expected, next) => {
      if (next.projectId !== projectId || next.id !== id)
        throw new VersionConflictError("Version conflict");
      const composite = `${sortKey(projectId)}${sortKey(id)}`;
      await cas(driver, erasurePk(projectId, id), expected, next, {
        GSI8PK: s(globalHash),
        GSI8SK: s(composite),
        GSI9PK: s(projectHash(projectId)),
        GSI9SK: s(sortKey(id)),
        GSI10PK: s(stateHash(next.state)),
        GSI10SK: s(composite),
        GSI11PK: s(projectStateHash(projectId, next.state)),
        GSI11SK: s(sortKey(id)),
      });
    },
    listErasureRequests: ({ projectId, state, cursor, limit }) => {
      const index = projectId ? (state ? 11 : 9) : state ? 10 : 8;
      const hash = projectId
        ? state
          ? projectStateHash(projectId, state)
          : projectHash(projectId)
        : state
          ? stateHash(state)
          : globalHash;
      return pageIndex<ErasureRequest>(
        driver,
        [
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "erasure-all",
          "erasure-project",
          "erasure-state",
          "erasure-project-state",
        ][index] ?? "",
        `GSI${index}PK`,
        `GSI${index}SK`,
        hash,
        JSON.stringify(["erasures", projectId ?? null, state ?? null]),
        cursor,
        limit,
      );
    },
  };
}
