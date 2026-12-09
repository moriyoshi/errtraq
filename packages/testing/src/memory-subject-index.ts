import {
  type Cursor,
  type Day,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  type Page,
  type ProjectId,
  type ProjectLeaseToken,
  pageLimit,
  type ReducedSubjectKey,
  type SubjectEntry,
  type SubjectEventRef,
  type SubjectIndex,
  type Timestamp,
} from "@moriyoshi/errtraq-core";

const digestKey = (key: ReducedSubjectKey) =>
  JSON.stringify([key.field, key.version, key.digest]);

/**
 * In-memory `SubjectIndex` with the full contract: entries are appended (idempotent per logical
 * entry), looked up by exact reduced key, and logically removed by event. A removed event stays
 * masked, like a tombstone, even if a retry appends it again.
 */
export class InMemorySubjectIndex implements SubjectIndex {
  private readonly entries = new Map<string, SubjectEntry>();
  private readonly removed = new Set<string>();

  private static lease(projectId: ProjectId, lease?: ProjectLeaseToken) {
    if (lease && lease.projectId !== projectId)
      throw new Error("The lease belongs to another project");
  }

  async append(
    entries: readonly SubjectEntry[],
    _deliveryIds: readonly string[],
  ): Promise<void> {
    for (const entry of entries) {
      if (this.removed.has(`${entry.projectId}/${entry.eventId}`)) continue;
      this.entries.set(
        JSON.stringify([
          entry.projectId,
          digestKey(entry.subject),
          entry.eventId,
        ]),
        structuredClone(entry),
      );
    }
  }

  async lookup(
    projectId: ProjectId,
    keys: readonly ReducedSubjectKey[],
    before: Timestamp,
    options: { lease?: ProjectLeaseToken; cursor?: Cursor; limit?: number },
  ): Promise<Page<SubjectEventRef>> {
    InMemorySubjectIndex.lease(projectId, options.lease);
    const limit = pageLimit(options.limit);
    const wanted = new Set(keys.map(digestKey));
    const scope = JSON.stringify([
      "subject-index",
      projectId,
      [...wanted].sort(),
      before,
    ]);
    const after = decodeCursor(options.cursor, scope);
    if (
      after &&
      (after.length !== 2 ||
        typeof after[0] !== "string" ||
        typeof after[1] !== "string")
    )
      throw new InvalidCursorError("Invalid cursor");
    const refs = new Map<string, SubjectEventRef>();
    for (const entry of this.entries.values())
      if (
        entry.projectId === projectId &&
        entry.receivedAt <= before &&
        wanted.has(digestKey(entry.subject)) &&
        !this.removed.has(`${projectId}/${entry.eventId}`)
      )
        refs.set(entry.eventId, {
          projectId,
          issueId: entry.issueId,
          eventId: entry.eventId,
          receivedAt: entry.receivedAt,
        });
    const ordered = [...refs.values()]
      .sort(
        (a, b) =>
          (a.receivedAt < b.receivedAt
            ? -1
            : a.receivedAt > b.receivedAt
              ? 1
              : 0) ||
          (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0),
      )
      .filter(
        (ref) =>
          !after ||
          ref.receivedAt > (after[0] as string) ||
          (ref.receivedAt === after[0] && ref.eventId > (after[1] as string)),
      );
    const items = ordered.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        ordered.length > limit && last
          ? encodeCursor(scope, [last.receivedAt, last.eventId])
          : null,
    };
  }

  async remove(
    projectId: ProjectId,
    refs: readonly SubjectEventRef[],
  ): Promise<void> {
    for (const ref of refs) this.removed.add(`${projectId}/${ref.eventId}`);
    for (const [key, entry] of this.entries)
      if (
        entry.projectId === projectId &&
        refs.some((ref) => ref.eventId === entry.eventId)
      )
        this.entries.delete(key);
  }

  async compact(
    projectId: ProjectId,
    _day: Day,
    lease: ProjectLeaseToken,
  ): Promise<void> {
    InMemorySubjectIndex.lease(projectId, lease);
  }

  async expire(
    projectId: ProjectId,
    beforeDay: Day,
    lease: ProjectLeaseToken,
  ): Promise<number> {
    InMemorySubjectIndex.lease(projectId, lease);
    const expired = new Set<string>();
    for (const [key, entry] of this.entries)
      if (
        entry.projectId === projectId &&
        entry.receivedAt.slice(0, 10) < beforeDay
      ) {
        expired.add(entry.receivedAt.slice(0, 10));
        this.entries.delete(key);
      }
    return expired.size;
  }
}
