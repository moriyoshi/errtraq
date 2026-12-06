import { decodeCursor, encodeCursor, pageLimit } from "./cursor.js";
import type {
  ArchiveState,
  Cursor,
  EventId,
  EventPage,
  EventPosition,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "./domain.js";
import { InvalidCursorError, UnsupportedQueryError } from "./errors.js";
import type { ActiveStore, ArchiveStore, EventQuery } from "./ports.js";

const encoder = new TextEncoder();

/** Unsigned UTF-8 byte order, the order both tiers sort by. */
function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const delta = (x[i] ?? 0) - (y[i] ?? 0);
    if (delta) return delta;
  }
  return x.length - y.length;
}

function compareKeys(a: EventPosition, b: EventPosition): number {
  return (
    compareUtf8(a.receivedAt, b.receivedAt) || compareUtf8(a.eventId, b.eventId)
  );
}

/** The federation cursor is scoped to every filter, so it cannot be replayed on another query. */
function federationScope(q: EventQuery): string {
  return JSON.stringify([
    "fed",
    q.projectId,
    q.issueId ?? null,
    q.from ?? null,
    q.to ?? null,
    q.order ?? "desc",
  ]);
}

/** One source drained until it holds `want` rows or is exhausted; `more` means rows remain. */
async function drain(
  fetchPage: (cursor?: Cursor) => Promise<EventPage>,
  want: number,
): Promise<{ items: StoredEvent[]; more: boolean }> {
  const items: StoredEvent[] = [];
  let cursor: Cursor | undefined;
  for (;;) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    if (!page.hasMore) return { items, more: false };
    if (items.length >= want) return { items, more: true };
    // An empty or short page with a continuation is legal (stale keys were examined).
    if (!page.nextCursor || page.nextCursor === cursor)
      throw new Error("Event source reports more rows without a continuation");
    cursor = page.nextCursor;
  }
}

/**
 * One filter term: `level`, `environment` and `release` match those fields, any other key a tag.
 *
 * A value is a pattern: `*` matches any run of characters (a glob), `\*` and `\\` are a literal
 * star and backslash, and a lone `*` means the field or tag is present with any non-empty value
 * (`ANY_VALUE`). An array is a list: the term holds when any item matches. `negate` inverts the
 * term, so an absent field or tag satisfies it. Matching is case-sensitive.
 */
export interface EventFilterTerm {
  key: string;
  value: string | readonly string[];
  negate?: boolean;
}

/** Rows one filtered listing may examine, and the underlying requests it may issue. */
export const FILTER_EXAMINE_ROWS = 1000;
export const FILTER_EXAMINE_REQUESTS = 20;
/** Rows one filtered count may examine, and the underlying requests it may issue. */
export const COUNT_EXAMINE_ROWS = 5000;
export const COUNT_EXAMINE_REQUESTS = 50;

/** The whole-value wildcard of a filter term: the field or tag is present at all. */
export const ANY_VALUE = "*";

/** Most terms, items of one list and characters of one pattern an `EventFilterTerm` query may carry. */
export const EVENT_QUERY_MAX_TERMS = 10;
export const EVENT_QUERY_MAX_LIST_ITEMS = 50;
export const EVENT_QUERY_MAX_PATTERN_LENGTH = 256;

/** A compiled pattern: presence of any non-empty value, or the literal pieces around the stars. */
type Pattern = { any: true } | { any: false; parts: string[] };

/**
 * Splits a pattern at its unescaped stars into literal pieces (`\*` and `\\` decoded; any other
 * backslash is itself). One piece is an exact value; none but empty pieces is `ANY_VALUE`.
 */
function compilePattern(text: string): Pattern {
  const parts = [""];
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1];
    if (c === "\\" && (next === "*" || next === "\\")) {
      parts[parts.length - 1] += next;
      i++;
    } else if (c === "*") parts.push("");
    else parts[parts.length - 1] += c;
  }
  return parts.length > 1 && parts.every((p) => p === "")
    ? { any: true }
    : { any: false, parts };
}

/**
 * Glob match without a regular expression: the first piece is a prefix, the last a suffix, and
 * the pieces between are found left to right with `indexOf`. Each piece is searched once from
 * where the previous one ended, so the cost is bounded by the value length times the pattern
 * length, never exponential.
 */
function matchPattern(pattern: Pattern, value: string): boolean {
  if (pattern.any) return value !== "";
  const { parts } = pattern;
  const first = parts[0] as string;
  if (parts.length === 1) return value === first;
  const last = parts[parts.length - 1] as string;
  if (
    value.length < first.length + last.length ||
    !value.startsWith(first) ||
    !value.endsWith(last)
  )
    return false;
  const end = value.length - last.length;
  let at = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const piece = parts[i] as string;
    if (!piece) continue;
    const found = value.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}

const compiledTerms = new WeakMap<EventFilterTerm, Pattern[]>();
function patternsOf(term: EventFilterTerm): Pattern[] {
  let patterns = compiledTerms.get(term);
  if (!patterns) {
    patterns = (typeof term.value === "string" ? [term.value] : term.value).map(
      compilePattern,
    );
    compiledTerms.set(term, patterns);
  }
  return patterns;
}

function fieldOf(event: StoredEvent, key: string): string | undefined {
  if (key === "level") return event.level;
  if (key === "environment") return event.environment;
  if (key === "release") return event.release;
  return Object.hasOwn(event.tags, key) ? event.tags[key] : undefined;
}

/**
 * Case-sensitive match of every term (AND). A positive term needs the field or tag to be present
 * and to match a pattern; a negated term holds when it does not, absent included.
 */
export function matchesEventFilter(
  event: StoredEvent,
  filter: readonly EventFilterTerm[],
): boolean {
  return filter.every((term) => {
    const actual = fieldOf(event, term.key);
    const hit =
      actual !== undefined &&
      patternsOf(term).some((p) => matchPattern(p, actual));
    return term.negate ? !hit : hit;
  });
}

const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);

/**
 * The issue events `query=`, after Sentry's search syntax: space-separated terms (ANDed), each
 * `key:value` with an optional `!` (negation) before the key or the value (`!key:value` or
 * `key:!value`, not both), where the value is
 * - a bare word or a double-quoted string (so it can hold spaces), either with `*` wildcards;
 * - or a list `[a,b,"c d"]`, any of (none of when negated).
 * A value that itself starts with `!` is quoted (`key:"!x"`). Inside a value `\*` is a literal
 * star, `\\` a backslash and, in quotes, `\"` a quote. Free text, empty keys, values or list
 * items, malformed lists and quotes, double negation, and limits exceeded (terms, list items,
 * pattern length) throw `UnsupportedQueryError`; nothing is ignored.
 */
export function parseEventFilter(text: string): EventFilterTerm[] {
  const fail = (why: string): never => {
    throw new UnsupportedQueryError(`Unsupported query: ${why}`);
  };
  const terms: EventFilterTerm[] = [];
  let i = 0;
  /** A double-quoted string from the opening quote; `\"` is a quote, other escapes stay for the pattern. */
  const quoted = (): string => {
    let out = "";
    const open = i;
    for (i++; i < text.length; i++) {
      const c = text[i] as string;
      if (c === '"') {
        i++;
        return out;
      }
      if (c === "\\" && i + 1 < text.length) {
        i++;
        out += text[i] === '"' ? '"' : `\\${text[i]}`;
      } else out += c;
    }
    return fail(`unterminated quote in ${text.slice(open)}`);
  };
  /** A bare word up to `stop` or whitespace; an escaped character never stops it. */
  const bare = (stop: string): string => {
    let out = "";
    while (i < text.length) {
      const c = text[i] as string;
      if (isSpace(c) || stop.includes(c)) break;
      if (c === "\\" && i + 1 < text.length) {
        out += c + text[i + 1];
        i += 2;
      } else {
        out += c;
        i++;
      }
    }
    return out;
  };
  const pattern = (value: string, term: string): string => {
    if (!value) return fail(`empty key or value in ${term}`);
    if (value.length > EVENT_QUERY_MAX_PATTERN_LENGTH)
      return fail(
        `a value is longer than ${EVENT_QUERY_MAX_PATTERN_LENGTH} characters in ${term.slice(0, 40)}...`,
      );
    return value;
  };
  while (i < text.length) {
    if (isSpace(text[i])) {
      i++;
      continue;
    }
    const start = i;
    const negate = text[i] === "!";
    if (negate) i++;
    const colon = text.indexOf(":", i);
    const keyEnd = (() => {
      let j = i;
      while (j < text.length && !isSpace(text[j])) j++;
      return j;
    })();
    if (colon < 0 || colon > keyEnd)
      return fail(`free text ${text.slice(start, keyEnd)} (use key:value)`);
    const key = text.slice(i, colon);
    if (!key) return fail(`empty key in ${text.slice(start, keyEnd)}`);
    if (key.startsWith("!") || key.includes("*") || key.includes('"'))
      return fail(`malformed key in ${text.slice(start, colon + 1)}`);
    i = colon + 1;
    // `key:!value` negates as `!key:value` does (one `!`, on either side).
    const valueNegate = text[i] === "!";
    if (valueNegate) {
      if (negate) return fail(`double negation in ${text.slice(start, i + 1)}`);
      i++;
    }
    let value: string | string[];
    if (text[i] === "[") {
      const items: string[] = [];
      i++;
      for (;;) {
        while (isSpace(text[i])) i++;
        if (i >= text.length)
          return fail(`unterminated list in ${text.slice(start)}`);
        const item = text[i] === '"' ? quoted() : bare(",]");
        const shown = text.slice(start, Math.min(i, start + 60));
        items.push(pattern(item, shown));
        if (items.length > EVENT_QUERY_MAX_LIST_ITEMS)
          return fail(
            `more than ${EVENT_QUERY_MAX_LIST_ITEMS} list items in ${text.slice(start, start + 40)}...`,
          );
        while (isSpace(text[i])) i++;
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          break;
        }
        return fail(`malformed list in ${text.slice(start, i + 1)}`);
      }
      value = [...new Set(items)];
    } else if (text[i] === '"') {
      value = quoted();
    } else {
      value = bare("");
      if (value.startsWith("!"))
        return fail(
          `double negation in ${text.slice(start, i)} (quote a value that starts with !)`,
        );
      if (value.includes('"'))
        return fail(`malformed term ${text.slice(start, i)}`);
    }
    if (i < text.length && !isSpace(text[i]))
      return fail(`malformed term ${text.slice(start, i + 1)}`);
    const term = text.slice(start, i);
    if (typeof value === "string") value = pattern(value, term);
    terms.push({
      key,
      value,
      ...(negate || valueNegate ? { negate: true } : {}),
    });
    if (terms.length > EVENT_QUERY_MAX_TERMS)
      return fail(`more than ${EVENT_QUERY_MAX_TERMS} terms`);
  }
  return terms;
}

export interface EventQueryServiceOptions {
  store: Pick<ActiveStore, "events" | "meta">;
  /** Absent means a single tier: every call passes straight through to the active store. */
  archive?: ArchiveStore;
}

/**
 * One read path over the active store and the archive. The active store is always queried; the
 * archive only when the range can reach below `archivedThrough`, which is read once per list
 * call and never cached across calls (the worker moves it). Pages are merged by
 * `(receivedAt, eventId)`, deduped on `eventId` (a row is in both tiers between the archival
 * MARK and DELETE steps), and resumed from the last emitted key, so the only state in the public
 * cursor is that key. Per-source cursors never leave this class.
 */
export class EventQueryService {
  /** Archive-state reads in flight, by project; an entry leaves as soon as its read settles. */
  private readonly stateReads = new Map<
    ProjectId,
    Promise<ArchiveState | null>
  >();
  constructor(private readonly options: EventQueryServiceOptions) {}

  /**
   * One read of a project's archive state for every concurrent caller (an event page's previous
   * and next queries run together; on D1 each read is a round trip of its own). Nothing is kept
   * after the read settles, so a later call reads again; a caller that joins a read in flight sees
   * the state of at most one round trip earlier, the same race any query has between this read
   * and its reads of the two tiers.
   */
  private archiveState(projectId: ProjectId): Promise<ArchiveState | null> {
    const pending = this.stateReads.get(projectId);
    if (pending) return pending;
    const read = this.options.store.meta
      .getArchiveState(projectId)
      .finally(() => this.stateReads.delete(projectId));
    this.stateReads.set(projectId, read);
    return read;
  }

  async listByIssue(query: EventQuery): Promise<EventPage> {
    const { store, archive } = this.options;
    if (!archive) return store.events.listByIssue(query);
    const limit = pageLimit(query.limit);
    const order = query.order ?? "desc";
    const scope = federationScope(query);
    let after = query.after;
    if (query.cursor !== undefined) {
      if (query.after)
        throw new InvalidCursorError("Cursor and after are exclusive");
      const keys = decodeCursor(query.cursor, scope) ?? [];
      if (
        keys.length !== 2 ||
        typeof keys[0] !== "string" ||
        typeof keys[1] !== "string"
      )
        throw new InvalidCursorError("Invalid cursor");
      after = {
        receivedAt: keys[0] as Timestamp,
        eventId: keys[1] as EventId,
      };
    }
    const base = (): EventQuery => ({
      projectId: query.projectId,
      ...(query.issueId ? { issueId: query.issueId } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      ...(after ? { after } : {}),
      order,
      limit,
    });
    const state = await this.archiveState(query.projectId);
    const watermark = state?.archivedThrough;
    // Archive rows are older than the watermark; an ascending resume past it skips the archive.
    const archiveReachable =
      watermark !== undefined &&
      (!query.from || query.from < watermark) &&
      !(order === "asc" && after && after.receivedAt >= watermark);
    const [hot, cold] = await Promise.all([
      drain(
        (cursor) =>
          store.events.listByIssue({
            ...base(),
            ...(cursor ? { cursor } : {}),
          }),
        limit,
      ),
      archiveReachable
        ? drain(
            (cursor) =>
              archive.query({ ...base(), ...(cursor ? { cursor } : {}) }),
            limit,
          )
        : Promise.resolve({ items: [] as StoredEvent[], more: false }),
    ]);
    const unique = new Map<EventId, StoredEvent>();
    for (const row of [...hot.items, ...cold.items])
      if (!unique.has(row.eventId)) unique.set(row.eventId, row);
    const direction = order === "asc" ? 1 : -1;
    const merged = [...unique.values()].sort(
      (a, b) => direction * compareKeys(a, b),
    );
    const items = merged.slice(0, limit);
    const last = items.at(-1);
    const hasMore = merged.length > limit || hot.more || cold.more;
    return {
      items,
      hasMore: hasMore && last !== undefined,
      nextCursor:
        hasMore && last
          ? encodeCursor(scope, [last.receivedAt, last.eventId])
          : null,
    };
  }

  /**
   * `listByIssue` keeping only the rows that match every filter term, newest or oldest first as
   * the query says. The walk goes through the federated `listByIssue` of the issue's own index
   * (never a table scan), asking each time for exactly the matches still needed, so a page never
   * holds more matches than `limit` and its `nextCursor` is an exact resume point: concatenating
   * the pages gives the filtered list with nothing skipped or repeated.
   *
   * The walk stops when `limit` matches are held, the source is exhausted, or the examine budget
   * (`FILTER_EXAMINE_ROWS` rows or `FILTER_EXAMINE_REQUESTS` requests) is spent. Like
   * `ProjectRepo.listByOrg`, a page can therefore be short, or even empty, while `nextCursor` is
   * non-null: the caller must follow the cursor until it is null. With an empty filter this is
   * `listByIssue`.
   */
  async listByIssueFiltered(
    query: EventQuery,
    filter: readonly EventFilterTerm[],
    options: { examineRows?: number; examineRequests?: number } = {},
  ): Promise<EventPage> {
    if (filter.length === 0) return this.listByIssue(query);
    const limit = pageLimit(query.limit);
    const maxRows = options.examineRows ?? FILTER_EXAMINE_ROWS;
    const maxRequests = options.examineRequests ?? FILTER_EXAMINE_REQUESTS;
    const matches: StoredEvent[] = [];
    const { after, cursor: first, ...rest } = query;
    let cursor = first;
    let examined = 0;
    for (let requests = 0; ; ) {
      const page = await this.listByIssue(
        this.continuation(
          { ...rest, ...(after ? { after } : {}) },
          cursor,
          limit - matches.length,
        ),
      );
      requests++;
      examined += page.items.length;
      for (const row of page.items)
        if (matchesEventFilter(row, filter)) matches.push(row);
      cursor = page.nextCursor ?? undefined;
      if (!page.hasMore || !page.nextCursor)
        return { items: matches, hasMore: false, nextCursor: null };
      if (
        matches.length >= limit ||
        examined >= maxRows ||
        requests >= maxRequests
      )
        return { items: matches, hasMore: true, nextCursor: page.nextCursor };
    }
  }

  /**
   * Counts the issue's events that match every filter term, per `step`-second bucket of
   * `receivedAt` (unix seconds, bucket start), from `query.from` on. The per-hour statistics have no
   * per-tag breakdown, so a filtered trend is counted here by walking the issue's own index, newest
   * first, within a budget (`COUNT_EXAMINE_ROWS` rows, `COUNT_EXAMINE_REQUESTS` requests).
   * `complete` is false when the budget ran out first: the counts then cover only the newest
   * `examined` events of the window, and the caller must say so.
   */
  async countByIssueFiltered(
    query: EventQuery,
    filter: readonly EventFilterTerm[],
    options: { step: number; examineRows?: number; examineRequests?: number },
  ): Promise<{
    counts: Map<number, number>;
    examined: number;
    complete: boolean;
  }> {
    const maxRows = options.examineRows ?? COUNT_EXAMINE_ROWS;
    const maxRequests = options.examineRequests ?? COUNT_EXAMINE_REQUESTS;
    const counts = new Map<number, number>();
    const { cursor: first, ...rest } = query;
    let cursor = first;
    let examined = 0;
    for (let requests = 0; ; ) {
      const page = await this.listByIssue({
        ...rest,
        order: "desc",
        ...(cursor !== undefined ? { cursor } : {}),
        limit: Math.min(100, maxRows - examined),
      });
      requests++;
      examined += page.items.length;
      for (const row of page.items) {
        if (!matchesEventFilter(row, filter)) continue;
        const seconds = Math.floor(Date.parse(row.receivedAt) / 1000);
        const bucket = Math.floor(seconds / options.step) * options.step;
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
      }
      if (!page.hasMore || !page.nextCursor)
        return { counts, examined, complete: true };
      if (examined >= maxRows || requests >= maxRequests)
        return { counts, examined, complete: false };
      cursor = page.nextCursor;
    }
  }

  /**
   * The first event in the query's order (after `query.after` when given) that matches every
   * filter term, or null. Filtered pages can be empty with a cursor, so it follows them for up to
   * `maxCalls` filtered pages (each bounded by the examine budget).
   */
  async firstByIssueFiltered(
    query: EventQuery,
    filter: readonly EventFilterTerm[],
    maxCalls = 20,
  ): Promise<StoredEvent | null> {
    const { cursor: first, ...rest } = query;
    let cursor = first;
    for (let call = 0; call < maxCalls; call++) {
      const page = await this.listByIssueFiltered(
        this.continuation(rest, cursor, 1),
        filter,
      );
      const [item] = page.items;
      if (item) return item;
      if (!page.nextCursor) return null;
      cursor = page.nextCursor;
    }
    return null;
  }

  /**
   * The query for one more page. A single-tier store's cursor is scoped to `after`, so it is
   * repeated; the federated cursor holds the position itself and `after` must not come with it.
   */
  private continuation(
    query: EventQuery,
    cursor: Cursor | undefined,
    limit: number,
  ): EventQuery {
    if (cursor === undefined) return { ...query, limit };
    const { after, ...rest } = query;
    return this.options.archive
      ? { ...rest, cursor, limit }
      : { ...rest, ...(after ? { after } : {}), cursor, limit };
  }

  /** `hintTs` (for example `issue.lastEventReceivedAt`) lets an engine prune to one day. */
  async getEvent(
    projectId: ProjectId,
    eventId: EventId,
    hintTs?: Timestamp,
  ): Promise<StoredEvent | null> {
    const { store, archive } = this.options;
    const event = await store.events.get(projectId, eventId);
    if (event || !archive) return event;
    return archive.getEvent(projectId, eventId, hintTs);
  }
}
