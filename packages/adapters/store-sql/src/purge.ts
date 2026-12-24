import type {
  ProjectId,
  ProjectPurgeRepo,
  PurgeFamily,
} from "@moriyoshi/errtraq-core";
import type { SqlStoreDialect } from "./dialect.js";
import { PROJECT_STATS_IDS } from "./project-stats.js";
import type { SqlDatabase } from "./schema.js";

export interface SqlPurgeOptions {
  db: SqlDatabase;
  dialect: SqlStoreDialect;
  /** Run one unit of statements; a real transaction, except on D1 (no interactive transactions). */
  atomic: <T>(operation: (conn: SqlDatabase) => Promise<T>) => Promise<T>;
}

/** Primary rows per transaction: bounded by the statement's bind parameters and by InnoDB/WAL lock volume. */
const CHUNK_CAP = 500;

/**
 * `ProjectPurgeRepo` over the SQL tables. Every statement is project-scoped and served by an
 * index (`issues_lookup`, `keys_project`, `release_list`, `bundle_list`, `bundle_debug_bundle`,
 * `erasures_project_only`, `subject_manifests_project`, the statistics primary keys, `archive_states`
 * by primary key). One primary-row chunk is one transaction: dependents first, the primary row
 * last, so an interrupted call leaves the primary rows as the index of what remains. D1 has no
 * interactive transaction; the same statements run in the same order without one, which is safe
 * because the call is idempotent and every step is ordered dependents-first.
 */
export function sqlPurge({
  db,
  dialect,
  atomic,
}: SqlPurgeOptions): ProjectPurgeRepo {
  const chunkSize = Math.min(dialect.maxParameters - 2, CHUNK_CAP);
  const chunks = <T>(items: readonly T[]): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize)
      out.push(items.slice(i, i + chunkSize));
    return out;
  };
  const count = (result: { numDeletedRows?: bigint }) =>
    Number(result.numDeletedRows ?? 0n);

  /** Primary keys of up to `n` rows of the project in a table (an index prefix scan). */
  async function select(
    table: string,
    projectId: ProjectId,
    n: number,
    order?: string,
  ): Promise<Array<Record<string, string | number | null>>> {
    let query = db
      .selectFrom(table)
      .select(order ? ["pk", order] : ["pk"])
      .where("project_id", "=", projectId);
    if (order) query = query.orderBy(order);
    return query.limit(n).execute();
  }
  async function exists(table: string, projectId: ProjectId) {
    return (
      (await db
        .selectFrom(table)
        .select("pk")
        .where("project_id", "=", projectId)
        .limit(1)
        .executeTakeFirst()) !== undefined
    );
  }

  /** Delete primary rows by pk, after `dependents` of the same chunk, in one unit per chunk. */
  async function deleteRows(
    table: string,
    projectId: ProjectId,
    rows: Array<Record<string, string | number | null>>,
    dependents: (
      conn: SqlDatabase,
      chunk: Array<Record<string, string | number | null>>,
    ) => Promise<void>,
  ): Promise<number> {
    let deleted = 0;
    for (const chunk of chunks(rows))
      deleted += await atomic(async (conn) => {
        await dependents(conn, chunk);
        return count(
          await conn
            .deleteFrom(table)
            .where("project_id", "=", projectId)
            .where(
              "pk",
              "in",
              chunk.map((row) => String(row.pk)),
            )
            .executeTakeFirst(),
        );
      });
    return deleted;
  }
  const none = async () => {};

  async function purgeIssues(projectId: ProjectId, limit: number) {
    const rows = await select("issues", projectId, limit, "issue_id");
    const deleted = await deleteRows(
      "issues",
      projectId,
      rows,
      async (conn, chunk) => {
        const ids = chunk.map((row) => String(row.issue_id));
        for (const table of [
          "issue_stats_hourly",
          "issue_tag_counts",
          "issue_tag_totals",
        ])
          await conn
            .deleteFrom(table)
            .where("project_id", "=", projectId)
            .where("issue_id", "in", ids)
            .execute();
      },
    );
    // The project-wide counter shards (reserved issue ids) are not issues and not counted.
    await db
      .deleteFrom("issue_stats_hourly")
      .where("project_id", "=", projectId)
      .where("issue_id", "in", [...PROJECT_STATS_IDS])
      .execute();
    return { deleted, more: () => exists("issues", projectId) };
  }
  async function purgeBundles(projectId: ProjectId, limit: number) {
    const rows = await select("bundles", projectId, limit);
    const deleted = await deleteRows(
      "bundles",
      projectId,
      rows,
      async (conn, chunk) => {
        await conn
          .deleteFrom("bundle_debug_ids")
          .where("project_id", "=", projectId)
          .where(
            "bundle_pk",
            "in",
            chunk.map((row) => String(row.pk)),
          )
          .execute();
      },
    );
    return { deleted, more: () => exists("bundles", projectId) };
  }
  async function purgeSimple(
    table: "releases" | "keys",
    projectId: ProjectId,
    limit: number,
  ) {
    // The version marker (releases.lookup) and the public-key lookup (keys.lookup) are columns of the row.
    const rows = await select(table, projectId, limit);
    const deleted = await deleteRows(table, projectId, rows, none);
    return { deleted, more: () => exists(table, projectId) };
  }
  async function purgeMeta(projectId: ProjectId, limit: number) {
    let remaining = limit;
    let deleted = 0;
    // Ledger requests, then manifest references, then the archive state (the lease) last. A later
    // stage runs only when the earlier one returned fewer rows than asked for, i.e. is exhausted.
    for (const table of ["erasures", "subject_manifests"] as const) {
      if (remaining === 0) break;
      const rows = await select(table, projectId, remaining);
      const n = await deleteRows(table, projectId, rows, none);
      deleted += n;
      remaining -= rows.length;
    }
    if (remaining > 0) {
      const result = await atomic((conn) =>
        conn
          .deleteFrom("archive_states")
          .where("pk", "=", projectId)
          .executeTakeFirst(),
      );
      deleted += count(result);
    }
    return {
      deleted,
      more: async () =>
        (await exists("erasures", projectId)) ||
        (await exists("subject_manifests", projectId)) ||
        (await db
          .selectFrom("archive_states")
          .select("pk")
          .where("pk", "=", projectId)
          .executeTakeFirst()) !== undefined,
    };
  }

  return {
    async deleteFamily(projectId, family: PurgeFamily, { limit }) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError("limit must be a positive integer");
      const run =
        family === "issues"
          ? purgeIssues
          : family === "bundles"
            ? purgeBundles
            : family === "meta"
              ? purgeMeta
              : (id: ProjectId, n: number) => purgeSimple(family, id, n);
      const { deleted, more } = await run(projectId, limit);
      return { deleted, hasMore: deleted > 0 && (await more()) };
    },
  };
}
