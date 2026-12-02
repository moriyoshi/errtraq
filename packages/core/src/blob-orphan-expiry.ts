import { DEFAULT_PROJECT_RETENTION_DAYS } from "./bootstrap.js";
import { type Cursor, type Timestamp, toTimestamp } from "./domain.js";
import { redactLogText } from "./log-redaction.js";
import type { Logger, ProjectRepo } from "./ports.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Ages of the S3 lifecycle rules in `infra/modules/aws/s3` (the variable defaults), applied to
 * blob stores that have no lifecycle rules of their own (blob-fs). Keep them in step with the
 * module; the tests pin the values.
 */
/** `abandoned-envelopes`: `raw_retention_days`. */
export const ENVELOPE_ORPHAN_DAYS = 14;
/** `expired-record-claims`: `record_claim_retention_days`. */
export const RECORD_CLAIM_ORPHAN_DAYS = 30;
/** `overflow_orphan_margin_days`, added to the longest project retention. */
export const OVERFLOW_ORPHAN_MARGIN_DAYS = 7;

/** One age-only expiry: objects under `prefix` last written before `now - days` are removed. */
export interface OrphanExpiryRule {
  prefix: string;
  days: number;
}

/**
 * The expiry rules for a blob store without lifecycle rules. `maxProjectRetentionDays` is the
 * longest retention of any project (at least the default of 30, the module's
 * `max_event_retention_days`); overflow payloads of live events must never be expired, so the
 * age is that plus the margin. Project IDs are decimal digits, so one rule per leading digit
 * covers every project and leaves `payloads/records/` to its own rule, exactly as in the module.
 */
export function orphanExpiryRules(
  maxProjectRetentionDays: number,
): OrphanExpiryRule[] {
  const overflowDays =
    Math.max(DEFAULT_PROJECT_RETENTION_DAYS, maxProjectRetentionDays) +
    OVERFLOW_ORPHAN_MARGIN_DAYS;
  return [
    { prefix: "envelopes/", days: ENVELOPE_ORPHAN_DAYS },
    { prefix: "payloads/records/", days: RECORD_CLAIM_ORPHAN_DAYS },
    ...Array.from({ length: 10 }, (_, digit) => ({
      prefix: `payloads/${digit}`,
      days: overflowDays,
    })),
  ];
}

/** The longest retention over all projects, from a full project listing (no event reads). */
async function maxProjectRetention(
  projects: Pick<ProjectRepo, "list">,
): Promise<number> {
  let max = 0;
  let cursor: Cursor | undefined;
  do {
    const page = await projects.list(cursor, 200);
    for (const project of page.items)
      max = Math.max(max, project.retentionDays);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return max;
}

/**
 * Expire orphaned envelopes, overflow payloads and record claim checks by age on a blob store
 * with `expireOlderThan` (blob-fs). Failures are logged: when the project listing fails the
 * overflow rules are skipped (the age depends on it), never guessed. Returns objects removed.
 */
export async function expireOrphanedBlobs(
  deps: {
    projects: Pick<ProjectRepo, "list">;
    blobs: {
      expireOlderThan(prefix: string, olderThan: Timestamp): Promise<number>;
    };
    logger: Pick<Logger, "info" | "error">;
  },
  now: Timestamp,
): Promise<number> {
  let maxRetention: number | undefined;
  try {
    maxRetention = await maxProjectRetention(deps.projects);
  } catch (error) {
    deps.logger.error("Orphaned blob expiry could not list projects", {
      error: redactLogText(String(error)),
    });
  }
  let rules = orphanExpiryRules(maxRetention ?? 0);
  if (maxRetention === undefined)
    rules = rules.filter(
      (rule) =>
        !rule.prefix.startsWith("payloads/") ||
        rule.prefix === "payloads/records/",
    );
  let removed = 0;
  for (const rule of rules) {
    try {
      removed += await deps.blobs.expireOlderThan(
        rule.prefix,
        toTimestamp(new Date(Date.parse(now) - rule.days * DAY_MS)),
      );
    } catch (error) {
      deps.logger.error("Orphaned blob expiry failed", {
        prefix: rule.prefix,
        error: redactLogText(String(error)),
      });
    }
  }
  if (removed) deps.logger.info("Expired orphaned blobs", { removed });
  return removed;
}
