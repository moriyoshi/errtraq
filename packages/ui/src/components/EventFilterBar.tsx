import { createMemo, createSignal, For, Show } from "solid-js";
import type { Tag } from "../api/schemas";
import {
  type EventsSearch,
  type EventTerm,
  formatEventTerms,
  formatEventValue,
  MAX_EVENT_TERMS,
  parseEventTerms,
} from "../lib/search";
import { Icon } from "./Icons";
import { PeriodFilter } from "./PeriodFilter";

/** Event fields the server filters on besides tags. */
const FIELD_KEYS = ["environment", "release", "level"];

/**
 * The filters of an issue's events list: a period or an absolute range, and `key:value` terms (ANDed) shown as
 * removable chips. Keys and suggested values come from the issue's tag facets; any value can also
 * be typed.
 */
export function EventFilterBar(props: {
  /** The list's window: a period ending now, or absolute bounds. */
  period: EventsSearch;
  terms: readonly EventTerm[];
  /** The issue's tag facets, when the store serves them. */
  tags: readonly Tag[] | undefined;
  onPeriod: (period: EventsSearch) => void;
  onAdd: (term: EventTerm) => void;
  onRemove: (term: EventTerm) => void;
  onClear: () => void;
}) {
  const [key, setKey] = createSignal("");
  const [value, setValue] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  const keys = createMemo(() => {
    const fromTags = (props.tags ?? []).map((t) => t.key);
    return [...new Set([...FIELD_KEYS, ...fromTags])];
  });
  const label = (k: string) => props.tags?.find((t) => t.key === k)?.name ?? k;
  const suggestions = () =>
    props.tags?.find((t) => t.key === key())?.topValues ?? [];
  const full = () => props.terms.length >= MAX_EVENT_TERMS;
  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    // The value is read as the query grammar reads `key:value`: a leading `!` excludes what
    // matches, `*` wildcards, `[a,b]` lists, quotes. Plain text with spaces is quoted for the
    // user. Say here what the server would reject.
    const text = value().trim();
    const negate = text.startsWith("!");
    const body = negate ? text.slice(1).trimStart() : text;
    if (!key() || !body) {
      setProblem("Pick a key and give a value.");
      return;
    }
    const written = /^[["]/.test(body) || !/\s/.test(body) ? body : `"${body}"`;
    const parsed = parseEventTerms(`${key()}:${negate ? "!" : ""}${written}`);
    const term = parsed?.length === 1 ? parsed[0] : undefined;
    if (!term) {
      setProblem("That value cannot be used in a filter.");
      return;
    }
    setProblem(null);
    props.onAdd(term);
    setValue("");
  };
  return (
    <div class="event-filters compact">
      <PeriodFilter
        label="Period"
        period={props.period}
        onChange={props.onPeriod}
        compact
      />
      <form class="event-filter-add" onSubmit={submit}>
        <select
          aria-label="Filter key"
          value={key()}
          onChange={(e) => setKey(e.currentTarget.value)}
        >
          <option value="">Filter by…</option>
          <For each={keys()}>
            {(k) => <option value={k}>{label(k)}</option>}
          </For>
        </select>
        <input
          aria-label="Filter value"
          placeholder="value, 1.*, [a,b] or !value"
          title={
            'Use * as a wildcard, [a,b] for any of and a leading ! to exclude what matches. \\* is a literal star; quote a value that starts with ! ("!x").'
          }
          list="event-filter-values"
          autocomplete="off"
          value={value()}
          onInput={(e) => setValue(e.currentTarget.value)}
        />
        <datalist id="event-filter-values">
          <For each={suggestions()}>
            {(v) => <option value={formatEventValue(v.value)} />}
          </For>
        </datalist>
        <button type="submit" disabled={full()}>
          Add filter
        </button>
      </form>
      <Show when={problem()}>
        <span class="small error" role="alert">
          {problem()}
        </span>
      </Show>
      <Show when={props.terms.length > 0}>
        <ul class="filter-chips" aria-label="Active filters">
          <For each={props.terms}>
            {(term) => (
              <li class="filter-chip">
                <span class="mono">{formatEventTerms([term])}</span>
                <button
                  type="button"
                  class="chip-remove"
                  aria-label={`Remove filter ${formatEventTerms([term])}`}
                  onClick={() => props.onRemove(term)}
                >
                  <Icon name="close" />
                </button>
              </li>
            )}
          </For>
        </ul>
        <button type="button" class="link" onClick={props.onClear}>
          Clear
        </button>
      </Show>
    </div>
  );
}
