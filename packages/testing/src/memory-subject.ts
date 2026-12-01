import type {
  ActiveStore,
  Cursor,
  ErasureSubjectIndex,
  Page,
  ProjectId,
  ReducedSubjectKey,
  SubjectEventRef,
  SubjectField,
  SubjectReducer,
  Timestamp,
} from "@moriyoshi/errtraq-core";

/**
 * Test fake of the M4j subject reducer: the identity. A reduced key's digest is the plain value
 * (`version: "identity"`), which is what `MemoryArchiveStore` matches on. The HMAC reducer is M4k.
 */
export class IdentitySubjectReducer implements SubjectReducer {
  constructor(
    private readonly unsupported: ReadonlySet<SubjectField> = new Set(),
  ) {}
  async readKeys(
    _projectId: ProjectId,
    field: SubjectField,
    value: string,
  ): Promise<readonly ReducedSubjectKey[]> {
    return this.unsupported.has(field)
      ? []
      : [{ field, version: "identity", digest: value }];
  }
  async writeKey(
    projectId: ProjectId,
    field: SubjectField,
    value: string,
  ): Promise<ReducedSubjectKey | null> {
    return (await this.readKeys(projectId, field, value))[0] ?? null;
  }
  async writeVersion(_projectId: ProjectId, field: SubjectField) {
    return this.unsupported.has(field) ? null : "identity";
  }
  async supports(_projectId: ProjectId, field: SubjectField) {
    return !this.unsupported.has(field);
  }
}

const USER_PROPERTY = {
  userId: "id",
  email: "email",
  username: "username",
  ipAddress: "ipAddress",
} as const;

/**
 * Erasure-test subject index. It derives its entries from the active store's events (the consumer's
 * inline `append` is M4k), minus the refs `remove` was called for, so a test needs no separate
 * indexing step. Entries removed stay removed even if an event with the same id reappears.
 */
export class MemorySubjectIndex implements ErasureSubjectIndex {
  private readonly removed = new Set<string>();
  /** Every `lookup` call, for assertions on leases and cutoffs. */
  readonly lookups: { before: Timestamp; hasLease: boolean }[] = [];
  /**
   * `reducer`: derive each event's keys with it, as the consumer's inline append does (an HMAC
   * reducer). Absent: the identity, a key's digest is the stored value.
   */
  constructor(
    private readonly store: Pick<ActiveStore, "events">,
    private readonly reducer?: Pick<SubjectReducer, "readKeys">,
  ) {}

  private async matches(
    projectId: ProjectId,
    stored: unknown,
    key: ReducedSubjectKey,
  ): Promise<boolean> {
    if (typeof stored !== "string") return false;
    if (!this.reducer) return stored === key.digest;
    try {
      return (await this.reducer.readKeys(projectId, key.field, stored)).some(
        (derived) =>
          derived.version === key.version && derived.digest === key.digest,
      );
    } catch {
      return false;
    }
  }

  async lookup(
    projectId: ProjectId,
    keys: readonly ReducedSubjectKey[],
    before: Timestamp,
    options: {
      lease?: unknown;
      cursor?: Cursor;
      limit?: number;
    },
  ): Promise<Page<SubjectEventRef>> {
    this.lookups.push({ before, hasLease: options.lease !== undefined });
    const refs: SubjectEventRef[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.store.events.scanOlderThan(
        projectId,
        "9999-12-31T23:59:59.999Z" as Timestamp,
        { cursor, limit: 100 },
      );
      for (const event of page.items) {
        if (
          event.receivedAt > before ||
          this.removed.has(`${projectId}/${event.eventId}`)
        )
          continue;
        let hit = false;
        for (const key of keys)
          if (
            await this.matches(
              projectId,
              event.user?.[USER_PROPERTY[key.field]],
              key,
            )
          ) {
            hit = true;
            break;
          }
        if (hit)
          refs.push({
            projectId,
            issueId: event.issueId,
            eventId: event.eventId,
            receivedAt: event.receivedAt,
          });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const limit = options.limit ?? 100;
    return { items: refs.slice(0, limit), nextCursor: null };
  }

  async remove(projectId: ProjectId, refs: readonly SubjectEventRef[]) {
    for (const ref of refs) this.removed.add(`${projectId}/${ref.eventId}`);
  }
}
