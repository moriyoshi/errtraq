// Runtime-only store utilities; this entry does not import stack schemas.

export { archiveRow } from "./archive-rows.js";
export {
  decodeCursor,
  encodeCursor,
  eventCursorScope,
  pageLimit,
} from "./cursor.js";
export { firstEventFields } from "./domain.js";
export {
  BlobCorruptError,
  ConflictError,
  InvalidCursorError,
  InvalidIdentifierError,
  NotFoundError,
  RecordGroupTooLarge,
  SubjectLeaseLostError,
  UnsupportedQueryError,
  VersionConflictError,
} from "./errors.js";
export {
  assertIdentifier,
  assertIndexedText,
  withIdentifierLimits,
} from "./identifier-limits.js";
export { bundleDebugIdsDigest } from "./ids.js";
export {
  lifecycleProjects,
  UNSUPPORTED_PURGE,
  withProjectLifecycle,
} from "./project-lifecycle.js";
export {
  assertFacetKey,
  assertFacetLimit,
  assertStatsRange,
  DAY_MS,
  FACET_KEYS,
  type FacetKey,
  facetsOf,
  HOUR_MS,
  hourStart,
  isFacetKey,
  MAX_FACET_TOP_VALUES,
  MAX_FACET_VALUE_CHARS,
  MAX_STATS_ISSUES,
  PROJECT_STATS_SHARDS,
  projectStatsShard,
  STATS_RETENTION_DAYS,
  type StatsIncrements,
  statsCutoff,
  statsIncrements,
} from "./stats.js";
export { rawSubjectMatches } from "./subject-reducer.js";
