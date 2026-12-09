import {
  assertStatsRange,
  type Clock,
  withIdentifierLimits,
  withProjectLifecycle,
} from "@moriyoshi/errtraq-core";
import { Kysely } from "kysely";
import type { SqlDatabase } from "../schema.js";
import { createSqlStore } from "../store.js";
import { bundleOperations } from "./bundles.js";
import { d1Kv } from "./kv.js";
import { type D1Binding, D1Dialect } from "./kysely.js";
import { d1StoreDialect, migrateD1 } from "./migrate.js";
import {
  activeKeyD1,
  casD1,
  casSubjectManifestD1,
  repairIssueD1,
  updateIssueD1,
} from "./operations.js";
import { recordD1 } from "./record.js";
import { migrateRecordSchema } from "./record-schema.js";

/** D1 store over a Workers binding. Migrations are explicit (`migrate()`), never run on construction. */
export function createD1Store(binding: D1Binding, clock?: Clock) {
  const db: SqlDatabase = new Kysely({ dialect: new D1Dialect(binding) });
  const shared = createSqlStore({ db, dialect: d1StoreDialect });
  const sharedStats = shared.stats;
  if (!sharedStats) throw new Error("SQL store statistics are unavailable");
  // `shared` already carries the lifecycle-aware projects and the purge stub (TODO(project-delete
  // slice 2): D1 overrides `purge` with batched statements); withProjectLifecycle keeps them as is.
  return withProjectLifecycle(
    withIdentifierLimits({
      ...shared,
      kv: d1Kv(binding, clock),
      async migrate() {
        await migrateD1(binding);
        await migrateRecordSchema(binding);
      },
      async recordEvent(occurrence, event) {
        const [result] = await recordD1(binding, [{ occurrence, event }]);
        if (!result) throw new Error("Missing D1 result");
        return result;
      },
      recordEvents: (group) => recordD1(binding, group),
      projects: {
        ...shared.projects,
        getOrCreateActiveKey: (key) => activeKeyD1(binding, key),
      },
      issues: {
        ...shared.issues,
        update: (projectId, issueId, patch) =>
          updateIssueD1(binding, projectId, issueId, patch),
        repairAfterErasure: (projectId, issueId) =>
          repairIssueD1(binding, projectId, issueId),
      },
      releases: { ...shared.releases, ...bundleOperations(binding) },
      meta: {
        ...shared.meta,
        compareAndSetArchiveState: (projectId, expected, next) =>
          casD1(
            binding,
            "archive_states",
            projectId,
            projectId,
            expected,
            next,
          ),
        compareAndSetErasureRequest: (projectId, id, expected, next) =>
          casD1(
            binding,
            "erasures",
            JSON.stringify([projectId, id]),
            projectId,
            expected,
            next,
          ),
        compareAndSetSubjectManifest: (projectId, day, expected, next, lease) =>
          casSubjectManifestD1(binding, projectId, day, expected, next, lease),
      },
      stats: {
        ...sharedStats,
        async series(projectId, issueIds, range) {
          assertStatsRange(issueIds, range);
          const ids = [...new Set(issueIds)];
          const output = [];
          for (let offset = 0; offset < ids.length; offset += 97)
            output.push(
              ...(await sharedStats.series(
                projectId,
                ids.slice(offset, offset + 97),
                range,
              )),
            );
          return output;
        },
      },
    }),
  );
}
