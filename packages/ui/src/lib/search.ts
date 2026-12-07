import type { IssueFilter } from "../api/queries";
import type { IssueStatus } from "../api/schemas";

export const STATUSES: IssueStatus[] = ["unresolved", "resolved", "ignored"];
export const SORTS: { value: IssueFilter["sort"]; label: string }[] = [
  { value: "date", label: "Last seen" },
  { value: "new", label: "First seen" },
  { value: "freq", label: "Count" },
];

export interface IssueSearch {
  status?: IssueStatus;
  sort?: IssueFilter["sort"];
  q?: string;
  /** Last seen within a period ending now; never together with `start` / `end`. */
  range?: Exclude<EventRange, "all">;
  /** Last seen at or after this instant (ISO 8601 UTC). */
  start?: string;
  /** Last seen before this instant (ISO 8601 UTC). */
  end?: string;
}

/** An absolute time range: either bound may be open. */
export interface TimeRange {
  start?: string;
  end?: string;
}

/**
 * `start` / `end` from the URL, canonical (ISO 8601 UTC). A bound that does not parse is dropped,
 * and a range whose start is not before its end is dropped whole (it could match nothing).
 */
export function validateTimeRange(search: Record<string, unknown>): TimeRange {
  const instant = (value: unknown) => {
    const ms =
      typeof value === "string" && value ? Date.parse(value) : Number.NaN;
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  };
  const start = instant(search.start);
  const end = instant(search.end);
  if (start && end && start >= end) return {};
  return { ...(start ? { start } : {}), ...(end ? { end } : {}) };
}

/**
 * URL state is the source of truth for the issue list. Unknown or malformed values fall back to
 * the defaults, and defaults are omitted so the canonical URL stays short.
 */
export function validateIssueSearch(
  search: Record<string, unknown>,
): IssueSearch {
  const status = STATUSES.find((s) => s === search.status);
  const sort = SORTS.find((s) => s.value === search.sort)?.value;
  const q =
    typeof search.q === "string" && search.q.trim() ? search.q : undefined;
  return {
    ...(status && status !== "unresolved" ? { status } : {}),
    ...(sort && sort !== "date" ? { sort } : {}),
    ...(q ? { q } : {}),
    ...validateEventsSearch(search),
  };
}

/** Time ranges of the project Events tab; `all` (the default) sends no `statsPeriod`. */
export const EVENT_RANGES = ["1h", "24h", "7d", "14d", "30d", "all"] as const;
export type EventRange = (typeof EVENT_RANGES)[number];

const RANGE_MS: Record<Exclude<EventRange, "all">, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "14d": 14 * 86_400_000,
  "30d": 30 * 86_400_000,
};

/** The instant (ISO 8601 UTC) a period ending at `now` starts at. */
export function rangeStart(
  range: Exclude<EventRange, "all">,
  now: Date,
): string {
  return new Date(now.getTime() - RANGE_MS[range]).toISOString();
}

export interface EventsSearch extends TimeRange {
  /** A period ending now; never together with `start` / `end`. */
  range?: Exclude<EventRange, "all">;
}

/**
 * An unknown range falls back to `all`, which is omitted from the URL. An absolute `start` / `end`
 * wins over a period: the server refuses the two together.
 */
export function validateEventsSearch(
  search: Record<string, unknown>,
): EventsSearch {
  const absolute = validateTimeRange(search);
  if (absolute.start || absolute.end) return absolute;
  const range = EVENT_RANGES.find((r) => r === search.range);
  return range && range !== "all" ? { range } : {};
}

/**
 * One active filter on an issue's events, in the server's `query=` grammar. A value is a pattern:
 * `*` matches any run of characters, `\*` and `\\` are a literal star and backslash, and a lone `*`
 * means the key is present with any value. An array is a list (any of). `negate` excludes what
 * matches (`!key:value`); events without the key are then kept.
 */
export interface EventTerm {
  key: string;
  value: string | readonly string[];
  negate?: boolean;
}

/** The server's caps on terms, list items and characters of one pattern. */
export const MAX_EVENT_TERMS = 10;
export const MAX_EVENT_LIST_ITEMS = 50;
export const MAX_EVENT_PATTERN_LENGTH = 256;

/** A term value meaning "the key is present with any value" (`browser.name:*`). */
export const ANY_VALUE = "*";

/** A value read literally (a facet value, say) as a pattern: stars and backslashes are escaped. */
export function escapeEventValue(literal: string): string {
  return literal.replace(/[\\*]/g, "\\$&");
}

/**
 * A literal value (a facet value, say) as the filter box's value expression: escaped, and quoted
 * when it would otherwise read as something else (a leading `!` or `[`, whitespace, a quote).
 */
export function formatEventValue(literal: string): string {
  return formatPattern(escapeEventValue(literal), false);
}

/** Whether two terms filter alike (arrays by item). */
export function sameEventTerm(a: EventTerm, b: EventTerm): boolean {
  const same =
    typeof a.value === "string" || typeof b.value === "string"
      ? a.value === b.value
      : a.value.length === b.value.length &&
        a.value.every((v, i) => v === b.value[i]);
  return a.key === b.key && !a.negate === !b.negate && same;
}

/** A pattern as a double-quoted string: `"` is escaped and a lone backslash doubled. */
function quote(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    const next = pattern[i + 1];
    if (c === "\\" && (next === "*" || next === "\\")) {
      out += c + next;
      i++;
    } else if (c === "\\") out += "\\\\";
    else out += c === '"' ? '\\"' : c;
  }
  return `"${out}"`;
}

/** Writes one pattern, quoted when a bare word would not read back as it is. */
function formatPattern(pattern: string, inList: boolean): string {
  const bare = inList
    ? !/[\s,\]"]/.test(pattern)
    : !/[\s"]/.test(pattern) && !/^[![]/.test(pattern);
  return bare && pattern ? pattern : quote(pattern);
}

/**
 * Writes terms in the `query=` grammar of the issue events route: `!` for a negated term, a
 * value with whitespace or a quote double-quoted, a list as `[a,b]`. Keys never hold whitespace,
 * quotes, `!` or `*`, so a term always round-trips through `parseEventTerms`.
 */
export function formatEventTerms(terms: readonly EventTerm[]): string {
  return terms
    .map(({ key, value, negate }) => {
      const text =
        typeof value === "string"
          ? formatPattern(value, false)
          : `[${value.map((v) => formatPattern(v, true)).join(",")}]`;
      return `${negate ? "!" : ""}${key}:${text}`;
    })
    .join(" ");
}

class Unsupported extends Error {}

/**
 * Reads what `formatEventTerms` writes, with the same grammar and limits as the server
 * (`parseEventFilter` in core). Anything the server would reject (free text, a bad key, empties,
 * malformed lists or quotes, limits exceeded) gives `undefined`, so a hand-edited URL falls back
 * to no filter instead of a 400.
 */
export function parseEventTerms(text: string): EventTerm[] | undefined {
  try {
    return readTerms(text);
  } catch (error) {
    if (error instanceof Unsupported) return undefined;
    throw error;
  }
}

function readTerms(text: string): EventTerm[] {
  const fail = (): never => {
    throw new Unsupported();
  };
  const space = (c: string | undefined) => c !== undefined && /\s/.test(c);
  const terms: EventTerm[] = [];
  let i = 0;
  const quoted = (): string => {
    let out = "";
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
    return fail();
  };
  const bare = (stop: string): string => {
    let out = "";
    while (i < text.length) {
      const c = text[i] as string;
      if (space(c) || stop.includes(c)) break;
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
  const pattern = (value: string): string =>
    !value || value.length > MAX_EVENT_PATTERN_LENGTH ? fail() : value;
  while (i < text.length) {
    if (space(text[i])) {
      i++;
      continue;
    }
    const negate = text[i] === "!";
    if (negate) i++;
    let keyEnd = i;
    while (keyEnd < text.length && !space(text[keyEnd])) keyEnd++;
    const colon = text.indexOf(":", i);
    if (colon < 0 || colon > keyEnd) fail();
    const key = text.slice(i, colon);
    if (!key || /^!|[*"]/.test(key)) fail();
    i = colon + 1;
    // `key:!value` negates as `!key:value` does (one `!`, on either side).
    const valueNegate = text[i] === "!";
    if (valueNegate) {
      if (negate) fail();
      i++;
    }
    let value: string | string[];
    if (text[i] === "[") {
      const items: string[] = [];
      i++;
      for (;;) {
        while (space(text[i])) i++;
        if (i >= text.length) fail();
        items.push(pattern(text[i] === '"' ? quoted() : bare(",]")));
        if (items.length > MAX_EVENT_LIST_ITEMS) fail();
        while (space(text[i])) i++;
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] !== "]") fail();
        i++;
        break;
      }
      value = [...new Set(items)];
    } else if (text[i] === '"') {
      value = pattern(quoted());
    } else {
      value = pattern(bare(""));
      if (value.startsWith("!") || value.includes('"')) fail();
    }
    if (i < text.length && !space(text[i])) fail();
    terms.push({
      key,
      value,
      ...(negate || valueNegate ? { negate: true } : {}),
    });
    if (terms.length > MAX_EVENT_TERMS) fail();
  }
  return terms;
}

export interface IssueEventsSearch extends EventsSearch {
  event?: string;
  q?: string;
}

/**
 * URL state of the issue page: the selected event and the filters of its events list. `range` and
 * `q` never clash with `event`; defaults and malformed values are dropped, and `q` is rewritten
 * in its canonical form.
 */
export function validateIssueEventsSearch(
  search: Record<string, unknown>,
): IssueEventsSearch {
  const event =
    typeof search.event === "string" && search.event ? search.event : undefined;
  const terms =
    typeof search.q === "string" ? parseEventTerms(search.q) : undefined;
  const q = terms?.length ? formatEventTerms(terms) : undefined;
  return {
    ...(event ? { event } : {}),
    ...validateEventsSearch(search),
    ...(q ? { q } : {}),
  };
}

/** `search` with `term` added; a term on the same key and sign is replaced (two values would match nothing). */
export function withEventTerm(
  search: IssueEventsSearch,
  term: EventTerm,
): IssueEventsSearch {
  const current = (search.q ? parseEventTerms(search.q) : undefined) ?? [];
  const next = [
    ...current.filter((t) => t.key !== term.key || !t.negate !== !term.negate),
    term,
  ];
  const q = formatEventTerms(next);
  // A term the server would reject (a wildcard, say) leaves the filters as they were.
  return validateIssueEventsSearch({
    ...search,
    q: parseEventTerms(q) ? q : search.q,
  });
}

/** The search with one filter term removed (the facets panel toggles a value off this way). */
export function withoutEventTerm(
  search: IssueEventsSearch,
  term: EventTerm,
): IssueEventsSearch {
  const current = (search.q ? parseEventTerms(search.q) : undefined) ?? [];
  const next = current.filter((t) => !sameEventTerm(t, term));
  return validateIssueEventsSearch({
    ...search,
    q: next.length ? formatEventTerms(next) : undefined,
  });
}

/**
 * Search params are plain strings. TanStack's default parser JSON-decodes values, which would
 * turn an all-digit event id into a lossy number; ours never does.
 */
export function parseSearch(search: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(search));
}

export function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search))
    if (value !== undefined && value !== null && value !== "")
      params.set(key, String(value));
  const text = params.toString();
  return text ? `?${text}` : "";
}
