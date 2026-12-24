import {
  facetsOf,
  firstEventFields,
  hourStart,
  type Issue,
  RecordGroupTooLarge,
  type RecordInput,
  type RecordResult,
} from "@moriyoshi/errtraq-core";
import { projectStatsId } from "../project-stats.js";
import type { D1Binding } from "./kysely.js";

const pk = (...parts: string[]) => JSON.stringify(parts);
const encoder = new TextEncoder();
const ROW_BUDGET = 1_900_000;
const GROUP_BUDGET = 8_000_000;

/** A single batch, with input order and outcomes carried through transactional scratch rows. */
export async function recordD1(
  db: D1Binding,
  group: readonly RecordInput[],
): Promise<readonly RecordResult[]> {
  if (!Array.isArray(group) || group.length < 1 || group.length > 10)
    throw new RangeError("Record group must contain 1 to 10 events");
  const first = group[0]?.occurrence;
  if (!first) throw new TypeError("Missing record group");
  const batchId = crypto.randomUUID();
  let groupBytes = 0;
  const inputs = group.map(({ occurrence, event }, ordinal) => {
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
    const eventPk = pk(event.projectId, event.eventId);
    const issuePk = pk(event.projectId, event.issueId);
    const initial = {
      id: occurrence.issueId,
      projectId: occurrence.projectId,
      fingerprint: occurrence.fingerprint,
      status: "unresolved",
      title: occurrence.title,
      culprit: occurrence.culprit,
      level: occurrence.level,
      type: occurrence.type,
      metadata: occurrence.metadata,
      ...firstEventFields(occurrence),
      firstSeen: occurrence.receivedAt,
      lastSeen: occurrence.receivedAt,
      count: 1,
      lastEventId: occurrence.eventId,
      lastEventReceivedAt: occurrence.receivedAt,
    };
    const eventJson = JSON.stringify(event);
    const values = [
      batchId,
      ordinal,
      eventPk,
      issuePk,
      JSON.stringify(occurrence),
      eventJson,
      JSON.stringify(initial),
      hourStart(event.receivedAt),
      JSON.stringify(facetsOf(event)),
    ];
    // Bound all stored columns and SQLite record overhead, not only payload bytes.
    const bytes = (parts: readonly unknown[]) =>
      parts.reduce<number>(
        (size, value) => size + encoder.encode(String(value ?? "")).length,
        256,
      );
    const eventRow = [
      eventPk,
      event.projectId,
      event.eventId,
      event.issueId,
      event.receivedAt,
      event.user?.id,
      event.user?.email,
      event.user?.username,
      event.user?.ipAddress,
      event.level,
      event.release,
      event.environment,
      JSON.stringify(event.tags),
      eventJson,
    ];
    const issueRow = [
      issuePk,
      occurrence.projectId,
      occurrence.issueId,
      occurrence.fingerprint,
      "unresolved",
      occurrence.receivedAt,
      occurrence.receivedAt,
      1,
      JSON.stringify(initial),
    ];
    const scratchBytes = bytes(values);
    groupBytes += scratchBytes;
    if (
      scratchBytes > ROW_BUDGET ||
      bytes(eventRow) > ROW_BUDGET ||
      bytes(issueRow) > ROW_BUDGET ||
      groupBytes > GROUP_BUDGET
    )
      throw new RecordGroupTooLarge(group.length);
    return db
      .prepare(`INSERT INTO d1_record(batch,ordinal,event_pk,issue_pk,occurrence,event,initial_issue,hour,facets,inserted,is_new,is_regression)
      VALUES(?,?,?,?,?,?,?,?,?,NOT EXISTS(SELECT 1 FROM events WHERE pk=?),NOT EXISTS(SELECT 1 FROM events WHERE pk=?) AND NOT EXISTS(SELECT 1 FROM issues WHERE pk=?),NOT EXISTS(SELECT 1 FROM events WHERE pk=?) AND EXISTS(SELECT 1 FROM issues WHERE pk=? AND status='resolved' AND (json_extract(data,'$.resolvedAt') IS NULL OR json_extract(data,'$.resolvedAt')<?)))`)
      .bind(
        ...values,
        eventPk,
        eventPk,
        issuePk,
        eventPk,
        issuePk,
        occurrence.receivedAt,
      );
  });
  // The project counter shard's bucket, one statement per record (the trigger writes the
  // per-issue bucket); a record that was not inserted (a duplicate) adds nothing.
  const projectStats = group.map(({ event }, ordinal) =>
    db
      .prepare(
        `INSERT INTO issue_stats_hourly SELECT ?,?,hour,1 FROM d1_record WHERE batch=? AND ordinal=? AND inserted=1 ON CONFLICT(project_id,issue_id,hour) DO UPDATE SET count=count+1`,
      )
      .bind(event.projectId, projectStatsId(event.issueId), batchId, ordinal),
  );
  const result = await db.batch([
    ...inputs,
    ...projectStats,
    db
      .prepare(
        "SELECT r.inserted,r.is_new,r.is_regression,i.data FROM d1_record r JOIN events e ON e.pk=r.event_pk JOIN issues i ON i.pk=json_array(e.project_id,e.issue_id) WHERE r.batch=? ORDER BY r.ordinal",
      )
      .bind(batchId),
    db.prepare("DELETE FROM d1_record WHERE batch=?").bind(batchId),
  ]);
  const rows = result.at(-2)?.results ?? [];
  if (rows.length !== group.length)
    throw new Error("Incomplete D1 record results");
  return rows.map((row) => ({
    inserted: row.inserted === 1,
    isNew: row.is_new === 1,
    isRegression: row.is_regression === 1,
    issue: JSON.parse(String(row.data)) as Issue,
  }));
}
