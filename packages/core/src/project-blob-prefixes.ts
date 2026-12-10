import type { ProjectId } from "./domain.js";

/**
 * Every blob key family a project owns, listable per project, in the order project deletion
 * removes them (`.agents-docs/PROJECT_DELETE_PLAN.md` sections 2.2 and 4.3). Envelopes go first:
 * they are the only input that can still create events. Project ids are decimal digit strings, so
 * `payloads/12/` never matches `payloads/123/` or `payloads/records/`.
 *
 * Not listed on purpose: `artifacts/chunks/<orgId>/` (organization scoped, not project owned) and
 * `cron/` (global cursors). The subject index is separate (`subjectIndexPrefix`): it is deleted
 * under the project's archive lease.
 */
export function projectBlobPrefixes(
  projectId: ProjectId,
  options: { archive?: boolean } = {},
): readonly string[] {
  // The archive worker alone writes `archive-overflow/`, and only a stack with an archive grants
  // its purpose to the role hosting the purge; without an archive the prefix is not listed.
  const overflow =
    options.archive === false
      ? []
      : [
          `archive-overflow/${projectId}/`,
          // The legacy manifest form `<projectId>%2F<seq>-...` (`manifestProjectId` still reads it).
          `archive-overflow/${projectId}%2F`,
        ];
  return [
    `envelopes/${projectId}/`,
    `payloads/${projectId}/`,
    `payloads/records/${projectId}/`,
    `artifacts/bundles/${projectId}/`,
    `artifacts/manifests/${projectId}/`,
    `artifacts/deploys/${projectId}/`,
    ...overflow,
    `erasure/${projectId}/`,
  ];
}

/** The subject index files of one project (`SubjectIndex` layout, ids are plain digits). */
export const subjectIndexPrefix = (projectId: ProjectId): string =>
  `subject-index/v1/p/${projectId}/`;

/**
 * Every blob key shape the core source builds (`${...}` written as `*`), and whether project
 * deletion accounts for it. A test scans `packages/core/src` for key literals and fails on a shape
 * missing here, so a new key builder cannot be added without deciding how project deletion
 * treats it.
 */
export const BLOB_KEY_SHAPES: Readonly<
  Record<string, "project-listed" | "subject-index" | "not-project-owned">
> = {
  "envelopes/": "project-listed",
  "envelopes/*/*/*/*": "project-listed",
  "payloads/*/*": "project-listed",
  "payloads/*": "project-listed",
  "payloads/*/": "project-listed",
  "payloads/": "project-listed",
  "payloads/records/": "project-listed",
  "payloads/records/*/*/*-*": "project-listed",
  "artifacts/bundles/*/*": "project-listed",
  "artifacts/manifests/*/*/*": "project-listed",
  "artifacts/deploys/*/*.json": "project-listed",
  "archive-overflow/": "project-listed",
  "erasure/*/*/files.json": "project-listed",
  "subject-index/": "subject-index",
  "artifacts/chunks/": "not-project-owned",
  "artifacts/chunks/*/*": "not-project-owned",
  "artifacts/manifests/": "project-listed",
  "artifacts/bundles/": "project-listed",
  "cron/": "not-project-owned",
  "cron/bundle-cleanup-cursor": "not-project-owned",
  "cron/bundle-orphan-sweep-cursor": "not-project-owned",
};
