import {
  type ArchiveStore,
  type Day,
  decodeCursor,
  type EventId,
  type EventPage,
  type EventPosition,
  type EventQuery,
  encodeCursor,
  eventCursorScope,
  InvalidCursorError,
  type ProjectId,
  pageLimit,
  rawSubjectMatches,
  type StoredEvent,
  type Timestamp,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core";
import { rowDeleteModeFor } from "../stack.js";
import { normalizeS3Uri } from "./objects.js";
import { CREDENTIAL_REFRESH_SKEW_MS, isS3AuthFailure } from "./recovery.js";
import type {
  EngineSession,
  EngineSettings,
  ObjectStorage,
  SessionFactory,
} from "./session.js";
import {
  appendStatement,
  batchEventIdsStatement,
  currentDataFilesStatement,
  deletedFilesStatement,
  deleteOlderThanStatement,
  deleteProjectStatement,
  ERASURES_TABLE,
  type ErasureRecord,
  ensureErasureTableStatement,
  ensureTableStatements,
  erasureDeleteStatement,
  erasureLookupStatement,
  erasurePredicate,
  erasureRecordStatement,
  expireSnapshotsStatement,
  getEventStatement,
  hasBatchStatement,
  manifestEntriesStatement,
  manifestListsStatement,
  manifestsOfListStatement,
  matchingCountStatement,
  matchingFilesStatement,
  queryStatement,
  rawSubjectCandidatesStatement,
  rewriteStatement,
  type Statement,
  snapshotDetailsStatement,
  snapshotsStatement,
  tableExistsStatement,
  tableInfoStatement,
} from "./sql.js";

/**
 * DuckDB reports a lost optimistic commit as text (the REST catalog answered 409, or the commit
 * requirement failed). Match conservatively on the words of those failures.
 */
export function isCommitConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b409\b|CommitFailed|commit (?:conflict|failed)|conflict(?:ing)? commit|requirement failed|assert-(?:ref|table|last|default|current)|concurrent (?:update|modification|commit)/i.test(
    message,
  );
}

export interface StoreOptions {
  namespace: string;
  engine: EngineSettings;
  /** Opens the long-lived session lazily; `ensureTable` opens its own. */
  openSession: SessionFactory;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Injectable for tests; defaults to `Date.now`. */
  now?: () => number;
  /**
   * The object store under the table location. With it, `expireSnapshots` also deletes the files
   * no snapshot references any more (nothing else deletes them: DuckDB's expiry edits metadata
   * only, and Lakekeeper has no maintenance queue). Absent on S3 Tables, whose bucket-level
   * unreferenced-file removal does that.
   */
  objects?: ObjectStorage;
}

type ErasureResult = {
  snapshotId: string | null;
  rowsDeleted: number;
  files: string[];
};

/** What the committed snapshots reference: live files, and files a snapshot removed (status 2). */
interface References {
  location: string;
  live: Set<string>;
  removed: Set<string>;
}

/** Only these objects are ever deleted: data and delete files, manifests and manifest lists. */
const DELETABLE = /\.(?:parquet|puffin|orc)$|\.avro$/;

/** Full-jitter exponential backoff. */
export function backoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number,
): number {
  return Math.floor(random() * Math.min(maxMs, baseMs * 2 ** attempt));
}

export class DuckDbArchiveStore implements ArchiveStore {
  readonly capabilities: ArchiveStore["capabilities"];
  private session: Promise<EngineSession> | undefined;
  private erasuresReady = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(private readonly options: StoreOptions) {
    this.capabilities = { rowDelete: rowDeleteModeFor(options.engine) };
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
  }

  private get namespace(): string {
    return this.options.namespace;
  }

  /**
   * Operations share one connection and run one at a time. The S3 secret is renewed ahead of the
   * credentials' expiry. With `repeatable` (reads, `hasBatch`, `append`: safe to run again), an S3
   * authentication failure renews the secret and runs the operation once more. A failure after
   * which the connection no longer answers discards the session so the next operation opens a
   * fresh one; the original error is always the one thrown.
   */
  private exclusive<T>(
    fn: (session: EngineSession) => Promise<T>,
    repeatable = false,
  ): Promise<T> {
    const run = async () => {
      this.session ??= this.options.openSession().catch((error: unknown) => {
        this.session = undefined;
        throw error;
      });
      const opened = this.session;
      const session = await opened;
      try {
        const expiresAt = session.credentialsExpireAt?.();
        if (
          expiresAt !== undefined &&
          this.now() >= expiresAt - CREDENTIAL_REFRESH_SKEW_MS
        )
          await session.refreshCredentials?.();
        try {
          return await fn(session);
        } catch (error) {
          if (
            !repeatable ||
            !session.refreshCredentials ||
            !isS3AuthFailure(error)
          )
            throw error;
          await session.refreshCredentials();
          return await fn(session);
        }
      } catch (error) {
        await this.discardIfDead(opened, session);
        throw error;
      }
    };
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private repeatable<T>(
    fn: (session: EngineSession) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(fn, true);
  }

  /** After a failure: drop the cached session when the connection no longer answers a probe. */
  private async discardIfDead(
    opened: Promise<EngineSession>,
    session: EngineSession,
  ): Promise<void> {
    try {
      await session.all("SELECT 1");
      return;
    } catch {
      // The connection is unusable (for example the DuckDB instance was invalidated by a fatal error).
    }
    if (this.session === opened) this.session = undefined;
    try {
      session.close();
    } catch {
      // Already closed or broken beyond closing.
    }
  }

  /**
   * Create the table once (schema, columns, format version, partition `day(received_at)`, the D13
   * sort order, `write.delete.mode = merge-on-read`). It runs in a session of its own that is
   * closed afterwards: the partition spec and sort order must exist before the first INSERT of
   * any other session. Returns whether this call created the table.
   */
  async ensureTable(): Promise<{ created: boolean }> {
    const session = await this.options.openSession();
    try {
      const exists = tableExistsStatement(this.namespace);
      const rows = await session.all(exists.sql, exists.params);
      const created = Number(rows[0]?.c ?? 0) === 0;
      if (created)
        for (const sql of ensureTableStatements(
          this.namespace,
          this.options.engine.formatVersion,
        ))
          await this.withRetry(() => session.run(sql));
      await this.ensureErasureTable(session);
      return { created };
    } finally {
      session.close();
    }
  }

  async close(): Promise<void> {
    await this.tail;
    const session = this.session;
    this.session = undefined;
    if (session) (await session.catch(() => undefined))?.close();
  }

  /** Retry commit conflicts with jittered exponential backoff; anything else is thrown at once. */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    const { maxAttempts, baseDelayMs, maxDelayMs } = this.options.engine.retry;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (!isCommitConflict(error) || attempt + 1 >= maxAttempts) throw error;
        await this.sleep(
          backoffDelay(attempt, baseDelayMs, maxDelayMs, this.random),
        );
      }
    }
  }

  private async probe(
    session: EngineSession,
    batchId: string,
    dayRange: [Day, Day],
    snapshotId?: string,
  ): Promise<boolean> {
    const statement = hasBatchStatement(
      this.namespace,
      batchId,
      dayRange,
      snapshotId === undefined ? {} : { snapshotId },
    );
    return (await session.all(statement.sql, statement.params)).length > 0;
  }

  /** The oldest snapshot that holds the batch (binary search by time travel), or the latest. */
  private async snapshotOf(
    session: EngineSession,
    batchId: string,
    dayRange: [Day, Day],
  ): Promise<string> {
    const list = snapshotsStatement(this.namespace);
    const ids = (await session.all(list.sql, list.params)).map((row) =>
      String(row.snapshot_id),
    );
    const latest = ids.at(-1);
    if (latest === undefined)
      throw new Error("archive-iceberg: the events table has no snapshot");
    let low = 0;
    let high = ids.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (await this.probe(session, batchId, dayRange, ids[mid])) high = mid;
      else low = mid + 1;
    }
    return ids[low] ?? latest;
  }

  append(batch: {
    batchId: string;
    dayRange: [Day, Day];
    rows: StoredEvent[];
  }): Promise<{ snapshotId: string; rowCount: number }> {
    const { batchId, dayRange, rows } = batch;
    if (!batchId) return Promise.reject(new Error("Missing batch id"));
    if (rows.length === 0) return Promise.reject(new Error("Empty batch"));
    return this.repeatable(async (session) => {
      // Statement construction validates the day range and encodes the rows before any commit.
      const insert = appendStatement(this.namespace, batchId, rows);
      for (let attempt = 0; ; attempt++) {
        // Idempotency rests on `archive_batch` plus this day-pruned probe (DuckDB cannot set
        // snapshot summary properties). Re-checked on every attempt: a conflicted INSERT whose
        // outcome was lost may have committed after all.
        if (!(await this.probe(session, batchId, dayRange))) {
          try {
            await session.run(insert.sql, insert.params);
          } catch (error) {
            const { maxAttempts, baseDelayMs, maxDelayMs } =
              this.options.engine.retry;
            if (!isCommitConflict(error) || attempt + 1 >= maxAttempts)
              throw error;
            await this.sleep(
              backoffDelay(attempt, baseDelayMs, maxDelayMs, this.random),
            );
            continue;
          }
        }
        return {
          snapshotId: await this.snapshotOf(session, batchId, dayRange),
          rowCount: rows.length,
        };
      }
    });
  }

  hasBatch(batchId: string, dayRange: [Day, Day]): Promise<boolean> {
    return this.repeatable((session) => this.probe(session, batchId, dayRange));
  }

  batchEventIds(
    projectId: ProjectId,
    batchId: string,
    dayRange: [Day, Day],
  ): Promise<EventId[]> {
    return this.repeatable(async (session) => {
      const statement = batchEventIdsStatement(
        this.namespace,
        projectId,
        batchId,
        dayRange,
      );
      const rows = await session.all(statement.sql, statement.params);
      return rows.map((row) => String(row.event_id) as EventId);
    });
  }

  async query(query: EventQuery): Promise<EventPage> {
    const scope = eventCursorScope(query);
    const keys = decodeCursor(query.cursor, scope);
    if (
      keys &&
      (keys.length !== 2 ||
        typeof keys[0] !== "string" ||
        typeof keys[1] !== "string")
    )
      throw new InvalidCursorError("Invalid event cursor");
    const boundary: EventPosition | undefined = keys
      ? { receivedAt: keys[0] as Timestamp, eventId: keys[1] as EventId }
      : query.after;
    const limit = pageLimit(query.limit);
    const statement = queryStatement(this.namespace, query, boundary, limit);
    return this.repeatable(async (session) => {
      const rows = await session.all(statement.sql, statement.params);
      const items = rows
        .slice(0, limit)
        .map((row) => JSON.parse(String(row.event)) as StoredEvent);
      const last = items.at(-1);
      const hasMore = rows.length > limit && last !== undefined;
      return {
        items,
        hasMore,
        nextCursor: hasMore
          ? encodeCursor(scope, [last.receivedAt, last.eventId])
          : null,
      };
    });
  }

  getEvent(
    projectId: ProjectId,
    eventId: EventId,
    hintTs?: Timestamp,
  ): Promise<StoredEvent | null> {
    return this.repeatable(async (session) => {
      const lookup = async (hint?: Day) => {
        const statement = getEventStatement(
          this.namespace,
          projectId,
          eventId,
          hint,
        );
        const row = (await session.all(statement.sql, statement.params))[0];
        return row ? (JSON.parse(String(row.event)) as StoredEvent) : null;
      };
      if (hintTs) {
        // The hint (for example the issue's last receivedAt) usually names the event's day. A
        // wrong hint costs one more point lookup, never a wrong answer.
        const found = await lookup(hintTs.slice(0, 10) as Day);
        if (found) return found;
      }
      return lookup();
    });
  }

  /** DELETE under commit-conflict retry; the statement's single row carries the affected count. */
  private async deleteWithin(
    session: EngineSession,
    statement: Statement,
  ): Promise<{ rowsDeleted: number }> {
    const rows = await this.withRetry(() =>
      session.all(statement.sql, statement.params),
    );
    return { rowsDeleted: Number(rows[0]?.Count ?? 0) };
  }

  private deleteRows(statement: Statement): Promise<{ rowsDeleted: number }> {
    return this.exclusive((session) => this.deleteWithin(session, statement));
  }

  deleteOlderThan(
    projectId: ProjectId,
    cutoff: Timestamp,
  ): Promise<{ rowsDeleted: number }> {
    return this.deleteRows(
      deleteOlderThanStatement(this.namespace, projectId, cutoff),
    );
  }

  deleteProject(projectId: ProjectId): Promise<{ rowsDeleted: number }> {
    return this.deleteRows(deleteProjectStatement(this.namespace, projectId));
  }

  /** The erasure record table, created on first need (no partition spec or sort order to wait for). */
  private async ensureErasureTable(session: EngineSession): Promise<void> {
    if (this.erasuresReady) return;
    const exists = tableExistsStatement(this.namespace, ERASURES_TABLE);
    const rows = await session.all(exists.sql, exists.params);
    if (Number(rows[0]?.c ?? 0) === 0)
      try {
        await this.withRetry(() =>
          session.run(
            ensureErasureTableStatement(
              this.namespace,
              this.options.engine.formatVersion,
            ),
          ),
        );
      } catch (error) {
        // Another process created it between the check and the CREATE.
        const again = await session.all(exists.sql, exists.params);
        if (Number(again[0]?.c ?? 0) === 0) throw error;
      }
    this.erasuresReady = true;
  }

  private async currentSnapshotId(
    session: EngineSession,
  ): Promise<string | null> {
    const statement = snapshotDetailsStatement(this.namespace);
    const rows = await session.all(statement.sql, statement.params);
    const last = rows.at(-1);
    return last ? String(last.snapshot_id) : null;
  }

  /**
   * Logical erasure: DELETE the project's matching rows (a deletion vector on v3, a positional
   * delete on v2). Idempotent per erasure id through the `erasures` table: the intent (matching
   * files and count) is recorded before the DELETE and the result after, so a rerun after a crash
   * at any point returns the first result with the full file list.
   */
  deleteWhere(
    request: Parameters<ArchiveStore["deleteWhere"]>[0],
  ): Promise<ErasureResult> {
    return this.exclusive(async (session) => {
      await this.ensureErasureTable(session);
      const id = request.erasureId;
      const lookup = erasureLookupStatement(this.namespace, id);
      const recorded = (await session.all(lookup.sql, lookup.params))[0];
      const memo = recorded
        ? {
            state: String(recorded.state),
            snapshotId:
              recorded.snapshot_id === null ||
              recorded.snapshot_id === undefined
                ? null
                : String(recorded.snapshot_id),
            rowsDeleted: Number(recorded.rows_deleted),
            files: JSON.parse(String(recorded.files)) as string[],
          }
        : undefined;
      if (memo?.state === "done")
        return {
          snapshotId: memo.snapshotId,
          rowsDeleted: memo.rowsDeleted,
          files: memo.files,
        };
      // Rows of a field kept `raw` hold plaintext: resolve the normalized values to event ids.
      // The candidates are the project's whole non-null column, so they are streamed and only
      // the matches kept.
      const rawEventIds = new Set<string>();
      if (request.selector.kind === "reduced")
        for (const { field, value } of request.selector.raw ?? []) {
          const candidates = rawSubjectCandidatesStatement(
            this.namespace,
            request.projectId,
            field,
            request.before,
          );
          await session.each(candidates.sql, candidates.params, (rows) => {
            for (const row of rows)
              if (rawSubjectMatches(field, row.subject, value))
                rawEventIds.add(String(row.event_id));
          });
        }
      const predicate = erasurePredicate(
        request.projectId,
        request.selector,
        request.before,
        [...rawEventIds],
      );
      const record = (entry: ErasureRecord) => {
        const statement = erasureRecordStatement(this.namespace, entry);
        return this.withRetry(() =>
          session.run(statement.sql, statement.params),
        );
      };
      let intended = memo?.files ?? [];
      let expected = memo?.rowsDeleted ?? 0;
      if (!memo) {
        const count = matchingCountStatement(this.namespace, predicate);
        expected = Number(
          (await session.all(count.sql, count.params))[0]?.n ?? 0,
        );
        if (expected > 0) {
          const named = matchingFilesStatement(this.namespace, predicate);
          intended = (await session.all(named.sql, named.params)).map((row) =>
            String(row.file),
          );
          await record({
            erasureId: id,
            state: "pending",
            snapshotId: null,
            rowsDeleted: expected,
            files: intended,
          });
        }
      }
      const detail = snapshotDetailsStatement(this.namespace);
      const known = new Set(
        (await session.all(detail.sql, detail.params)).map((row) =>
          String(row.snapshot_id),
        ),
      );
      const { rowsDeleted } = await this.deleteWithin(
        session,
        erasureDeleteStatement(this.namespace, predicate),
      );
      const after = await session.all(detail.sql, detail.params);
      const added = after.filter((row) => !known.has(String(row.snapshot_id)));
      const written = added.filter((row) =>
        ["delete", "overwrite"].includes(String(row.operation)),
      );
      const total = Math.max(rowsDeleted, expected);
      let files = intended;
      if (written.length) {
        const named = deletedFilesStatement(
          this.namespace,
          written.map((row) => String(row.sequence_number)),
        );
        files = [
          ...new Set([
            ...intended,
            ...(await session.all(named.sql, named.params)).map((row) =>
              String(row.file),
            ),
          ]),
        ].sort();
      }
      const snapshotId =
        total === 0
          ? null
          : String((written.at(-1) ?? after.at(-1))?.snapshot_id ?? "");
      const result = {
        snapshotId: snapshotId || null,
        rowsDeleted: total,
        files,
      };
      await record({
        erasureId: id,
        state: "done",
        snapshotId: result.snapshotId,
        rowsDeleted: total,
        files,
      });
      return result;
    });
  }

  /** The table's location and format version, as the catalog reports them. */
  async tableInfo(): Promise<{ location: string; formatVersion: 2 | 3 }> {
    return this.repeatable((session) => this.readTableInfo(session));
  }

  private async readTableInfo(
    session: EngineSession,
  ): Promise<{ location: string; formatVersion: 2 | 3 }> {
    const statement = tableInfoStatement(this.namespace);
    const row = (await session.all(statement.sql, statement.params))[0];
    const version = Number(row?.format_version);
    if (!row?.location || (version !== 2 && version !== 3))
      throw new Error("archive-iceberg: cannot read the events table's format");
    return { location: String(row.location), formatVersion: version };
  }

  private async currentFiles(session: EngineSession): Promise<Set<string>> {
    const statement = currentDataFilesStatement(this.namespace);
    return new Set(
      (await session.all(statement.sql, statement.params)).map((row) =>
        String(row.file),
      ),
    );
  }

  /**
   * Physical erasure of the data files a `deleteWhere` named. A v2 table: DuckDB's
   * `iceberg_rewrite_data_files` applies the positional deletes (it merges every small file too;
   * there is no way to scope it to files). A v3 table: DuckDB 2.0.1 refuses to rewrite one, and
   * errtraq has no committer of its own (D3, D4), so the only way a deletion vector's data file
   * leaves the table is catalog maintenance that applies it. This call then verifies instead:
   * it succeeds once none of the files is in the current snapshot, and rejects until then. Never
   * a silent success.
   */
  hardErase(request: Parameters<ArchiveStore["hardErase"]>[0]): Promise<{
    snapshotId: string;
  }> {
    return this.exclusive(async (session) => {
      const finish = async () => {
        const snapshotId = await this.currentSnapshotId(session);
        if (snapshotId === null)
          throw new Error("archive-iceberg: the events table has no snapshot");
        return { snapshotId };
      };
      const pending = (current: Set<string>) =>
        request.files.filter((file) => current.has(file));
      if (pending(await this.currentFiles(session)).length === 0)
        return finish();
      const { formatVersion } = await this.readTableInfo(session);
      if (formatVersion === 3)
        throw new UnsupportedQueryError(
          "archive-iceberg: the data files of this erasure are still referenced; DuckDB cannot rewrite an Iceberg v3 table, so they leave it only when catalog maintenance applies the deletion vectors (D3, M4l gap)",
        );
      const rewrite = rewriteStatement(this.namespace);
      await this.withRetry(() => session.run(rewrite.sql, rewrite.params));
      const left = pending(await this.currentFiles(session));
      if (left.length)
        throw new Error(
          `archive-iceberg: hardErase left ${left.length} file(s) in the table after the rewrite`,
        );
      return finish();
    });
  }

  /**
   * Drop every snapshot older than `olderThan` (the current one stays), then, with an object
   * store, delete the files no snapshot references: those a committed snapshot dropped at once,
   * any other unreferenced file once it is older than the orphan grace (an upload whose commit
   * has not landed yet looks the same).
   */
  expireSnapshots(olderThan: Timestamp): Promise<void> {
    const statement = expireSnapshotsStatement(this.namespace, olderThan);
    return this.exclusive(async (session) => {
      const { objects } = this.options;
      const before = objects ? await this.references(session) : undefined;
      await this.withRetry(() => session.run(statement.sql, statement.params));
      if (objects && before) await this.removeOrphans(session, objects, before);
    });
  }

  private async references(session: EngineSession): Promise<References> {
    const { location } = await this.readTableInfo(session);
    const live = new Set<string>();
    const removed = new Set<string>();
    const lists = manifestListsStatement(this.namespace);
    for (const row of await session.all(lists.sql, lists.params)) {
      const list = String(row.manifest_list);
      live.add(normalizeS3Uri(list));
      const manifests = manifestsOfListStatement(list);
      for (const entry of await session.all(manifests.sql, manifests.params)) {
        const manifest = String(entry.manifest_path);
        live.add(normalizeS3Uri(manifest));
        const entries = manifestEntriesStatement(manifest);
        for (const file of await session.all(entries.sql, entries.params))
          (Number(file.status) === 2 ? removed : live).add(
            normalizeS3Uri(String(file.file)),
          );
      }
    }
    return { location: normalizeS3Uri(location), live, removed };
  }

  private async removeOrphans(
    session: EngineSession,
    objects: ObjectStorage,
    before: References,
  ): Promise<void> {
    const after = await this.references(session);
    const dropped = new Set([
      ...before.live,
      ...before.removed,
      ...after.removed,
    ]);
    const cutoff = this.now() - this.options.engine.orphanGraceMinutes * 60_000;
    const doomed: string[] = [];
    for (const area of ["data/", "metadata/"]) {
      const prefix = `${after.location.replace(/\/+$/, "")}/${area}`;
      for (const object of await objects.list(prefix)) {
        const uri = normalizeS3Uri(object.uri);
        if (after.live.has(uri) || !DELETABLE.test(uri)) continue;
        if (area === "metadata/" && !uri.endsWith(".avro")) continue;
        if (dropped.has(uri) || object.lastModified <= cutoff) doomed.push(uri);
      }
    }
    if (doomed.length) await objects.delete(doomed);
  }
}
