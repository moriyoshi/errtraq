import type {
  ArtifactBundle,
  ProjectKey,
  ProjectPurgeRepo,
  Release,
} from "@moriyoshi/errtraq-core";
import {
  type FirestoreClient,
  NAME_FIELD,
  type Query,
  type RawDocument,
  type Write,
} from "@moriyoshi/errtraq-firestore-rest";
import {
  commitChunked,
  entityData,
  leaf,
  MAX_COMMIT_WRITES,
  naturalKey,
  remove,
  segment,
} from "./base.js";
import { issuePath, issuePointerPath } from "./issues.js";
import { PROJECT_HOURS_COLLECTION } from "./stats.js";

/** Project-scoped queries only: every one names a project parent or filters on `projectId`. */
const projectParent = (projectId: string) => `projects/${segment(projectId)}`;
const eqProject = (projectId: string) => ({
  field: "projectId",
  op: "EQUAL" as const,
  value: { stringValue: projectId },
});
const byName = [{ field: NAME_FIELD, direction: "ASC" as const }];
const ISSUE_SUBCOLLECTIONS = [
  "statsHours",
  "statsFacets",
  "statsFacetTotals",
] as const;

export function projectPurgeRepository(
  client: FirestoreClient,
): ProjectPurgeRepo {
  /** Delete every document the query matches (re-querying from the start: deleted rows vanish). */
  async function drain(
    query: Omit<Query, "limit" | "startAfter">,
    paths?: (doc: RawDocument) => string[],
  ): Promise<void> {
    for (;;) {
      const page = await client.runQuery({
        ...query,
        orderBy: byName,
        limit: MAX_COMMIT_WRITES,
      });
      if (page.length === 0) return;
      await commitChunked(
        client,
        page.flatMap((doc) => (paths ? paths(doc) : [doc.path])).map(remove),
      );
      if (page.length < MAX_COMMIT_WRITES) return;
    }
  }
  /**
   * Delete up to `limit` primary rows in pages of at most 100 (a page's rows and dependents go in
   * one commit batch), `purgePage` removing one page. `hasMore` is true when the budget was spent
   * on full pages; the next call returns { deleted: 0, hasMore: false } if nothing remains.
   */
  async function sweep(
    query: Omit<Query, "limit" | "startAfter">,
    limit: number,
    purgePage: (page: RawDocument[]) => Promise<void>,
  ): Promise<{ deleted: number; hasMore: boolean }> {
    let deleted = 0;
    while (deleted < limit) {
      const want = Math.min(limit - deleted, 100);
      const page = await client.runQuery({
        ...query,
        orderBy: byName,
        limit: want,
      });
      if (page.length === 0) return { deleted, hasMore: false };
      await purgePage(page);
      deleted += page.length;
      if (page.length < want) return { deleted, hasMore: false };
    }
    return { deleted, hasMore: true };
  }

  async function issues(projectId: string, limit: number) {
    const result = await sweep(
      { parent: projectParent(projectId), collection: "issues" },
      limit,
      async (page) => {
        for (const doc of page) {
          const issueId = leaf(doc.path);
          // Statistics first, then the pointer, then the issue row last (it indexes the rest).
          for (const collection of ISSUE_SUBCOLLECTIONS)
            await drain({ parent: issuePath(projectId, issueId), collection });
          await client.commit([
            remove(issuePointerPath(projectId, issueId)),
            remove(doc.path),
          ]);
        }
      },
    );
    // The project-wide counters go once no issue is left (not counted in `deleted`); a call
    // that finds no issues still removes them, so a crash here is repaired by the next call.
    if (!result.hasMore)
      await drain({
        parent: projectParent(projectId),
        collection: PROJECT_HOURS_COLLECTION,
      });
    return result;
  }
  async function bundles(projectId: string, limit: number) {
    return sweep(
      { parent: projectParent(projectId), collection: "bundles" },
      limit,
      async (page) => {
        for (const doc of page) {
          const bundle = entityData<ArtifactBundle>(doc);
          // Markers first: a crash leaves a bundle without markers, never markers without an index.
          await drain({
            parent: projectParent(projectId),
            collection: "debugIds",
            where: [
              {
                field: "bundleId",
                op: "EQUAL",
                value: { stringValue: bundle.id },
              },
            ],
          });
          await client.commit([remove(doc.path)]);
        }
      },
    );
  }
  async function releases(projectId: string, limit: number) {
    return sweep(
      { parent: projectParent(projectId), collection: "releases" },
      limit,
      async (page) => {
        const writes: Write[] = [];
        for (const doc of page) {
          const release = entityData<Release>(doc);
          writes.push(
            remove(doc.path),
            remove(
              `markers/release|${await naturalKey("release", projectId, release.version)}`,
            ),
          );
        }
        // At most 200 writes, one atomic commit: the row and its marker never part.
        await client.commit(writes);
      },
    );
  }
  async function keys(projectId: string, limit: number) {
    return sweep(
      { parent: "", collection: "keys", where: [eqProject(projectId)] },
      limit,
      async (page) => {
        const writes: Write[] = [];
        for (const doc of page) {
          const key = entityData<ProjectKey>(doc);
          writes.push(
            remove(doc.path),
            remove(`markers/key-id|${segment(key.id)}`),
          );
        }
        await client.commit(writes);
      },
    );
  }
  async function meta(projectId: string, limit: number) {
    let left = limit;
    let deleted = 0;
    // Erasure requests, then subject manifests, then the archive state (the lease) last.
    for (const collection of ["erasures", "subject-manifests"]) {
      const result = await sweep(
        { parent: "", collection, where: [eqProject(projectId)] },
        left,
        (page) =>
          commitChunked(
            client,
            page.map((d) => remove(d.path)),
          ),
      );
      deleted += result.deleted;
      left -= result.deleted;
      if (result.hasMore) return { deleted, hasMore: true };
    }
    const state = `meta/archive|${segment(projectId)}`;
    if (!(await client.get(state))) return { deleted, hasMore: false };
    if (left < 1) return { deleted, hasMore: true };
    await client.commit([remove(state)]);
    return { deleted: deleted + 1, hasMore: false };
  }

  return {
    deleteFamily: async (projectId, family, { limit }) => {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError("limit must be a positive integer");
      switch (family) {
        case "issues":
          return issues(projectId, limit);
        case "bundles":
          return bundles(projectId, limit);
        case "releases":
          return releases(projectId, limit);
        case "keys":
          return keys(projectId, limit);
        case "meta":
          return meta(projectId, limit);
      }
    },
  };
}
