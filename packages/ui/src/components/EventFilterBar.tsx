import { createMemo, createSignal, For, Show } from "solid-js";
import type { Tag } from "../api/schemas";
import {
  EVENT_RANGES,
  type EventRange,
  type EventTerm,
  escapeEventValue,
  formatEventTerms,
  MAX_EVENT_TERMS,
  parseEventTerms,
} from "../lib/search";

/** Event fields the server filters on besides tags. */
const FIELD_KEYS = ["environment", "release", "level"];

/**
 * The filters of an issue's events list: a period, and `key:value` terms (ANDed) shown as
 * removable chips. Keys and suggested values come from the issue's tag facets; any value can also
 * be typed.
 */
export function EventFilterBar(props: {
  range: Exclude<EventRange, "all"> | undefined;
  terms: readonly EventTerm[];
  /** The issue's tag facets, when the store serves them. */
  tags: readonly Tag[] | undefined;
  onRange: (range: string) => void;
  onAdd: (term: EventTerm) => void;
  onRemove: (term: EventTerm) => void;
  onClear: () => void;
}) {
  const [key, setKey] = createSignal("");
  const [value, setValue] = createSignal("");
  const [exclude, setExclude] = createSignal(false);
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
    const text = value().trim();
    if (!key() || !text) {
      setProblem("Pick a key and give a value.");
      return;
    }
    // The value is read as the query grammar does: `*` wildcards, `[a,b]` lists, quotes. Plain text
    // with spaces is quoted for the user. Say here what the server would reject.
    const written = /^[["]/.test(text) || !/\s/.test(text) ? text : `"${text}"`;
    const parsed = parseEventTerms(
      `${exclude() ? "!" : ""}${key()}:${written}`,
    );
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
    <div class="event-filters">
      <label class="sort">
        Period
        <select
          aria-label="Period"
          value={props.range ?? "all"}
          onChange={(e) => props.onRange(e.currentTarget.value)}
        >
          <For each={EVENT_RANGES}>
            {(r) => <option value={r}>{r === "all" ? "All time" : r}</option>}
          </For>
        </select>
      </label>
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
        <label class="small">
          <input
            type="checkbox"
            aria-label="Exclude matching events"
            checked={exclude()}
            onChange={(e) => setExclude(e.currentTarget.checked)}
          />{" "}
          Not
        </label>
        <input
          aria-label="Filter value"
          placeholder="value, 1.*, or [a,b]"
          title="Use * as a wildcard and [a,b] for any of; \* is a literal star."
          list="event-filter-values"
          autocomplete="off"
          value={value()}
          onInput={(e) => setValue(e.currentTarget.value)}
        />
        <datalist id="event-filter-values">
          <For each={suggestions()}>
            {(v) => <option value={escapeEventValue(v.value)} />}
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
                  class="link"
                  aria-label={`Remove filter ${formatEventTerms([term])}`}
                  onClick={() => props.onRemove(term)}
                >
                  ×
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
