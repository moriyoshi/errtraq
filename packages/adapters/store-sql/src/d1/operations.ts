import {
  type ArchiveState,
  ConflictError,
  type ErasureRequest,
  type Issue,
  type IssueId,
  NotFoundError,
  type ProjectId,
  type ProjectKey,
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
