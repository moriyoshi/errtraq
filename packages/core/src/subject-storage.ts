import type {
  ProjectId,
  ReducedSubjectKey,
  StoredEvent,
  SubjectEntry,
  SubjectField,
} from "./domain.js";
import { InvalidSubjectValueError } from "./errors.js";
import type { Logger, SubjectIndex, SubjectReducer } from "./ports.js";

/**
 * How one identity field of an event is kept in the active store and the archive:
 * `raw` keeps the value (the UI can show it, erasure must delete it), `reduced` keeps only the
 * reducer digest (equality, no display), `drop` removes the promoted field. None of them scrubs
 * the event payload, overflow blobs or staged envelopes (SUBJECT_INDEX_DESIGN.md).
 */
export type SubjectStorageMode = "raw" | "reduced" | "drop";

/** Per-field storage; an absent field is `raw`. */
export type SubjectStoragePolicy = Partial<
  Record<SubjectField, SubjectStorageMode>
>;

export const SUBJECT_FIELDS = [
  "userId",
  "email",
  "username",
  "ipAddress",
] as const satisfies readonly SubjectField[];

/** The `StoredEvent.user` property a subject field is promoted to. */
export const SUBJECT_USER_PROPERTY = {
  userId: "id",
  email: "email",
  username: "username",
  ipAddress: "ipAddress",
} as const satisfies Record<
  SubjectField,
  keyof NonNullable<StoredEvent["user"]>
>;

export interface SubjectIndexerOptions {
  reducer: SubjectReducer & {
    /** Every readable version label; absent on a reducer that only knows its write version. */
    readVersions?(
      projectId: ProjectId,
      field: SubjectField,
    ): Promise<readonly string[]>;
  };
  /** Per-field storage mode; a function may vary it by project. */
  storage?:
    | SubjectStoragePolicy
    | ((projectId: ProjectId) => SubjectStoragePolicy);
  logger?: Pick<Logger, "warn">;
}

/**
 * The consumer's view of the subject pipeline: derive the reduced keys from an event's raw
 * identity fields, apply the storage mode to what is persisted, and turn keys (or an already
 * persisted event) into index entries.
 */
export class SubjectIndexer {
  constructor(private readonly options: SubjectIndexerOptions) {}

  get reducer(): SubjectReducer {
    return this.options.reducer;
  }

  private modeOf(
    projectId: ProjectId,
    field: SubjectField,
  ): SubjectStorageMode {
    const { storage } = this.options;
    const policy = typeof storage === "function" ? storage(projectId) : storage;
    return policy?.[field] ?? "raw";
  }

  /**
   * The write keys of the raw values on a freshly normalized event. A value the reducer rejects
   * contributes no key (it could never be matched by a selector either) and is counted in the
   * log without its content.
   */
  async keysOf(
    event: Pick<StoredEvent, "projectId" | "user">,
  ): Promise<ReducedSubjectKey[]> {
    const keys: ReducedSubjectKey[] = [];
    for (const field of SUBJECT_FIELDS) {
      const value = event.user?.[SUBJECT_USER_PROPERTY[field]];
      if (!value) continue;
      try {
        const key = await this.options.reducer.writeKey(
          event.projectId,
          field,
          value,
        );
        if (key) keys.push(key);
      } catch (error) {
        if (!(error instanceof InvalidSubjectValueError)) throw error;
        this.options.logger?.warn("Skipping an unindexable subject value", {
          field,
        });
      }
    }
    return keys;
  }

  /**
   * Apply the storage mode to the event that is about to be persisted. `keys` come from `keysOf`
   * on the same event (before this call): a `reduced` field keeps its digest; a field with no key
   * (not indexed, or an invalid value) cannot be reduced and is dropped rather than stored raw.
   */
  applyStorage(
    event: StoredEvent,
    keys: readonly ReducedSubjectKey[],
  ): StoredEvent {
    const user = event.user;
    if (!user) return event;
    const next = { ...user };
    for (const field of SUBJECT_FIELDS) {
      const property = SUBJECT_USER_PROPERTY[field];
      if (next[property] === undefined) continue;
      const mode = this.modeOf(event.projectId, field);
      if (mode === "raw") continue;
      const key = keys.find((candidate) => candidate.field === field);
      if (mode === "reduced" && key) next[property] = key.digest;
      else delete next[property];
    }
    if (Object.values(next).every((value) => value === undefined))
      delete event.user;
    else event.user = next;
    return event;
  }

  /** One index entry per key of one event. */
  entries(
    event: Pick<
      StoredEvent,
      "projectId" | "issueId" | "eventId" | "receivedAt"
    >,
    keys: readonly ReducedSubjectKey[],
  ): SubjectEntry[] {
    return keys.map((subject) => ({
      projectId: event.projectId,
      subject,
      issueId: event.issueId,
      eventId: event.eventId,
      receivedAt: event.receivedAt,
    }));
  }

  /**
   * The keys of an event that is already persisted (duplicate repair): `raw` fields are reduced
   * again, `reduced` fields are the stored digest under every readable key-version label (the
   * digest does not record the pepper it was made with, so a rotation between the first write
   * and the repair cannot mislabel it), and fields that were dropped fall back to the keys
   * derived from the arriving copy of the event (the same event id, so the same identity),
   * `fallback`.
   */
  async keysOfStored(
    persisted: Pick<StoredEvent, "projectId" | "user">,
    fallback: readonly ReducedSubjectKey[],
  ): Promise<ReducedSubjectKey[]> {
    const keys: ReducedSubjectKey[] = [];
    for (const field of SUBJECT_FIELDS) {
      const value = persisted.user?.[SUBJECT_USER_PROPERTY[field]];
      const mode = this.modeOf(persisted.projectId, field);
      if (mode === "raw" && value) {
        const [key] = await this.keysOf({
          projectId: persisted.projectId,
          user: { [SUBJECT_USER_PROPERTY[field]]: value },
        });
        if (key) keys.push(key);
      } else if (mode === "reduced" && value) {
        // The digest does not say which pepper produced it, so it is indexed under every readable
        // version: extra entries only widen the match, and erasure re-checks each event.
        const { reducer } = this.options;
        const versions = reducer.readVersions
          ? await reducer.readVersions(persisted.projectId, field)
          : [await reducer.writeVersion(persisted.projectId, field)].filter(
              (version): version is string => version !== null,
            );
        for (const version of versions)
          keys.push({ field, version, digest: value });
      } else {
        const key = fallback.find((candidate) => candidate.field === field);
        if (key) keys.push(key);
      }
    }
    return keys;
  }
}

/** The part of `SubjectIndex` the consumer uses. */
export type ConsumerSubjectIndex = Pick<SubjectIndex, "append" | "remove">;
