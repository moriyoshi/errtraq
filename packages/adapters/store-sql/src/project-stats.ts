import type { IssueId } from "@moriyoshi/errtraq-core";
import {
  PROJECT_STATS_SHARDS,
  projectStatsShard,
} from "@moriyoshi/errtraq-core/store";

/**
 * The project-wide hourly counter lives in `issue_stats_hourly` under reserved issue ids, one per
 * shard (`projectStatsShard`). A real issue id must start with a letter or digit
 * (`withIdentifierLimits`, core/identifier-limits.ts), so an id starting with `_` can never be an
 * issue's: the reserved rows cannot collide with, nor be returned for, a real issue. The table has
 * no foreign key or CHECK on `issue_id`, so no migration is needed.
 */
const PREFIX = "_project_stats:";

/** Every reserved id, one per shard. */
export const PROJECT_STATS_IDS: readonly string[] = Array.from(
  { length: PROJECT_STATS_SHARDS },
  (_, shard) => `${PREFIX}${String(shard).padStart(2, "0")}`,
);

/** The reserved `issue_id` of the project counter shard an issue's events add to. */
export function projectStatsId(issueId: IssueId): string {
  return PROJECT_STATS_IDS[projectStatsShard(issueId)] as string;
}
