import {
  type ArchiveState,
  ConflictError,
  type ErasureRequest,
  type Issue,
  type IssueId,
  NotFoundError,
  type ProjectId,
  type ProjectKey,
  type ProjectLeaseToken,
  SubjectLeaseLostError,
  type SubjectManifestRef,
  VersionConflictError,
} from "@moriyoshi/errtraq-core";
import type { D1Binding, D1Result } from "./kysely.js";

const pk = (...parts: string[]) => JSON.stringify(parts);

export async function activeKeyD1(
  db: D1Binding,
  key: ProjectKey,
): Promise<ProjectKey> {
  let results: D1Result[];
  try {
    results = await db.batch([
      db
        .prepare(
          "INSERT INTO keys(pk,project_id,lookup,data) SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM keys WHERE project_id=? AND coalesce(json_extract(data,'$.revokedAt'),'')='') RETURNING data",
        )
        .bind(
          key.id,
          key.projectId,
          key.publicKey,
          JSON.stringify(key),
          key.projectId,
        ),
      db
        .prepare(
          "SELECT data FROM keys WHERE project_id=? AND coalesce(json_extract(data,'$.revokedAt'),'')='' ORDER BY pk LIMIT 1",
        )
        .bind(key.projectId),
    ]);
  } catch (error) {
    if (/unique constraint/i.test(String(error)))
      throw new ConflictError("Natural key already exists");
    throw error;
  }
  const row = results[0]?.results[0] ?? results[1]?.results[0];
  if (!row) throw new Error("Missing active key result");
  return JSON.parse(String(row.data)) as ProjectKey;
}

export async function casD1(
  db: D1Binding,
  table: "archive_states" | "erasures",
  key: string,
  projectId: ProjectId,
  expected: number | null,
  next: ArchiveState | ErasureRequest,
): Promise<void> {
  if (
    next.projectId !== projectId ||
    next.version !== (expected === null ? 0 : expected + 1) ||
    ("id" in next && pk(projectId, next.id) !== key)
  )
    throw new VersionConflictError("Invalid version");
  const state = "state" in next ? next.state : null;
  const statement =
    expected === null
      ? db
          .prepare(
            `INSERT INTO ${table}(pk,project_id,version,state,data) VALUES(?,?,?,?,?) ON CONFLICT(pk) DO NOTHING RETURNING version`,
          )
          .bind(key, projectId, next.version, state, JSON.stringify(next))
      : db
          .prepare(
            `UPDATE ${table} SET version=?,state=?,data=? WHERE pk=? AND version=? RETURNING version`,
          )
          .bind(next.version, state, JSON.stringify(next), key, expected);
  const [result] = await db.batch([statement]);
  if (!result?.results.length)
    throw new VersionConflictError(
      expected === null ? "Already exists" : "Version mismatch",
    );
}

/**
 * Compare-and-set one subject manifest reference as a single statement: the archive-state fence
 * (version and holder) is part of the write's condition, so a stale lease holder never publishes.
 */
export async function casSubjectManifestD1(
  db: D1Binding,
  projectId: ProjectId,
  day: string,
  expected: number | null,
  next: SubjectManifestRef,
  lease: ProjectLeaseToken,
): Promise<void> {
  if (
    next.projectId !== projectId ||
    next.day !== day ||
    next.version !== (expected === null ? 0 : expected + 1)
  )
    throw new VersionConflictError("Invalid version");
  const key = pk(projectId, day);
  const fence =
    "EXISTS(SELECT 1 FROM archive_states WHERE pk=? AND version=? AND json_extract(data,'$.lease.owner')=?)";
  const fenceValues = [projectId, lease.version, lease.owner];
  const data = JSON.stringify(next);
  const statement =
    expected === null
      ? db
          .prepare(
            `INSERT INTO subject_manifests(pk,project_id,version,data) SELECT ?,?,?,? WHERE ${fence} ON CONFLICT(pk) DO NOTHING RETURNING version`,
          )
          .bind(key, projectId, next.version, data, ...fenceValues)
      : db
          .prepare(
            `UPDATE subject_manifests SET version=?,data=? WHERE pk=? AND version=? AND ${fence} RETURNING version`,
          )
          .bind(next.version, data, key, expected, ...fenceValues);
  const [result] = await db.batch([statement]);
  if (result?.results.length) return;
  const state = await db
    .prepare(
      "SELECT 1 AS ok FROM archive_states WHERE pk=? AND version=? AND json_extract(data,'$.lease.owner')=?",
    )
    .bind(...fenceValues)
    .all();
  if (lease.projectId !== projectId || !state.results.length)
    throw new SubjectLeaseLostError("The archive lease is not current");
  throw new VersionConflictError(
    expected === null ? "Already exists" : "Version mismatch",
  );
}

export async function updateIssueD1(
  db: D1Binding,
  projectId: ProjectId,
  issueId: IssueId,
  patch: Partial<Pick<Issue, "status" | "resolvedAt">>,
): Promise<Issue> {
  let expression = "data";
  const values: unknown[] = [];
  for (const key of ["status", "resolvedAt"] as const) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === undefined)
      expression = `json_remove(${expression}, '$.${key}')`;
    else {
      expression = `json_set(${expression}, '$.${key}', ?)`;
      values.push(value);
    }
  }
  const statusSql = Object.hasOwn(patch, "status") ? "?" : "status";
  if (Object.hasOwn(patch, "status")) values.push(patch.status ?? null);
  const [result] = await db.batch([
    db
      .prepare(
        `UPDATE issues SET data=${expression},status=${statusSql} WHERE pk=? RETURNING data`,
      )
      .bind(...values, pk(projectId, issueId)),
  ]);
  const row = result?.results[0];
  if (!row) throw new NotFoundError("Issue not found");
  return JSON.parse(String(row.data)) as Issue;
}

/**
 * One atomic batch (D1 has no interactive transaction): move the latest-event pointer to the
 * newest remaining event when the event it names is gone, then read the issue back.
 */
export async function repairIssueD1(
  db: D1Binding,
  projectId: ProjectId,
  issueId: IssueId,
): Promise<Issue> {
  const [updated, current] = await db.batch([
    db
      .prepare(
        `UPDATE issues SET data=json_set(issues.data,'$.lastEventId',e.event_id,'$.lastEventReceivedAt',e.received_at)
FROM (SELECT event_id,received_at FROM events WHERE project_id=? AND issue_id=? ORDER BY received_at DESC,event_id DESC LIMIT 1) AS e
WHERE issues.pk=? AND NOT EXISTS(SELECT 1 FROM events WHERE project_id=? AND event_id=json_extract(issues.data,'$.lastEventId'))
RETURNING issues.data AS data`,
      )
      .bind(projectId, issueId, pk(projectId, issueId), projectId),
    db
      .prepare("SELECT data FROM issues WHERE pk=?")
      .bind(pk(projectId, issueId)),
  ]);
  const row = updated?.results[0] ?? current?.results[0];
  if (!row) throw new NotFoundError("Issue not found");
  return JSON.parse(String(row.data)) as Issue;
}
