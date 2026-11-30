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
  };
}

/** Time ranges of the project Events tab; `all` (the default) sends no `statsPeriod`. */
export const EVENT_RANGES = ["1h", "24h", "7d", "14d", "30d", "all"] as const;
export type EventRange = (typeof EVENT_RANGES)[number];

export interface EventsSearch {
  range?: Exclude<EventRange, "all">;
}

/** An unknown range falls back to `all`, which is omitted from the URL. */
export function validateEventsSearch(
  search: Record<string, unknown>,
): EventsSearch {
  const range = EVENT_RANGES.find((r) => r === search.range);
  return range && range !== "all" ? { range } : {};
}

/** One active filter on an issue's events: `key:value`, matched exactly by the server. */
export interface EventTerm {
  key: string;
  value: string;
}

/** The server's cap on terms in one query. */
export const MAX_EVENT_TERMS = 10;

/**
 * Writes terms in the `query=` grammar of the issue events route: a value with whitespace is
 * double-quoted. Keys never hold whitespace, quotes, `!` or `*`, so a term always round-trips.
 */
export function formatEventTerms(terms: readonly EventTerm[]): string {
  return terms
    .map(
      ({ key, value }) => `${key}:${/\s/.test(value) ? `"${value}"` : value}`,
    )
    .join(" ");
}

/** A term value meaning "the key is present with any value" (`browser.name:*`). */
export const ANY_VALUE = "*";

/**
 * Reads what `formatEventTerms` writes. Anything the server would reject (free text, negation,
 * partial wildcards, lists, empties, quotes inside a quoted value, more than ten terms) gives
 * `undefined`, so a hand-edited URL falls back to no filter instead of a 400. A bare unquoted `*`
 * as the whole value is the one wildcard both sides accept.
 */
export function parseEventTerms(text: string): EventTerm[] | undefined {
  const terms: EventTerm[] = [];
  const re =
    /\s*([^\s:"!*[]+):(?:"([^"*]*)"|(\*)|([^\s"!*[][^\s"*]*))(?=\s|$)/y;
  let at = 0;
  while (at < text.length) {
    if (/^\s*$/.test(text.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) return undefined;
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    if (!value) return undefined;
    terms.push({ key: m[1] ?? "", value });
    if (terms.length > MAX_EVENT_TERMS) return undefined;
    at = re.lastIndex;
  }
  return terms;
}

export interface IssueEventsSearch {
  event?: string;
  range?: Exclude<EventRange, "all">;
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

/** `search` with `term` added; a term on the same key is replaced (two values would match nothing). */
export function withEventTerm(
  search: IssueEventsSearch,
  term: EventTerm,
): IssueEventsSearch {
  const current = (search.q ? parseEventTerms(search.q) : undefined) ?? [];
  const next = [...current.filter((t) => t.key !== term.key), term];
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
  const next = current.filter(
    (t) => t.key !== term.key || t.value !== term.value,
  );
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
