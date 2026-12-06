import { createEffect, createSignal, For, on, Show } from "solid-js";
import {
  EVENT_RANGES,
  type EventRange,
  type EventsSearch,
  type TimeRange,
} from "../lib/search";
import { instantOfZonedInput, zonedInputValue } from "../lib/time";
import { timeZone } from "../lib/time-settings";
import { DateRangePicker } from "./DateRangePicker";
import { DateTimeField } from "./DateTimeField";

/**
 * Absolute bounds, entered as wall times in the chosen display time zone and kept as ISO 8601
 * UTC. Either bound may stay empty (open-ended). Nothing applies until the user says so, so a
 * half-typed date never refetches the list.
 */
export function TimeRangeFilter(props: {
  /** Names the pair, such as "Last seen"; shown when `titled`, else for assistive technology only. */
  legend: string;
  titled?: boolean;
  start: string | undefined;
  end: string | undefined;
  onApply: (range: TimeRange) => void;
}) {
  const [from, setFrom] = createSignal("");
  const [to, setTo] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  // The fields follow the applied range and the zone (a zone change re-renders the same instants).
  createEffect(
    on([() => props.start, () => props.end, timeZone], ([start, end, zone]) => {
      setFrom(zonedInputValue(start, zone));
      setTo(zonedInputValue(end, zone));
      setProblem(null);
    }),
  );
  const apply = () => {
    const start = from() ? instantOfZonedInput(from(), timeZone()) : undefined;
    const end = to() ? instantOfZonedInput(to(), timeZone()) : undefined;
    if ((from() && !start) || (to() && !end)) {
      setProblem("Give a full date and time.");
      return;
    }
    if (start && end && start >= end) {
      setProblem("The start must be before the end.");
      return;
    }
    setProblem(null);
    props.onApply({ ...(start ? { start } : {}), ...(end ? { end } : {}) });
  };
  const now = () => zonedInputValue(new Date().toISOString(), timeZone());
  const active = () => props.start !== undefined || props.end !== undefined;
  return (
    <form
      class="time-range"
      aria-label={props.legend}
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <Show when={props.titled}>
        <span class="time-range-legend">{props.legend}</span>
      </Show>
      <div class="time-range-field">
        <span>From</span>
        <DateTimeField
          aria-label={`${props.legend} from`}
          value={from()}
          onInput={setFrom}
          now={now}
          calendar={false}
        />
      </div>
      <div class="time-range-field">
        <span>To</span>
        {/* A picked day ends at 23:59 here, so "to that day" takes the whole day in. */}
        <DateTimeField
          aria-label={`${props.legend} to`}
          value={to()}
          onInput={setTo}
          now={now}
          defaultTime={{ hour: 23, minute: 59 }}
          calendar={false}
        />
      </div>
      {/* One calendar for the pair: it fills both fields and applies, the same way Apply does. */}
      <DateRangePicker
        label={props.legend}
        start={from()}
        end={to()}
        now={now}
        zone={timeZone()}
        onApply={(start, end) => {
          setFrom(start);
          setTo(end);
          apply();
        }}
      />
      <span
        class="muted small"
        title="Times are read in the time zone chosen in the header"
      >
        {timeZone()}
      </span>
      <button type="submit">Apply</button>
      <Show when={active()}>
        <button type="button" class="link" onClick={() => props.onApply({})}>
          Clear
        </button>
      </Show>
      <Show when={problem()}>
        <span class="small error" role="alert">
          {problem()}
        </span>
      </Show>
    </form>
  );
}

const CUSTOM = "custom";

/**
 * A list's window: a period ending now (`1h` to `30d`, or all time) or, under "Custom range", an
 * absolute range. The two never apply together.
 */
export function PeriodFilter(props: {
  label: string;
  period: EventsSearch;
  onChange: (period: EventsSearch) => void;
}) {
  const absolute = () =>
    props.period.start !== undefined || props.period.end !== undefined;
  // "Custom range" stays open after it is picked, before any bound is applied.
  const [custom, setCustom] = createSignal(absolute());
  createEffect(() => {
    if (absolute()) setCustom(true);
  });
  const value = () =>
    custom() ? CUSTOM : ((props.period.range ?? "all") as EventRange);
  return (
    <div class="period-filter">
      <label class="sort">
        {props.label}
        <select
          aria-label={props.label}
          value={value()}
          onChange={(e) => {
            const next = e.currentTarget.value;
            if (next === CUSTOM) {
              setCustom(true);
              return;
            }
            setCustom(false);
            props.onChange(
              next === "all"
                ? {}
                : { range: next as Exclude<EventRange, "all"> },
            );
          }}
        >
          <For each={EVENT_RANGES}>
            {(r) => <option value={r}>{r === "all" ? "All time" : r}</option>}
          </For>
          <option value={CUSTOM}>Custom range…</option>
        </select>
      </label>
      <Show when={custom()}>
        <TimeRangeFilter
          legend={props.label}
          start={props.period.start}
          end={props.period.end}
          onApply={(range) => props.onChange(range)}
        />
      </Show>
    </div>
  );
}
