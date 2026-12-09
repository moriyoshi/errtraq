/** Opaque identifiers are serialized as strings at port boundaries. */
export type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type OrgId = Brand<string, "OrgId">;

/** Decimal-digit project identifier, as required by Sentry DSNs. */
export type ProjectId = Brand<string, "ProjectId">;

export type ProjectKeyId = Brand<string, "ProjectKeyId">;

/** Minted deterministically by core from (projectId, fingerprint). */
export type IssueId = Brand<string, "IssueId">;

export type EventId = Brand<string, "EventId">;

export type ReleaseId = Brand<string, "ReleaseId">;

export type ArtifactBundleId = Brand<string, "ArtifactBundleId">;

export type ErasureId = Brand<string, "ErasureId">;

/** UTC ISO 8601 with millisecond precision (Date.toISOString()), limited to four-digit years for lexical ordering. */
export type Timestamp = Brand<string, "Timestamp">;

export type Day = Brand<string, "Day">;

export type Cursor = Brand<string, "Cursor">;

/** Cursor advances past the last examined key, including filtered or stale entries.
 * A page may be empty with a continuation; null means the source is exhausted.
 * For merged streams it preserves each stream's consumed position, not prefetched rows. */
export interface Page<T> {
  items: T[];
  nextCursor: Cursor | null;
}

/** Exclusive key for merging active and archive pages. */
export interface EventPosition {
  receivedAt: Timestamp;
  eventId: EventId;
}

/** A page can be empty and still carry a continuation cursor. */
export interface EventPage {
  items: StoredEvent[];
  hasMore: boolean;
  nextCursor: Cursor | null;
}

export interface Org {
  id: OrgId;
  slug: string;
  name: string;
}

/**
 * Per-project rate rejection limits (counts only; the windows stay stack-wide). A project may
 * only tighten the stack's limits: a value above the stack's, or for a limit the stack leaves
 * disabled, is invalid. Absent fields leave the stack's limit in force.
 */
export interface ProjectRateLimits {
  /** Per-issue events per window; at most the stack's `issueRateLimit.events`. */
  issueEvents?: number;
  /** Candidate new issues per window; at most the stack's `newIssueCap.issues`. */
  newIssues?: number;
}

/** What fires an alert rule. `frequency` counts matching events in a fixed window. */
export type AlertTrigger =
  | "new-issue"
  | "regression"
  | "resolved"
  | "frequency";

/**
 * Filters of an alert rule; every present filter must match (all-of). `resolved` rules support
 * only `levels` (the issue's level) and `minIssueAgeSec`: a resolution has no event to match the
 * others against.
 */
export interface AlertFilters {
  /** The event level is one of these. */
  levels?: EventLevel[];
  /** The event environment is one of these (an event without one never matches). */
  environments?: string[];
  /** The event release is one of these (an event without one never matches). */
  releases?: string[];
  /** Every key is present on the event with exactly this value. */
  tags?: Record<string, string>;
  /** The issue is at least this old (now minus `firstSeen`) when the rule fires. */
  minIssueAgeSec?: number;
}

/**
 * An alert rule of a project (M7a). `channels` are names defined by the operator in the stack
 * (`alerts.channels`); a rule never carries a URL. `throttleSec` is the per-issue minimum gap
 * between two notifications of the rule. Rules are stored on `Project.alertRules` and validated
 * by `validateAlertRules`.
 */
export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AlertTrigger;
  /** Required for, and only allowed on, the `frequency` trigger. */
  frequency?: { events: number; windowSec: number };
  filters: AlertFilters;
  channels: string[];
  throttleSec: number;
}

export interface Project {
  id: ProjectId;
  orgId: OrgId;
  slug: string;
  name: string;
  retentionDays: number;
  rateLimits?: ProjectRateLimits;
  /** Alert rules, at most `ALERT_LIMITS.maxRules` and `ALERT_LIMITS.maxRulesBytes` serialized. */
  alertRules?: AlertRule[];
  /**
   * Optimistic-concurrency counter of `alertRules` (0 or absent when never written; old records
   * without the field read as 0). `ProjectRepo.put(project, { expectedVersion })` is a
   * compare-and-set on it, which the rules API (M7c) uses to answer 409 on a stale edit; a put
   * without the option stays last write wins.
   */
  alertRulesVersion?: number;
  /**
   * Set by the project-deletion flow (`.agents-docs/PROJECT_DELETE_PLAN.md`); absent on a live
   * project. While set, the project is hidden from every read except `ProjectRepo.getAny` and
   * `listPendingDeletion` (see `withProjectLifecycle`). Plain JSON in every store: no migration.
   */
  deletion?: ProjectDeletion;
}

/** The deletion mark of a project (`Project.deletion`). */
export interface ProjectDeletion {
  /** `pending`: the background purge is removing the project's data. `deleted`: the tombstone. */
  state: "pending" | "deleted";
  requestedAt: Timestamp;
  /** Principal.issuer / subject of the requester; never an email or a name. */
  by?: { issuer?: string; subject?: string };
  /** The slug before the mark renamed it (audit). */
  originalSlug: string;
  /** Progress that cannot be re-derived; written only by the purge job. */
  purge?: {
    archivePurgedAt?: Timestamp;
    /** First pass that found nothing left. */
    cleanPassAt?: Timestamp;
    passes: number;
  };
  /** Only on state `deleted`. */
  completedAt?: Timestamp;
}

export interface ProjectKey {
  id: ProjectKeyId;
  projectId: ProjectId;
  publicKey: string;
  revokedAt?: Timestamp;
}

export type IssueStatus = "unresolved" | "resolved" | "ignored";

export type EventLevel = "fatal" | "error" | "warning" | "info" | "debug";

export interface IssueDetails {
  title: string;
  culprit: string;
  level: EventLevel;
  type: string;
  metadata: Record<string, unknown>;
  /**
   * The creating event's `platform` and `logger` (as in Sentry, an issue keeps its first event's);
   * null when it had none. Absent on issues recorded before these fields existed.
   */
  platform?: string | null;
  logger?: string | null;
}

/** The first-event fields an issue takes from its creating occurrence, leaving absent ones out. */
export function firstEventFields(
  occurrence: IssueDetails,
): Pick<IssueDetails, "platform" | "logger"> {
  return {
    ...(occurrence.platform !== undefined
      ? { platform: occurrence.platform }
      : {}),
    ...(occurrence.logger !== undefined ? { logger: occurrence.logger } : {}),
  };
}

export interface Issue extends IssueDetails {
  id: IssueId;
  projectId: ProjectId;
  fingerprint: string;
  status: IssueStatus;
  resolvedAt?: Timestamp;
  firstSeen: Timestamp;
  lastSeen: Timestamp;
  /** Accepted event insertions ever recorded; retention and erasure never decrement it. */
  count: number;
  lastEventId: EventId;
  lastEventReceivedAt: Timestamp;
}

export interface Occurrence extends IssueDetails {
  issueId: IssueId;
  projectId: ProjectId;
  eventId: EventId;
  fingerprint: string;
  timestamp: Timestamp;
  receivedAt: Timestamp;
}

export interface StoredEvent {
  projectId: ProjectId;
  eventId: EventId;
  issueId: IssueId;
  timestamp: Timestamp;
  receivedAt: Timestamp;
  level: EventLevel;
  release?: string;
  environment?: string;
  tags: Record<string, string>;
  payload: Record<string, unknown>;
  payloadBlobKey?: string;
  /** Expiry is honored only by stores using the TTL delete strategy. */
  expiresAt?: Timestamp;
  user?: { id?: string; email?: string; username?: string; ipAddress?: string };
}

export interface ArchivedEvent extends StoredEvent {
  archiveBatch: string;
}

export interface Release {
  id: ReleaseId;
  projectId: ProjectId;
  version: string;
  createdAt: Timestamp;
  finalizedAt?: Timestamp;
}

export interface BundleManifest {
  blobKey: string;
  digest: string;
  debugIdCount: number;
}

export interface ArtifactBundle {
  id: ArtifactBundleId;
  projectId: ProjectId;
  releaseId: ReleaseId;
  blobKey: string;
  state: "pending" | "active";
  manifest: BundleManifest;
  pendingExpiresAt?: Timestamp;
  /** Files in the bundle manifest. Absent on records written before it was kept. */
  fileCount?: number;
  /** When assembly first registered the bundle; absent on older records. A bundle is immutable once active, so this is also its modification time. */
  createdAt?: Timestamp;
  /** A cleanup claim blocks activation and marker writes until deletion is finished. */
  cleanupStarted?: boolean;
  cleanupMarkersCleared?: boolean;
  cleanupId?: string;
}

export type SubjectSelector =
  | { kind: "userId" | "email" | "username" | "ipAddress"; value: string }
  | { kind: "eventIds"; eventIds: EventId[] };

/** The identity fields an erasure can target (the `StoredEvent.user` fields). */
export type SubjectField = "userId" | "email" | "username" | "ipAddress";
/**
 * A subject value after the reducer: never reversible to the subject. `version` names the
 * reducer version and pepper; `digest` is the HMAC (M4k). The M4j fake reducer is the identity.
 */
export type ReducedSubjectKey = {
  field: SubjectField;
  version: string;
  digest: string;
};
/** A normalized subject value, for rows that keep the field `raw` (`normalizeSubjectValue`). */
export type RawSubjectValue = { field: SubjectField; value: string };
/**
 * What the archive masks: reduced subject keys, or explicit event ids. A row matches a `reduced`
 * selector when its subject column equals a key's digest (the field is stored `reduced`) or, after
 * `normalizeSubjectValue`, one of the `raw` values (the field is stored `raw`, the default, or was
 * when the row was written). The raw values are plaintext held in memory for the match only: an
 * implementation never persists, logs or names them in object keys, summaries or records.
 */
export type ArchiveErasureSelector =
  | {
      kind: "reduced";
      keys: readonly ReducedSubjectKey[];
      raw?: readonly RawSubjectValue[];
    }
  | { kind: "eventIds"; eventIds: readonly EventId[] };
/** One subject index row: a reduced identity field of one event. Never carries a plaintext value. */
export type SubjectEntry = {
  projectId: ProjectId;
  subject: ReducedSubjectKey;
  issueId: IssueId;
  eventId: EventId;
  receivedAt: Timestamp;
};
/** A reference to one active-store event found through the subject index. */
export type SubjectEventRef = {
  projectId: ProjectId;
  issueId: IssueId;
  eventId: EventId;
  receivedAt: Timestamp;
};

/**
 * The published state of one project's subject index for one UTC day: an immutable manifest
 * object in the blob store (`blobKey`) that names the day's compacted files. `version` is the
 * compare-and-set counter (0 on creation).
 */
export type SubjectManifestRef = {
  projectId: ProjectId;
  day: Day;
  version: number;
  blobKey: string;
};

export type ErasureStatus =
  | "received"
  | "active-purged"
  | "archive-masked"
  | "archive-erased"
  | "done";

export type ErasureRequest = {
  id: ErasureId;
  projectId: ProjectId;
  version: number;
  requestedAt: Timestamp;
  stateChangedAt: Timestamp;
  maskSnapshotId?: string | null;
  rewriteSnapshotId?: string | null;
  filesBlobKey?: string;
} & (
  | { state: Exclude<ErasureStatus, "done">; selector: SubjectSelector }
  | { state: "done"; selectorHash: string; completedAt: Timestamp }
);

export interface ArchiveState {
  projectId: ProjectId;
  version: number;
  archivedThrough: Timestamp;
  seq: number;
  scanCursor?: Cursor;
  batch?: {
    id: string;
    /** `committing`: the archive append may or may not have happened (probe hasBatch). */
    state: "committing" | "committed";
    /** Blob listing the overflow payload keys of the batch rows, for the DELETE step. */
    overflowKey?: string;
    rowCount: number;
    dayRange: [Day, Day];
    maxReceivedAt: Timestamp;
  };
  lease?: { owner: string; until: Timestamp };
}

/** Validates the canonical UTC millisecond form. */
export function isTimestamp(value: string): value is Timestamp {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))
    return false;
  const date = new Date(value);
  return !Number.isNaN(date.valueOf()) && date.toISOString() === value;
}
/** Convert a valid date to the canonical serialized representation. */
export function toTimestamp(date: Date): Timestamp {
  const value = date.toISOString();
  if (!isTimestamp(value))
    throw new RangeError("Timestamp outside canonical range");
  return value;
}
/** Parse only canonical timestamps. */
export function parseTimestamp(value: string): Timestamp {
  if (!isTimestamp(value)) throw new RangeError("Invalid timestamp");
  return value;
}
/**
 * Sentry project IDs contain decimal digits only. `"0"` is refused: `/api/0/*` is the management
 * API, so a project 0 would make the DSN ingest path `/api/0/envelope/` ambiguous (and the
 * CloudFront behaviors route `/api/0/*` to the API function, not ingest). Minted IDs start at 1.
 */
export function isProjectId(value: string): value is ProjectId {
  return /^\d+$/.test(value) && value !== "0";
}
