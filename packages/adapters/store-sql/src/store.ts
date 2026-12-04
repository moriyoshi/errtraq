import {
  type ActiveStore,
  type ArchiveState,
  type ArtifactBundle,
  assertFacetKey,
  assertFacetLimit,
  assertStatsRange,
  bundleDebugIdsDigest,
  type Clock,
  ConflictError,
  type Cursor,
  decodeCursor,
  type ErasureRequest,
  encodeCursor,
  eventCursorScope,
  FACET_KEYS,
  type FacetKey,
  firstEventFields,
  InvalidCursorError,
  type Issue,
  type IssueStatsRepo,
  issueSearchWords,
  NotFoundError,
  type Occurrence,
  type Page,
  type ProjectId,
  type ProjectKey,
  pageLimit,
  type RecordInput,
  type RecordResult,
  type StatsIncrements,
  type StoredEvent,
  SubjectLeaseLostError,
  type SubjectManifestRef,
  statsIncrements,
  UnsupportedQueryError,
  VersionConflictError,
  withIdentifierLimits,
} from "@moriyoshi/errtraq-core";
import { sql } from "kysely";
import type { SqlStoreDialect } from "./dialect.js";
import { sqlKv } from "./kv.js";
import { migrate, type SqlDatabase } from "./schema.js";

export interface SqlStoreOptions {
  db: SqlDatabase;
  dialect: SqlStoreDialect;
  /** Time source of the durable KV facet's expiry (default: the system clock). */
  clock?: Clock;
}
const pk = (...parts: string[]) => JSON.stringify(parts);
const SUBJECT_COLUMNS = {
  userId: "user_id",
  email: "user_email",
  username: "user_name",
  ipAddress: "user_ip",
} as const;
const decode = <T>(data: unknown): T => JSON.parse(String(data)) as T;
const limitOf = pageLimit;
const encoder = new TextEncoder();
function compareUtf8(left: string, right: string): number {
  const a = encoder.encode(left),
    b = encoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta;
  }
  return a.length - b.length;
}
function cursorKeys(
  cursor: Cursor | undefined,
  scope: string,
  length: number,
): (string | number)[] | undefined {
  const keys = decodeCursor(cursor, scope);
  if (keys && keys.length !== length)
    throw new InvalidCursorError("Invalid cursor shape");
  return keys;
}

export function createSqlStore({
  db,
  dialect,
  clock,
}: SqlStoreOptions): ActiveStore {
  async function byKey<T>(table: string, key: string): Promise<T | null> {
    const row = await db
      .selectFrom(table)
      .select("data")
      .where("pk", "=", key)
      .executeTakeFirst();
    return row ? decode<T>(row.data) : null;
  }
  async function put(
    table: string,
    values: Record<string, string | number | null>,
  ) {
    try {
      await retryBusy(() => dialect.upsert(db, table, values));
    } catch (error) {
      throw naturalKeyError(error);
    }
  }
  /** A unique-index violation is a natural-key ConflictError; anything else is passed on. */
  function naturalKeyError(error: unknown): unknown {
    const e = error as { errcode?: number; message?: string };
    if (
      e.errcode === 2067 ||
      (error as { code?: string }).code === "23505" ||
      (error as { code?: string }).code === "ER_DUP_ENTRY" ||
      /unique constraint failed/i.test(e.message ?? "")
    )
      return new ConflictError("Natural key already exists");
    return error;
  }
  /**
   * Replace one project row only if its stored version is `expected` (a NULL column, from rows
   * written before it was kept, reads as 0): a single conditional UPDATE, whose matched-row
   * count tells a lost race apart from a win. A missing row matches nothing.
   */
  async function putProjectIf(
    values: Record<string, string | number | null>,
    expected: number,
  ) {
    const { pk, ...rest } = values;
    let result: { numUpdatedRows: bigint };
    try {
      result = await retryBusy(() =>
        db
          .updateTable("projects")
          .set(rest)
          .where("pk", "=", pk as string)
          .where(sql`coalesce(version, 0)`, "=", expected)
          .executeTakeFirst(),
      );
    } catch (error) {
      throw naturalKeyError(error);
    }
    if (!dialect.didUpdate(result.numUpdatedRows))
      throw new VersionConflictError("Project changed concurrently");
  }
  async function list<T>(
    table: string,
    query: {
      projectId?: string;
      scope?: string;
      state?: string;
      cursor?: Cursor;
      limit?: number;
    },
  ): Promise<Page<T>> {
    const scope = JSON.stringify([
      table,
      query.projectId ?? null,
      query.scope ?? null,
      query.state ?? null,
    ]);
    const after = cursorKeys(query.cursor, scope, 1);
    if (after && typeof after[0] !== "string")
      throw new InvalidCursorError("Invalid cursor key");
    let q = db.selectFrom(table).select(["pk", "data"]);
    if (query.projectId) q = q.where("project_id", "=", query.projectId);
    if (query.scope) q = q.where("scope", "=", query.scope);
    if (query.state) q = q.where("state", "=", query.state);
    if (after) q = q.where("pk", ">", after[0] as string);
    const size = limitOf(query.limit);
    const rows = await q
      .orderBy("pk")
      .limit(size + 1)
      .execute();
    const selected = rows.slice(0, size);
    const last = selected.at(-1);
    return {
      items: selected.map((r) => decode<T>(r.data)),
      nextCursor:
        rows.length > size && last
          ? encodeCursor(scope, [String(last.pk)])
          : null,
    };
  }
  async function retryBusy<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        const e = error as {
          code?: string;
          errcode?: number;
          message?: string;
        };
        const busy =
          (typeof e.errcode === "number" && (e.errcode & 255) === 5) ||
          e.code === "SQLITE_BUSY" ||
          e.code === "40001" ||
          e.code === "40P01" ||
          // MySQL: deadlock victim (rolled back, safe to rerun the unit).
          e.code === "ER_LOCK_DEADLOCK" ||
          /database is (?:locked|busy)/i.test(e.message ?? "");
        if (!busy || attempt >= 7) throw error;
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(50, 2 ** attempt * 2)),
        );
      }
    }
  }
  const transaction = <T>(operation: (trx: SqlDatabase) => Promise<T>) =>
    retryBusy(() => db.transaction().execute(operation));
  async function recordOne(
    trx: SqlDatabase,
    occurrence: Occurrence,
    event: StoredEvent,
    /** A group collects its inserted events and writes the aggregated counters once. */
    inserted?: StoredEvent[],
  ): Promise<RecordResult> {
    const wasInserted = await dialect.insertIfAbsent(trx, "events", {
      pk: pk(event.projectId, event.eventId),
      project_id: event.projectId,
      event_id: event.eventId,
      issue_id: event.issueId,
      received_at: event.receivedAt,
      user_id: event.user?.id ?? null,
      user_email: event.user?.email ?? null,
      user_name: event.user?.username ?? null,
      user_ip: event.user?.ipAddress ?? null,
      level: event.level,
      release: event.release ?? null,
      environment: event.environment ?? null,
      tags: JSON.stringify(event.tags),
      data: JSON.stringify(event),
    });
    if (!wasInserted) {
      const old = await trx
        .selectFrom("events")
        .select("data")
        .where("pk", "=", pk(event.projectId, event.eventId))
        .executeTakeFirstOrThrow();
      const saved = decode<StoredEvent>(old.data);
      const issue = await trx
        .selectFrom("issues")
        .select("data")
        .where("pk", "=", pk(saved.projectId, saved.issueId))
        .executeTakeFirstOrThrow();
      return {
        inserted: false,
        issue: decode<Issue>(issue.data),
        isNew: false,
        isRegression: false,
      };
    }
    const key = pk(occurrence.projectId, occurrence.issueId);
    const row = await trx
      .selectFrom("issues")
      .select("data")
      .where("pk", "=", key)
      .executeTakeFirst();
    const isNew = !row;
    const issue: Issue = row
      ? decode<Issue>(row.data)
      : {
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
          count: 0,
          lastEventId: occurrence.eventId,
          lastEventReceivedAt: occurrence.receivedAt,
        };
    if (issue.fingerprint !== occurrence.fingerprint)
      throw new Error("Issue fingerprint mismatch");
    const isRegression =
      issue.status === "resolved" &&
      (!issue.resolvedAt || occurrence.receivedAt > issue.resolvedAt);
    issue.count++;
    if (occurrence.receivedAt < issue.firstSeen)
      issue.firstSeen = occurrence.receivedAt;
    if (
      occurrence.receivedAt > issue.lastSeen ||
      (occurrence.receivedAt === issue.lastSeen &&
        compareUtf8(occurrence.eventId, issue.lastEventId) > 0)
    ) {
      issue.lastSeen = occurrence.receivedAt;
      issue.lastEventReceivedAt = occurrence.receivedAt;
      issue.lastEventId = occurrence.eventId;
    }
    if (isRegression) {
      issue.status = "unresolved";
      delete issue.resolvedAt;
    }
    const values = {
      pk: key,
      project_id: issue.projectId,
      issue_id: issue.id,
      fingerprint: issue.fingerprint,
      status: issue.status,
      first_seen: issue.firstSeen,
      last_seen: issue.lastSeen,
      count: issue.count,
      data: JSON.stringify(issue),
    };
    await dialect.upsert(trx, "issues", values);
    if (inserted) inserted.push(event);
    else await writeStats(trx, event, statsIncrements([event]));
    return { inserted: true, issue, isNew, isRegression };
  }
  /** Insert counter rows, or add them to the existing rows on the conflict columns. */
  async function addCounters(
    trx: SqlDatabase,
    table: string,
    conflict: string[],
    counters: string[],
    rows: Array<Record<string, string | number>>,
  ): Promise<void> {
    if (dialect.incrementCounters)
      return dialect.incrementCounters(trx, table, rows, counters);
    await trx
      .insertInto(table)
      .values(rows)
      .onConflict((oc) =>
        oc
          .columns(conflict)
          .doUpdateSet(
            Object.fromEntries(
              counters.map((column) => [
                column,
                sql`${sql.ref(`${table}.${column}`)} + excluded.${sql.ref(column)}`,
              ]),
            ),
          ),
      )
      .execute();
  }
  /** Add this event's counters inside the record transaction (the issue lock is held). */
  async function writeStats(
    trx: SqlDatabase,
    event: StoredEvent,
    increments: StatsIncrements,
  ): Promise<void> {
    const where = { project_id: event.projectId, issue_id: event.issueId };
    if (increments.hours.length)
      await addCounters(
        trx,
        "issue_stats_hourly",
        ["project_id", "issue_id", "hour"],
        ["count"],
        increments.hours.map(({ hour, count }) => ({
          ...where,
          hour,
          count,
        })),
      );
    if (!increments.facets.length) return;
    const existing = await trx
      .selectFrom("issue_tag_counts")
      .select(["tag_key", "tag_value"])
      .where("project_id", "=", event.projectId)
      .where("issue_id", "=", event.issueId)
      .where("tag_key", "in", [...new Set(increments.facets.map((f) => f.key))])
      .where("tag_value", "in", [
        ...new Set(increments.facets.map((f) => f.value)),
      ])
      .execute();
    const known = new Set(
      existing.map((row) => JSON.stringify([row.tag_key, row.tag_value])),
    );
    await addCounters(
      trx,
      "issue_tag_counts",
      ["project_id", "issue_id", "tag_key", "tag_value"],
      ["count"],
      increments.facets.map(({ key, value, count }) => ({
        ...where,
        tag_key: key,
        tag_value: value,
        count,
      })),
    );
    const totals = new Map<string, { values: number; count: number }>();
    for (const { key, value, count } of increments.facets) {
      const total = totals.get(key) ?? { values: 0, count: 0 };
      total.count += count;
      if (!known.has(JSON.stringify([key, value]))) total.values++;
      totals.set(key, total);
    }
    await addCounters(
      trx,
      "issue_tag_totals",
      ["project_id", "issue_id", "tag_key"],
      ["total_values", "total_count"],
      [...totals].map(([key, total]) => ({
        ...where,
        tag_key: key,
        total_values: total.values,
        total_count: total.count,
      })),
    );
  }
  const stats: IssueStatsRepo = {
    expiry: "explicit",
    series: async (projectId, issueIds, range) => {
      assertStatsRange(issueIds, range);
      const ids = [...new Set(issueIds)];
      const rows = ids.length
        ? await db
            .selectFrom("issue_stats_hourly")
            .select(["issue_id", "hour", "count"])
            .where("project_id", "=", projectId)
            .where("issue_id", "in", ids)
            .where("hour", ">=", range.from)
            .where("hour", "<", range.to)
            .orderBy("issue_id")
            .orderBy("hour")
            .execute()
        : [];
      const byIssue = new Map<string, Array<{ hour: string; count: number }>>();
      for (const row of rows) {
        const list = byIssue.get(String(row.issue_id)) ?? [];
        list.push({ hour: String(row.hour), count: Number(row.count) });
        byIssue.set(String(row.issue_id), list);
      }
      return ids.map((id) => ({
        issueId: id,
        buckets: (byIssue.get(id) ?? []) as never,
      }));
    },
    tagFacets: async (projectId, issueId, options) => {
      assertFacetLimit(options.limit);
      const totals = await db
        .selectFrom("issue_tag_totals")
        .select(["tag_key", "total_values", "total_count"])
        .where("project_id", "=", projectId)
        .where("issue_id", "=", issueId)
        .execute();
      const byKey = new Map(totals.map((row) => [String(row.tag_key), row]));
      const present = FACET_KEYS.filter((key) => byKey.has(key));
      return Promise.all(
        present.map(async (key) => {
          const total = byKey.get(key);
          const top = await db
            .selectFrom("issue_tag_counts")
            .select(["tag_value", "count"])
            .where("project_id", "=", projectId)
            .where("issue_id", "=", issueId)
            .where("tag_key", "=", key)
            .orderBy("count", "desc")
            .orderBy("tag_value", "asc")
            .limit(options.limit)
            .execute();
          return {
            key,
            totalValues: Number(total?.total_values ?? 0),
            totalCount: Number(total?.total_count ?? 0),
            topValues: top.map((row) => ({
              value: String(row.tag_value),
              count: Number(row.count),
            })),
          };
        }),
      );
    },
    tagValues: async (projectId, issueId, key: FacetKey, options) => {
      assertFacetKey(key);
      const scope = JSON.stringify(["tag-values", projectId, issueId, key]);
      const after = cursorKeys(options?.cursor, scope, 2);
      let query = db
        .selectFrom("issue_tag_counts")
        .select(["tag_value", "count"])
        .where("project_id", "=", projectId)
        .where("issue_id", "=", issueId)
        .where("tag_key", "=", key);
      if (after) {
        const [count, value] = after;
        if (typeof count !== "number" || typeof value !== "string")
          throw new InvalidCursorError("Invalid tag value cursor");
        query = query.where((eb) =>
          eb.or([
            eb("count", "<", count),
            eb.and([eb("count", "=", count), eb("tag_value", ">", value)]),
          ]),
        );
      }
      const size = limitOf(options?.limit);
      const rows = await query
        .orderBy("count", "desc")
        .orderBy("tag_value", "asc")
        .limit(size + 1)
        .execute();
      const selected = rows.slice(0, size).map((row) => ({
        value: String(row.tag_value),
        count: Number(row.count),
      }));
      const last = selected.at(-1);
      return {
        items: selected,
        nextCursor:
          rows.length > size && last
            ? encodeCursor(scope, [last.count, last.value])
            : null,
      };
    },
    deleteBefore: async (projectId, cutoff, options) => {
      const limit = limitOf(options?.limit ?? 500);
      // MySQL cannot select from the table it deletes from nor use LIMIT in an IN subquery, but it
      // accepts a bounded single-table DELETE directly.
      const result =
        dialect.kind === "mysql"
          ? await sql`delete from issue_stats_hourly where project_id = ${projectId} and hour < ${cutoff} order by hour, issue_id limit ${limit}`.execute(
              db,
            )
          : await sql`delete from issue_stats_hourly where project_id = ${projectId} and (issue_id, hour) in (select issue_id, hour from issue_stats_hourly where project_id = ${projectId} and hour < ${cutoff} limit ${limit})`.execute(
              db,
            );
      const deleted = Number(result.numAffectedRows ?? 0n);
      return { deleted, hasMore: deleted >= limit };
    },
  };
  function validateGroup(group: readonly RecordInput[]): void {
    if (!Array.isArray(group) || group.length < 1 || group.length > 10)
      throw new RangeError("Record group must contain 1 to 10 events");
    const first = group[0]?.occurrence;
    if (!first) throw new TypeError("Missing record group");
    for (const { occurrence, event } of group) {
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
      JSON.stringify(occurrence);
      JSON.stringify(event);
    }
  }
  const store: ActiveStore = {
    capabilities: {
      textSearch: dialect.textSearch !== undefined,
      lastSeenRangeOnOtherSort: false,
      recordEvents: true,
      issueStats: true,
      tagFacets: true,
    },
    stats,
    kv: sqlKv({
      db,
      dialect,
      ...(clock ? { clock } : {}),
      retry: retryBusy,
      transaction,
    }),
    migrate: async () => retryBusy(() => migrate(db, dialect)),
    recordEvent: async (occurrence, event) => {
      validateGroup([{ occurrence, event }]);
      return transaction(async (trx) => {
        await dialect.lock(
          trx,
          `issue:${pk(occurrence.projectId, occurrence.issueId)}`,
        );
        return recordOne(trx, occurrence, event);
      });
    },
    recordEvents: async (group) => {
      validateGroup(group);
      const first = group[0];
      if (!first) throw new TypeError("Missing record group");
      return transaction(async (trx) => {
        await dialect.lock(
          trx,
          `issue:${pk(first.occurrence.projectId, first.occurrence.issueId)}`,
        );
        const results: RecordResult[] = [];
        const inserted: StoredEvent[] = [];
        for (const { occurrence, event } of group)
          results.push(await recordOne(trx, occurrence, event, inserted));
        // One update per distinct hour bucket and per distinct tag value, not per record.
        if (inserted[0])
          await writeStats(trx, inserted[0], statsIncrements(inserted));
        const row = await trx
          .selectFrom("issues")
          .select("data")
          .where(
            "pk",
            "=",
            pk(first.occurrence.projectId, first.occurrence.issueId),
          )
          .executeTakeFirst();
        const final = row ? decode<Issue>(row.data) : undefined;
        return results.map((result) =>
          final &&
          result.issue.projectId === final.projectId &&
          result.issue.id === final.id
            ? { ...result, issue: final }
            : result,
        );
      });
    },
    projects: {
      getOrg: (id) => byKey("orgs", id),
      getOrgBySlug: async (slug) => {
        const r = await db
          .selectFrom("orgs")
          .select("data")
          .where("lookup", "=", slug)
          .executeTakeFirst();
        return r ? decode(r.data) : null;
      },
      putOrg: async (org) =>
        put("orgs", {
          pk: org.id,
          lookup: org.slug,
          data: JSON.stringify(org),
        }),
      get: (id) => byKey("projects", id),
      getProjectBySlug: async (orgId, slug) => {
        const r = await db
          .selectFrom("projects")
          .select("data")
          .where("scope", "=", orgId)
          .where("lookup", "=", slug)
          .executeTakeFirst();
        return r ? decode(r.data) : null;
      },
      put: async (p, options) => {
        // The column mirrors `alertRulesVersion` so the conditional put can compare it in SQL.
        const values = {
          pk: p.id,
          scope: p.orgId,
          lookup: p.slug,
          version: p.alertRulesVersion ?? 0,
          data: JSON.stringify(p),
        };
        if (options?.expectedVersion === undefined)
          return put("projects", values);
        return putProjectIf(values, options.expectedVersion);
      },
      list: (cursor, limit) => list("projects", { cursor, limit }),
      listByOrg: (orgId, cursor, limit) =>
        list("projects", { scope: orgId, cursor, limit }),
      getKey: async (key) => {
        const r = await db
          .selectFrom("keys")
          .select("data")
          .where("lookup", "=", key)
          .executeTakeFirst();
        return r ? decode(r.data) : null;
      },
      putKey: async (key) =>
        put("keys", {
          pk: key.id,
          project_id: key.projectId,
          lookup: key.publicKey,
          data: JSON.stringify(key),
        }),
      getOrCreateActiveKey: async (key) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `keys:${key.projectId}`);
          const rows = await trx
            .selectFrom("keys")
            .select("data")
            .where("project_id", "=", key.projectId)
            .execute();
          const existing = rows
            .map((row) => decode<ProjectKey>(row.data))
            .find((row) => !row.revokedAt);
          if (existing) return existing;
          await trx
            .insertInto("keys")
            .values({
              pk: key.id,
              project_id: key.projectId,
              lookup: key.publicKey,
              data: JSON.stringify(key),
            })
            .execute();
          return key;
        }),
      listKeys: async (projectId) => {
        const rows = await db
          .selectFrom("keys")
          .select("data")
          .where("project_id", "=", projectId)
          .execute();
        return rows.map((r) => decode(r.data));
      },
    },
    issues: {
      getById: async (id) => {
        const row = await db
          .selectFrom("issues")
          .select("data")
          .where("issue_id", "=", id)
          .execute();
        return row.map((item) => decode<Issue>(item.data));
      },
      get: (projectId, id) => byKey("issues", pk(projectId, id)),
      list: async (q) => {
        if ((q.from || q.to) && q.sort !== "lastSeen")
          throw new UnsupportedQueryError("Unsupported issue filter");
        if (q.text && !dialect.textSearch)
          throw new UnsupportedQueryError("Unsupported issue filter");
        // Validated before anything is read; the words (not the raw text) scope the cursor.
        const words = q.text ? issueSearchWords(q.text) : [];
        const column = {
          firstSeen: "first_seen",
          lastSeen: "last_seen",
          count: "count",
        }[q.sort] as string;
        let query = db
          .selectFrom("issues")
          .select("data")
          .where("project_id", "=", q.projectId);
        if (q.status) query = query.where("status", "=", q.status);
        if (q.from) query = query.where("last_seen", ">=", q.from);
        if (q.to) query = query.where("last_seen", "<", q.to);
        if (words.length && dialect.textSearch)
          query = query.where(dialect.textSearch.predicate(words));
        const scope = JSON.stringify([
          "issues",
          q.projectId,
          q.sort,
          q.status ?? null,
          q.from ?? null,
          q.to ?? null,
          // Appended only for a search, so a cursor of a search-free listing keeps its scope.
          ...(words.length ? [words] : []),
        ]);
        const after = cursorKeys(q.cursor, scope, 2);
        if (after) {
          const [sortKey, id] = after;
          if (
            (q.sort === "count"
              ? typeof sortKey !== "number"
              : typeof sortKey !== "string") ||
            typeof id !== "string"
          )
            throw new InvalidCursorError("Invalid issue cursor");
          query = query.where((eb) =>
            eb.or([
              eb(column, "<", sortKey ?? ""),
              eb.and([eb(column, "=", sortKey ?? ""), eb("issue_id", ">", id)]),
            ]),
          );
        }
        const size = limitOf(q.limit);
        const rows = await query
          .select([column, "issue_id"])
          .orderBy(column, "desc")
          .orderBy("issue_id", "asc")
          .limit(size + 1)
          .execute();
        const selected = rows.slice(0, size);
        const last = selected.at(-1);
        return {
          items: selected.map((r) => decode<Issue>(r.data)),
          nextCursor:
            rows.length > size && last
              ? encodeCursor(scope, [
                  last[column] as string | number,
                  String(last.issue_id),
                ])
              : null,
        };
      },
      update: async (projectId, id, patch) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `issue:${pk(projectId, id)}`);
          const row = await trx
            .selectFrom("issues")
            .select("data")
            .where("pk", "=", pk(projectId, id))
            .executeTakeFirst();
          if (!row) throw new NotFoundError("Issue not found");
          const issue = decode<Issue>(row.data);
          Object.assign(issue, patch);
          const updated = await trx
            .updateTable("issues")
            .set({ status: issue.status, data: JSON.stringify(issue) })
            .where("pk", "=", pk(projectId, id))
            .where("data", "=", String(row.data))
            .executeTakeFirst();
          if (!dialect.didUpdate(updated.numUpdatedRows))
            throw new VersionConflictError("Issue changed concurrently");
          return issue;
        }),
      repairAfterErasure: (projectId, id) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `issue:${pk(projectId, id)}`);
          const row = await trx
            .selectFrom("issues")
            .select("data")
            .where("pk", "=", pk(projectId, id))
            .executeTakeFirst();
          if (!row) throw new NotFoundError("Issue not found");
          const issue = decode<Issue>(row.data);
          const pointer = await trx
            .selectFrom("events")
            .select("event_id")
            .where("project_id", "=", projectId)
            .where("event_id", "=", issue.lastEventId)
            .executeTakeFirst();
          if (pointer) return issue;
          const newest = await trx
            .selectFrom("events")
            .select(["event_id", "received_at"])
            .where("project_id", "=", projectId)
            .where("issue_id", "=", id)
            .orderBy("received_at", "desc")
            .orderBy("event_id", "desc")
            .limit(1)
            .executeTakeFirst();
          if (!newest) return issue;
          issue.lastEventId = String(newest.event_id) as Issue["lastEventId"];
          issue.lastEventReceivedAt = String(
            newest.received_at,
          ) as Issue["lastEventReceivedAt"];
          await trx
            .updateTable("issues")
            .set({ data: JSON.stringify(issue) })
            .where("pk", "=", pk(projectId, id))
            .execute();
          return issue;
        }),
    },
    events: {
      capabilities: { deleteStrategy: "explicit", deleteBySubject: true },
      get: (projectId, id) => byKey("events", pk(projectId, id)),
      listByIssue: async (q) => {
        let query = db
          .selectFrom("events")
          .select("data")
          .where("project_id", "=", q.projectId);
        if (q.issueId) query = query.where("issue_id", "=", q.issueId);
        if (q.from) query = query.where("received_at", ">=", q.from);
        if (q.to) query = query.where("received_at", "<", q.to);
        const order = q.order ?? "desc";
        const scope = eventCursorScope(q);
        const keys = cursorKeys(q.cursor, scope, 2);
        if (
          keys &&
          (typeof keys[0] !== "string" || typeof keys[1] !== "string")
        )
          throw new InvalidCursorError("Invalid event cursor");
        const position = keys
          ? { receivedAt: String(keys[0]), eventId: String(keys[1]) }
          : q.after;
        if (position) {
          const after = position;
          query = query.where((eb) =>
            eb.or([
              eb("received_at", order === "asc" ? ">" : "<", after.receivedAt),
              eb.and([
                eb("received_at", "=", after.receivedAt),
                eb("event_id", order === "asc" ? ">" : "<", after.eventId),
              ]),
            ]),
          );
        }
        const rows = await query
          .orderBy("received_at", order)
          .orderBy("event_id", order)
          .limit(limitOf(q.limit) + 1)
          .execute();
        const items = rows
          .slice(0, limitOf(q.limit))
          .map((r) => decode<StoredEvent>(r.data));
        const last = items.at(-1);
        const nextCursor =
          rows.length > limitOf(q.limit) && last
            ? encodeCursor(scope, [last.receivedAt, last.eventId])
            : null;
        return { items, hasMore: nextCursor !== null, nextCursor };
      },
      scanOlderThan: async (projectId, cutoff, options) => {
        const scope = JSON.stringify(["scan", projectId, cutoff]);
        const after = cursorKeys(options?.cursor, scope, 2);
        let q = db
          .selectFrom("events")
          .select(["data", "received_at", "event_id"])
          .where("project_id", "=", projectId)
          .where("received_at", "<", cutoff);
        if (after) {
          const [time, id] = after;
          if (typeof time !== "string" || typeof id !== "string")
            throw new InvalidCursorError("Invalid scan cursor");
          q = q.where((eb) =>
            eb.or([
              eb("received_at", ">", time),
              eb.and([eb("received_at", "=", time), eb("event_id", ">", id)]),
            ]),
          );
        }
        const size = limitOf(options?.limit);
        const rows = await q
          .orderBy("received_at")
          .orderBy("event_id")
          .limit(size + 1)
          .execute();
        const selected = rows.slice(0, size);
        const last = selected.at(-1);
        return {
          items: selected.map((r) => decode<StoredEvent>(r.data)),
          nextCursor:
            rows.length > size && last
              ? encodeCursor(scope, [
                  String(last.received_at),
                  String(last.event_id),
                ])
              : null,
        };
      },
      deleteBatch: async (projectId, ids) => {
        for (let i = 0; i < ids.length; i += dialect.maxParameters - 1)
          await retryBusy(() =>
            db
              .deleteFrom("events")
              .where("project_id", "=", projectId)
              .where(
                "event_id",
                "in",
                ids.slice(i, i + dialect.maxParameters - 1),
              )
              .execute(),
          );
      },
      deleteBySubject: async (projectId, selector, before, limit) => {
        const size = limitOf(limit);
        // Events are immutable once written, so selecting and then deleting by id needs no
        // transaction (D1 has none); a concurrent delete only makes the second step a no-op.
        let rows: StoredEvent[];
        if (selector.kind === "eventIds") {
          const ids = [...new Set(selector.eventIds)];
          rows = [];
          for (let i = 0; i < ids.length; i += dialect.maxParameters - 1)
            rows.push(
              ...(
                await db
                  .selectFrom("events")
                  .select("data")
                  .where("project_id", "=", projectId)
                  .where(
                    "event_id",
                    "in",
                    ids.slice(i, i + dialect.maxParameters - 1),
                  )
                  .execute()
              ).map((r) => decode<StoredEvent>(r.data)),
            );
          rows.sort(
            (a, b) =>
              compareUtf8(a.receivedAt, b.receivedAt) ||
              compareUtf8(a.eventId, b.eventId),
          );
        } else {
          rows = (
            await db
              .selectFrom("events")
              .select("data")
              .where("project_id", "=", projectId)
              .where(SUBJECT_COLUMNS[selector.kind], "=", selector.value)
              .where("received_at", "<=", before)
              .orderBy("received_at")
              .orderBy("event_id")
              .limit(size + 1)
              .execute()
          ).map((r) => decode<StoredEvent>(r.data));
        }
        const removed = rows.slice(0, size);
        const issueCounts = new Map<string, number>();
        for (const event of removed)
          issueCounts.set(
            event.issueId,
            (issueCounts.get(event.issueId) ?? 0) + 1,
          );
        await store.events.deleteBatch(
          projectId,
          removed.map((event) => event.eventId),
        );
        return {
          deleted: removed.length,
          hasMore: rows.length > removed.length,
          issueCounts: [...issueCounts].map(([issueId, count]) => ({
            issueId: issueId as Issue["id"],
            count,
          })),
          payloadBlobKeys: removed.flatMap((event) =>
            event.payloadBlobKey ? [event.payloadBlobKey] : [],
          ),
        };
      },
    },
    releases: {
      get: (projectId, id) => byKey("releases", pk(projectId, id)),
      put: async (release) =>
        put("releases", {
          pk: pk(release.projectId, release.id),
          project_id: release.projectId,
          lookup: release.version,
          data: JSON.stringify(release),
        }),
      getReleaseByVersion: async (projectId, version) => {
        const r = await db
          .selectFrom("releases")
          .select("data")
          .where("project_id", "=", projectId)
          .where("lookup", "=", version)
          .executeTakeFirst();
        return r ? decode(r.data) : null;
      },
      list: (projectId, cursor, limit) =>
        list("releases", { projectId, cursor, limit }),
      getBundle: async (projectId, bundleId) => {
        const r = await db
          .selectFrom("bundles")
          .select("data")
          .where("pk", "=", pk(projectId, bundleId))
          .executeTakeFirst();
        return r ? decode<ArtifactBundle>(r.data) : null;
      },
      beginBundle: async (bundle, manifest) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${bundle.projectId}`);
          if (
            bundle.state !== "pending" ||
            !bundle.pendingExpiresAt ||
            JSON.stringify(bundle.manifest) !== JSON.stringify(manifest)
          )
            throw new ConflictError("Invalid pending bundle");
          const key = pk(bundle.projectId, bundle.id);
          const existing = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          if (existing) {
            if (
              JSON.stringify(decode<ArtifactBundle>(existing.data)) !==
              JSON.stringify(bundle)
            )
              throw new ConflictError("Bundle already exists");
            return;
          }
          await trx
            .insertInto("bundles")
            .values({
              pk: key,
              project_id: bundle.projectId,
              scope: bundle.releaseId,
              state: "pending",
              data: JSON.stringify(bundle),
            })
            .execute();
        }),
      putBundleDebugIds: async (projectId, bundleId, ids, manifestIds) => {
        const digest = await bundleDebugIdsDigest(manifestIds);
        await transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${projectId}`);
          const key = pk(projectId, bundleId);
          const row = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          const bundle = row ? decode<ArtifactBundle>(row.data) : null;
          if (bundle?.state !== "pending" || bundle.cleanupStarted)
            throw new ConflictError("Bundle is not pending");
          const expected = new Set(manifestIds);
          if (
            ids.length > 100 ||
            expected.size !== manifestIds.length ||
            manifestIds.length !== bundle.manifest.debugIdCount ||
            digest !== bundle.manifest.digest ||
            ids.some((id) => !expected.has(id))
          )
            throw new ConflictError("Chunk does not match bundle manifest");
          const chunk = [...new Set(ids)];
          if (chunk.length) {
            const owners = await trx
              .selectFrom("bundle_debug_ids")
              .select(["debug_id", "bundle_pk"])
              .where("project_id", "=", projectId)
              .where("debug_id", "in", chunk)
              .execute();
            if (owners.some((owner) => owner.bundle_pk !== key))
              throw new ConflictError("Debug ID already owned");
            const existing = new Set(
              owners.map((owner) => String(owner.debug_id)),
            );
            const missing = chunk.filter((id) => !existing.has(id));
            if (missing.length)
              await trx
                .insertInto("bundle_debug_ids")
                .values(
                  missing.map((id) => ({
                    project_id: projectId,
                    debug_id: id,
                    bundle_pk: key,
                  })),
                )
                .execute();
          }
        });
      },
      verifyAndActivateBundle: async (projectId, bundleId, ids) => {
        const digest = await bundleDebugIdsDigest(ids);
        await transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${projectId}`);
          const key = pk(projectId, bundleId);
          const row = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          if (!row) throw new ConflictError("Bundle not found");
          const bundle = decode<ArtifactBundle>(row.data);
          if (bundle.cleanupStarted)
            throw new ConflictError("Bundle is being cleaned");
          const markers = await trx
            .selectFrom("bundle_debug_ids")
            .select("debug_id")
            .where("bundle_pk", "=", key)
            .execute();
          const actual = new Set(markers.map((x) => String(x.debug_id)));
          if (
            new Set(ids).size !== ids.length ||
            ids.length !== bundle.manifest.debugIdCount ||
            digest !== bundle.manifest.digest ||
            actual.size !== ids.length ||
            ids.some((id) => !actual.has(id))
          )
            throw new ConflictError("Bundle manifest does not match markers");
          bundle.state = "active";
          delete bundle.pendingExpiresAt;
          await trx
            .updateTable("bundles")
            .set({ state: "active", data: JSON.stringify(bundle) })
            .where("pk", "=", key)
            .execute();
        });
      },
      listPendingBundles: async (projectId, before, cursor, limit) => {
        const scope = JSON.stringify(["pending-bundles", projectId, before]);
        const keys = cursorKeys(cursor, scope, 1);
        if (keys && typeof keys[0] !== "string")
          throw new InvalidCursorError("Invalid pending bundle cursor");
        let q = db
          .selectFrom("bundles")
          .select(["pk", "data"])
          .where("project_id", "=", projectId)
          .where("state", "=", "pending");
        if (keys) q = q.where("pk", ">", String(keys[0]));
        // Existing generic schema does not index expiry; examine keys until a full page or exhaustion.
        const size = limitOf(limit),
          found: ArtifactBundle[] = [];
        let last: string | undefined;
        for (;;) {
          const rows = await q.orderBy("pk").limit(100).execute();
          if (!rows.length) return { items: found, nextCursor: null };
          for (const row of rows) {
            last = String(row.pk);
            const bundle = decode<ArtifactBundle>(row.data);
            if (bundle.pendingExpiresAt && bundle.pendingExpiresAt <= before)
              found.push(bundle);
            if (found.length === size)
              return { items: found, nextCursor: encodeCursor(scope, [last]) };
          }
          if (rows.length < 100) return { items: found, nextCursor: null };
          q = q.where("pk", ">", last as string);
        }
      },
      claimPendingBundleCleanup: async (projectId, bundleId, before) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${projectId}`);
          const key = pk(projectId, bundleId);
          const row = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          const bundle = row ? decode<ArtifactBundle>(row.data) : null;
          if (
            bundle?.state !== "pending" ||
            !bundle.pendingExpiresAt ||
            bundle.pendingExpiresAt > before
          )
            return null;
          bundle.cleanupStarted = true;
          bundle.cleanupId ??= crypto.randomUUID();
          await trx
            .updateTable("bundles")
            .set({ data: JSON.stringify(bundle) })
            .where("pk", "=", key)
            .execute();
          return bundle;
        }),
      clearPendingBundleDebugIds: async (
        projectId,
        bundleId,
        ids,
        cleanupId,
      ) => {
        const digest = await bundleDebugIdsDigest(ids);
        await transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${projectId}`);
          const key = pk(projectId, bundleId);
          const row = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          const bundle = row ? decode<ArtifactBundle>(row.data) : null;
          if (
            bundle?.state !== "pending" ||
            !bundle.cleanupStarted ||
            bundle.cleanupId !== cleanupId
          )
            throw new ConflictError("Bundle cleanup not claimed");
          if (bundle.cleanupMarkersCleared) return;
          if (
            ids.length !== bundle.manifest.debugIdCount ||
            new Set(ids).size !== ids.length ||
            digest !== bundle.manifest.digest
          )
            throw new ConflictError("Invalid bundle manifest");
          const markers = await trx
            .selectFrom("bundle_debug_ids")
            .select("debug_id")
            .where("bundle_pk", "=", key)
            .execute();
          const expected = new Set(ids);
          if (markers.some((marker) => !expected.has(String(marker.debug_id))))
            throw new ConflictError("Unexpected bundle marker");
          await trx
            .deleteFrom("bundle_debug_ids")
            .where("bundle_pk", "=", key)
            .execute();
          bundle.cleanupMarkersCleared = true;
          await trx
            .updateTable("bundles")
            .set({ data: JSON.stringify(bundle) })
            .where("pk", "=", key)
            .execute();
        });
      },
      finishPendingBundleCleanup: async (projectId, bundleId, cleanupId) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${projectId}`);
          const key = pk(projectId, bundleId);
          const row = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          if (!row) return;
          const bundle = decode<ArtifactBundle>(row.data);
          if (
            bundle.state !== "pending" ||
            !bundle.cleanupMarkersCleared ||
            bundle.cleanupId !== cleanupId
          )
            throw new ConflictError("Bundle cleanup claim changed");
          await trx.deleteFrom("bundles").where("pk", "=", key).execute();
        }),
      listBundles: (projectId, releaseId, cursor, limit) =>
        list("bundles", { projectId, scope: releaseId, cursor, limit }),
      deleteBundle: async (projectId, id) =>
        transaction(async (trx) => {
          await dialect.lock(trx, `bundles:${projectId}`);
          const key = pk(projectId, id);
          const row = await trx
            .selectFrom("bundles")
            .select("data")
            .where("pk", "=", key)
            .executeTakeFirst();
          if (row && decode<ArtifactBundle>(row.data).state === "pending")
            throw new ConflictError(
              "Pending bundles require the cleanup protocol",
            );
          await trx
            .deleteFrom("bundle_debug_ids")
            .where("bundle_pk", "=", key)
            .execute();
          await trx.deleteFrom("bundles").where("pk", "=", key).execute();
        }),
      findBundleByDebugId: async (projectId, debugId) => {
        const r = await db
          .selectFrom("bundle_debug_ids")
          .innerJoin("bundles", "bundles.pk", "bundle_debug_ids.bundle_pk")
          .select("bundles.data")
          .where("bundle_debug_ids.project_id", "=", projectId)
          .where("bundle_debug_ids.debug_id", "=", debugId)
          .where("bundles.state", "=", "active")
          .executeTakeFirst();
        return r ? decode<ArtifactBundle>(r.data) : null;
      },
    },
    meta: {
      getArchiveState: (projectId) => byKey("archive_states", projectId),
      compareAndSetArchiveState: async (projectId, expected, next) =>
        cas("archive_states", projectId, projectId, expected, next),
      getErasureRequest: (projectId, id) =>
        byKey("erasures", pk(projectId, id)),
      listErasureRequests: ({ projectId, state, cursor, limit }) =>
        list<ErasureRequest>("erasures", { projectId, state, cursor, limit }),
      compareAndSetErasureRequest: async (projectId, id, expected, next) =>
        cas("erasures", pk(projectId, id), projectId, expected, next),
      getSubjectManifest: (projectId, day) =>
        byKey("subject_manifests", pk(projectId, day)),
      compareAndSetSubjectManifest: async (
        projectId,
        day,
        expected,
        next,
        lease,
      ) => {
        if (
          next.projectId !== projectId ||
          next.day !== day ||
          next.version !== (expected === null ? 0 : expected + 1)
        )
          throw new VersionConflictError("Invalid version");
        // The fence and the write share one transaction; Postgres also locks the archive-state
        // row against a concurrent takeover until the commit.
        await transaction(async (trx) => {
          let query = trx
            .selectFrom("archive_states")
            .select("data")
            .where("pk", "=", projectId);
          if (dialect.kind === "postgres" || dialect.kind === "mysql")
            query = query.forShare();
          const row = await query.executeTakeFirst();
          const state = row ? decode<ArchiveState>(row.data) : null;
          if (
            lease.projectId !== projectId ||
            !state ||
            state.version !== lease.version ||
            state.lease?.owner !== lease.owner
          )
            throw new SubjectLeaseLostError("The archive lease is not current");
          await cas(
            "subject_manifests",
            pk(projectId, day),
            projectId,
            expected,
            next,
            trx,
          );
        });
      },
    },
  };
  async function cas(
    table: string,
    key: string,
    projectId: ProjectId,
    expected: number | null,
    next: ArchiveState | ErasureRequest | SubjectManifestRef,
    conn: SqlDatabase = db,
  ) {
    if (
      next.projectId !== projectId ||
      next.version !== (expected === null ? 0 : expected + 1) ||
      ("id" in next && pk(projectId, next.id) !== key)
    )
      throw new VersionConflictError("Invalid version");
    const values = {
      pk: key,
      project_id: projectId,
      version: next.version,
      state: "state" in next ? next.state : null,
      data: JSON.stringify(next),
    };
    // Inside a caller's transaction the caller retries the whole unit.
    const run =
      conn === db ? retryBusy : <T>(operation: () => Promise<T>) => operation();
    if (expected === null) {
      if (!(await run(() => dialect.insertIfAbsent(conn, table, values))))
        throw new VersionConflictError("Already exists");
    } else {
      const r = await run(() =>
        conn
          .updateTable(table)
          .set(values)
          .where("pk", "=", key)
          .where("version", "=", expected)
          .executeTakeFirst(),
      );
      if (!dialect.didUpdate(r.numUpdatedRows))
        throw new VersionConflictError("Version mismatch");
    }
  }
  return withIdentifierLimits(store);
}
