import { UnsupportedSchemaVersionError } from "@moriyoshi/errtraq-core";
import type { D1Binding } from "./kysely.js";

export const D1_RECORD_TABLE = `CREATE TABLE IF NOT EXISTS d1_record (batch TEXT NOT NULL, ordinal INTEGER NOT NULL, event_pk TEXT NOT NULL, issue_pk TEXT NOT NULL, occurrence TEXT NOT NULL, event TEXT NOT NULL, initial_issue TEXT NOT NULL, hour TEXT NOT NULL, facets TEXT NOT NULL, inserted INTEGER NOT NULL, is_new INTEGER NOT NULL, is_regression INTEGER NOT NULL, PRIMARY KEY(batch,ordinal))`;

/**
 * Applies a recorded row to the shared tables. Shared schema step 12 (d1/migrate.ts) replaces an
 * older copy of this trigger in the batch that drops the event user columns it wrote.
 */
export const D1_RECORD_APPLY_TRIGGER = `CREATE TRIGGER IF NOT EXISTS d1_record_apply AFTER INSERT ON d1_record WHEN NEW.inserted=1 BEGIN
      INSERT INTO events(pk,project_id,event_id,issue_id,received_at,level,release,environment,tags,data)
      VALUES(NEW.event_pk,json_extract(NEW.event,'$.projectId'),json_extract(NEW.event,'$.eventId'),json_extract(NEW.event,'$.issueId'),json_extract(NEW.event,'$.receivedAt'),json_extract(NEW.event,'$.level'),json_extract(NEW.event,'$.release'),json_extract(NEW.event,'$.environment'),json_extract(NEW.event,'$.tags'),NEW.event);
      INSERT INTO issues(pk,project_id,issue_id,fingerprint,status,first_seen,last_seen,count,data)
      VALUES(NEW.issue_pk,json_extract(NEW.occurrence,'$.projectId'),json_extract(NEW.occurrence,'$.issueId'),json_extract(NEW.occurrence,'$.fingerprint'),'unresolved',json_extract(NEW.occurrence,'$.receivedAt'),json_extract(NEW.occurrence,'$.receivedAt'),1,NEW.initial_issue)
      ON CONFLICT(pk) DO UPDATE SET
        status=CASE WHEN NEW.is_regression=1 THEN 'unresolved' ELSE issues.status END,
        first_seen=min(issues.first_seen,excluded.first_seen),
        last_seen=max(issues.last_seen,excluded.last_seen),
        count=issues.count+1,
        data=CASE WHEN NEW.is_regression=1 THEN json_remove(json_set(issues.data,'$.status','unresolved','$.count',issues.count+1,'$.firstSeen',min(issues.first_seen,excluded.first_seen),'$.lastSeen',max(issues.last_seen,excluded.last_seen),'$.lastEventId',CASE WHEN excluded.last_seen>issues.last_seen OR (excluded.last_seen=issues.last_seen AND json_extract(NEW.event,'$.eventId')>json_extract(issues.data,'$.lastEventId')) THEN json_extract(NEW.event,'$.eventId') ELSE json_extract(issues.data,'$.lastEventId') END,'$.lastEventReceivedAt',CASE WHEN excluded.last_seen>issues.last_seen OR (excluded.last_seen=issues.last_seen AND json_extract(NEW.event,'$.eventId')>json_extract(issues.data,'$.lastEventId')) THEN excluded.last_seen ELSE json_extract(issues.data,'$.lastEventReceivedAt') END),'$.resolvedAt')
        ELSE json_set(issues.data,'$.count',issues.count+1,'$.firstSeen',min(issues.first_seen,excluded.first_seen),'$.lastSeen',max(issues.last_seen,excluded.last_seen),'$.lastEventId',CASE WHEN excluded.last_seen>issues.last_seen OR (excluded.last_seen=issues.last_seen AND json_extract(NEW.event,'$.eventId')>json_extract(issues.data,'$.lastEventId')) THEN json_extract(NEW.event,'$.eventId') ELSE json_extract(issues.data,'$.lastEventId') END,'$.lastEventReceivedAt',CASE WHEN excluded.last_seen>issues.last_seen OR (excluded.last_seen=issues.last_seen AND json_extract(NEW.event,'$.eventId')>json_extract(issues.data,'$.lastEventId')) THEN excluded.last_seen ELSE json_extract(issues.data,'$.lastEventReceivedAt') END) END;
      INSERT INTO issue_stats_hourly VALUES(json_extract(NEW.event,'$.projectId'),json_extract(NEW.event,'$.issueId'),NEW.hour,1) ON CONFLICT(project_id,issue_id,hour) DO UPDATE SET count=count+1;
      INSERT INTO issue_tag_totals SELECT json_extract(NEW.event,'$.projectId'),json_extract(NEW.event,'$.issueId'),json_extract(j.value,'$.key'),NOT EXISTS(SELECT 1 FROM issue_tag_counts WHERE project_id=json_extract(NEW.event,'$.projectId') AND issue_id=json_extract(NEW.event,'$.issueId') AND tag_key=json_extract(j.value,'$.key') AND tag_value=json_extract(j.value,'$.value')),1 FROM json_each(NEW.facets) j WHERE 1 ON CONFLICT(project_id,issue_id,tag_key) DO UPDATE SET total_values=total_values+excluded.total_values,total_count=total_count+1;
      INSERT INTO issue_tag_counts SELECT json_extract(NEW.event,'$.projectId'),json_extract(NEW.event,'$.issueId'),json_extract(j.value,'$.key'),json_extract(j.value,'$.value'),1 FROM json_each(NEW.facets) j WHERE 1 ON CONFLICT(project_id,issue_id,tag_key,tag_value) DO UPDATE SET count=count+1;
    END`;

/** Proof-only, versioned D1 scratch schema. The enclosing batch removes all scratch rows. */
export async function migrateRecordSchema(db: D1Binding): Promise<void> {
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS d1_record_version (version INTEGER PRIMARY KEY)",
    ),
  ]);
  const version = await db
    .prepare(
      "SELECT coalesce(max(version),0) AS version FROM d1_record_version",
    )
    .all<{ version: number }>();
  if (Number(version.results[0]?.version ?? 0) > 1)
    throw new UnsupportedSchemaVersionError(
      "Unsupported D1 record schema version",
    );
  const statements = [
    D1_RECORD_TABLE,
    `CREATE TABLE IF NOT EXISTS d1_bundle_guard (ok INTEGER NOT NULL)`,
    `CREATE TRIGGER IF NOT EXISTS d1_bundle_guard_check BEFORE INSERT ON d1_bundle_guard WHEN NEW.ok<>1 BEGIN SELECT RAISE(ABORT,'D1 bundle conflict'); END`,
    `CREATE TRIGGER IF NOT EXISTS d1_record_validate BEFORE INSERT ON d1_record WHEN NEW.inserted=1 AND EXISTS(SELECT 1 FROM issues WHERE pk=NEW.issue_pk AND fingerprint<>json_extract(NEW.occurrence,'$.fingerprint')) BEGIN SELECT RAISE(ABORT,'Issue fingerprint mismatch'); END`,
    D1_RECORD_APPLY_TRIGGER,
    `INSERT OR IGNORE INTO d1_record_version VALUES(1)`,
  ];
  await db.batch(statements.map((statement) => db.prepare(statement)));
}
