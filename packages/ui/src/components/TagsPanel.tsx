import { For, Show } from "solid-js";
import type { Tag } from "../api/schemas";
import { escapeEventValue } from "../lib/search";
import { percent, percentLabel } from "../lib/series";

/** Each key's top values as proportion bars with counts. */
export function TagsPanel(props: {
  tags: readonly Tag[];
  /** Clicking a value filters the issue's events by it, or drops that filter when active. */
  onFilter?: (term: { key: string; value: string }) => void;
  /** The filters on the events list, shown as pressed values here. */
  active?: readonly {
    key: string;
    value: string | readonly string[];
    negate?: boolean;
  }[];
}) {
  // Callers pass a value already escaped with `escapeEventValue` (a facet value is a literal).
  const isActive = (key: string, value: string) =>
    (props.active ?? []).some(
      (t) => t.key === key && !t.negate && t.value === value,
    );
  // The events list sits below the event details, often out of view: say a filter took effect.
  const showEvents = () =>
    document
      .getElementById("events")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  return (
    <section
      class="panel tags-panel"
      aria-label="Facets"
      data-testid="tags-panel"
    >
      <header class="panel-head">
        <h3>Facets</h3>
        <Show when={props.active?.length}>
          {(count) => (
            <button
              type="button"
              class="link small facet-status"
              onClick={showEvents}
            >
              {count()} {count() === 1 ? "filter" : "filters"} on the events
              list ↓
            </button>
          )}
        </Show>
      </header>
      <div class="panel-body">
        <Show
          when={props.tags.length}
          fallback={<p class="muted small">No tags counted yet.</p>}
        >
          <For each={props.tags}>
            {(tag) => (
              <div class="tag-group">
                <h4>
                  {tag.name}{" "}
                  <span class="muted small">
                    {tag.totalValues} events
                    <Show when={tag.uniqueValues !== undefined}>
                      , {tag.uniqueValues} values
                    </Show>
                  </span>
                </h4>
                <ul class="tag-values">
                  <For each={tag.topValues}>
                    {(value) => (
                      <li>
                        <div class="tag-row">
                          <Show
                            when={props.onFilter}
                            fallback={
                              <span
                                class="tag-value ellipsis"
                                title={value.value}
                              >
                                {value.value}
                              </span>
                            }
                          >
                            {(onFilter) => (
                              <button
                                type="button"
                                class="link tag-value ellipsis"
                                classList={{
                                  active: isActive(
                                    tag.key,
                                    escapeEventValue(value.value),
                                  ),
                                }}
                                aria-pressed={isActive(
                                  tag.key,
                                  escapeEventValue(value.value),
                                )}
                                title={
                                  isActive(
                                    tag.key,
                                    escapeEventValue(value.value),
                                  )
                                    ? `Stop filtering events by ${tag.key}:${value.value}`
                                    : `Filter events by ${tag.key}:${value.value}`
                                }
                                onClick={() =>
                                  onFilter()({
                                    key: tag.key,
                                    value: escapeEventValue(value.value),
                                  })
                                }
                              >
                                {value.value}
                              </button>
                            )}
                          </Show>
                          <span class="tag-count">
                            {value.count}{" "}
                            <span class="muted">
                              ({percentLabel(value.count, tag.totalValues)})
                            </span>
                          </span>
                        </div>
                        <div class="tag-bar" aria-hidden="true">
                          <span
                            style={{
                              width: `${percent(value.count, tag.totalValues)}%`,
                            }}
                          />
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            )}
          </For>
        </Show>
      </div>
    </section>
  );
}
