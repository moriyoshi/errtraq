import type {
  ActiveStore,
  Issue,
  Occurrence,
  RecordInput,
  RecordResult,
  StoredEvent,
} from "@moriyoshi/errtraq-core";
import {
  firstEventFields,
  RecordGroupTooLarge,
  statsIncrements,
} from "@moriyoshi/errtraq-core/store";
import type { FirestoreClient, Write } from "@moriyoshi/errtraq-firestore-rest";
import {
  encodeFields,
  FirestoreCommitTooLargeError,
  FirestoreDocumentTooLargeError,
} from "@moriyoshi/errtraq-firestore-rest";
import { assertDocumentSize, create, entityData, set } from "./base.js";
import {
  COMMIT_BUDGET_BYTES,
  commitBytes,
  measuringTransaction,
} from "./commit-size.js";
import { eventFields, eventPath } from "./events.js";
import { issueFields, issuePath, issuePointerPath } from "./issues.js";
import { statsWrites } from "./stats.js";

function checkGroup(group: readonly RecordInput[]): void {
  if (!Array.isArray(group) || group.length < 1 || group.length > 10)
    throw new RangeError("Record group must contain 1 to 10 events");
  const first = group[0]?.occurrence;
  if (!first) throw new TypeError("Missing record group");
  for (const { occurrence, event } of group) {
    if (
      occurrence.projectId !== first.projectId ||
      occurrence.issueId !== first.issueId ||
      occurrence.fingerprint !== first.fingerprint ||
      occurrence.projectId !== event.projectId ||
      occurrence.issueId !== event.issueId ||
      occurrence.eventId !== event.eventId ||
      occurrence.receivedAt !== event.receivedAt
    )
      throw new TypeError("Record group identity mismatch");
    // Plain JSON only: reject values the documents could not hold before any request.
    JSON.stringify(occurrence);
    JSON.stringify(event);
  }
}

function newIssue(o: Occurrence): Issue {
  return {
    id: o.issueId,
    projectId: o.projectId,
    fingerprint: o.fingerprint,
    status: "unresolved",
    title: o.title,
    culprit: o.culprit,
    level: o.level,
    type: o.type,
    metadata: structuredClone(o.metadata),
    ...firstEventFields(o),
    firstSeen: o.receivedAt,
    lastSeen: o.receivedAt,
    count: 0,
    lastEventId: o.eventId,
    lastEventReceivedAt: o.receivedAt,
  };
}

/**
 * One transaction per group: read the issue and every event document (so concurrent writers of
 * the issue serialize or abort and retry), skip events that exist, create the new ones and
 * update or create the issue (plus its pointer). Atomicity of recordOccurrence is exactly this
 * transaction; idempotency on (projectId, eventId) is the event-document existence check.
 */
async function recordGroupInTransaction(
  client: FirestoreClient,
  group: readonly RecordInput[],
): Promise<RecordResult[]> {
  checkGroup(group);
  const first = (group[0] as RecordInput).occurrence;
  const { projectId, issueId } = first;
  // Encode every event up front: an oversized document fails before the transaction starts.
  const encoded = new Map<string, Awaited<ReturnType<typeof eventFields>>>();
  for (const { event } of group)
    if (!encoded.has(event.eventId))
      encoded.set(event.eventId, await eventFields(event));
  const eventIds = [...encoded.keys()];
  const pathOfIssue = issuePath(projectId, issueId);

  return client.runTransaction(async (tx) => {
    const [issueDoc, ...eventDocs] = await tx.batchGet([
      pathOfIssue,
      ...eventIds.map((id) => eventPath(projectId, id)),
    ]);
    const stored = new Map<string, StoredEvent>();
    eventIds.forEach((id, i) => {
      const doc = eventDocs[i];
      if (doc) stored.set(id, entityData<StoredEvent>(doc) as StoredEvent);
    });
    let issue: Issue | undefined = issueDoc
      ? entityData<Issue>(issueDoc)
      : undefined;
    const created = issue === undefined;
    const writes: Write[] = [];
    const seen = new Set<string>(stored.keys());
    const other = new Map<string, Issue>();
    // An event already stored under another issue is a duplicate of that issue.
    for (const [, event] of stored)
      if (event.issueId !== issueId && !other.has(event.issueId)) {
        const doc = await tx.get(issuePath(projectId, event.issueId));
        if (!doc) throw new Error("Stored event has no issue");
        other.set(event.issueId, entityData<Issue>(doc));
      }
    const results: RecordResult[] = [];
    let inserted = 0;
    const insertedEvents: StoredEvent[] = [];
    // The group position of each inserted event, to turn an event count into a group prefix.
    const insertedAt: number[] = [];
    for (const [position, { occurrence, event }] of group.entries()) {
      const existing = stored.get(event.eventId);
      if (seen.has(event.eventId)) {
        const owner =
          existing && existing.issueId !== issueId
            ? other.get(existing.issueId)
            : issue;
        if (!owner) throw new Error("Stored event has no issue");
        results.push({
          inserted: false,
          issue: structuredClone(owner),
          isNew: false,
          isRegression: false,
        });
        continue;
      }
      seen.add(event.eventId);
      if (issue && issue.id !== occurrence.issueId)
        throw new Error("Issue ID does not match fingerprint");
      if (issue && issue.fingerprint !== occurrence.fingerprint)
        throw new Error("Issue ID does not match fingerprint");
      const isNew = issue === undefined;
      const current: Issue = issue
        ? structuredClone(issue)
        : newIssue(occurrence);
      const isRegression =
        current.status === "resolved" &&
        (!current.resolvedAt || occurrence.receivedAt > current.resolvedAt);
      current.count++;
      if (occurrence.receivedAt < current.firstSeen)
        current.firstSeen = occurrence.receivedAt;
      if (
        occurrence.receivedAt > current.lastSeen ||
        (occurrence.receivedAt === current.lastSeen &&
          occurrence.eventId > current.lastEventId)
      ) {
        current.lastSeen = occurrence.receivedAt;
        current.lastEventReceivedAt = occurrence.receivedAt;
        current.lastEventId = occurrence.eventId;
      }
      if (isRegression) {
        current.status = "unresolved";
        delete current.resolvedAt;
      }
      issue = current;
      inserted++;
      insertedEvents.push(event);
      insertedAt.push(position);
      writes.push(
        create(
          eventPath(projectId, event.eventId),
          encoded.get(event.eventId) as NonNullable<
            ReturnType<typeof encoded.get>
          >,
        ),
      );
      results.push({
        inserted: true,
        issue: structuredClone(current),
        isNew,
        isRegression,
      });
    }
    if (inserted === 0 || !issue) return results;
    const issueDocument = issueFields(issue);
    assertDocumentSize(pathOfIssue, issueDocument);
    const eventWrites = [...writes];
    const issueWrites: Write[] = [
      created
        ? create(pathOfIssue, issueDocument)
        : set(pathOfIssue, issueDocument),
    ];
    if (created)
      issueWrites.push(
        set(
          issuePointerPath(projectId, issueId),
          encodeFields({ issueId, projectId }),
        ),
      );
    writes.push(
      ...issueWrites,
      ...(await statsWrites(
        tx,
        projectId,
        issueId,
        statsIncrements(insertedEvents),
      )),
    );
    // Byte-aware grouping: measure the whole request before sending it. A single inserted event
    // is left to the client's own check (its behavior is unchanged). When several do not fit,
    // find the longest group prefix that does and report it, so the caller splits there and
    // commits contiguous, in-order requests that each stay under the budget.
    if (
      insertedEvents.length > 1 &&
      commitBytes(writes) > COMMIT_BUDGET_BYTES
    ) {
      let fit: number | undefined;
      for (
        let n = insertedEvents.length - 1;
        n >= 1 && fit === undefined;
        n--
      ) {
        const prefix = [
          ...eventWrites.slice(0, n),
          ...issueWrites,
          ...(await statsWrites(
            measuringTransaction,
            projectId,
            issueId,
            statsIncrements(insertedEvents.slice(0, n)),
          )),
        ];
        // The next inserted event's position bounds the prefix: duplicates before it are free.
        if (commitBytes(prefix) <= COMMIT_BUDGET_BYTES) fit = insertedAt[n];
      }
      throw new RecordGroupTooLarge(group.length, fit);
    }
    try {
      // The wire body includes its token and request overhead; see COMMIT_BUDGET_BYTES.
      await tx.commit(writes, COMMIT_BUDGET_BYTES);
    } catch (error) {
      if (error instanceof FirestoreCommitTooLargeError)
        throw new RecordGroupTooLarge(group.length);
      throw error;
    }
    const final = issue;
    return results.map((result) =>
      result.issue.projectId === projectId && result.issue.id === issueId
        ? { ...result, issue: structuredClone(final) }
        : result,
    );
  });
}

/**
 * In-process writers of one issue run one after another. Firestore transactions lock
 * pessimistically: N concurrent read-then-write transactions on one document all take the read
 * lock and then deadlock on the upgrade until the server's lock timeout aborts them (observed on
 * the emulator: a 40-way burst never finished). Queueing per issue within a process removes that
 * self-inflicted contention; transactions still arbitrate between processes.
 */
const tails = new WeakMap<FirestoreClient, Map<string, Promise<unknown>>>();
function recordGroup(
  client: FirestoreClient,
  group: readonly RecordInput[],
): Promise<RecordResult[]> {
  const first = group[0]?.occurrence;
  if (!first || !Array.isArray(group))
    return recordGroupInTransaction(client, group); // rejects with the validation error
  const queues = tails.get(client) ?? new Map<string, Promise<unknown>>();
  tails.set(client, queues);
  const key = `${first.projectId}/${first.issueId}`;
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(() => recordGroupInTransaction(client, group));
  const tail = run.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

export function recordEvent(
  client: FirestoreClient,
): ActiveStore["recordEvent"] {
  return async (occurrence, event) => {
    if (
      occurrence.projectId !== event.projectId ||
      occurrence.eventId !== event.eventId ||
      occurrence.issueId !== event.issueId ||
      occurrence.receivedAt !== event.receivedAt
    )
      throw new Error("Occurrence and event mismatch");
    const [result] = await recordGroup(client, [{ occurrence, event }]);
    if (!result) throw new Error("Record produced no result");
    return result;
  };
}
export function recordEvents(
  client: FirestoreClient,
): ActiveStore["recordEvents"] {
  return async (group) => {
    try {
      return await recordGroup(client, group);
    } catch (error) {
      if (error instanceof FirestoreDocumentTooLargeError)
        throw new RecordGroupTooLarge(group.length);
      throw error;
    }
  };
}
