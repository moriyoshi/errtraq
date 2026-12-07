import { createEffect, createSignal, For, on, Show } from "solid-js";
import {
  EVENT_RANGES,
  type EventRange,
  type EventsSearch,
  rangeStart,
  type TimeRange,
} from "../lib/search";
import { instantOfZonedInput, zonedInputValue } from "../lib/time";
import { timeZone } from "../lib/time-settings";
import { DateRangePicker } from "./DateRangePicker";
import { DateTimeField } from "./DateTimeField";

/**
 * Absolute bounds, entered as wall times in the chosen display time zone and kept as ISO 8601
 * UTC. Either bound may stay empty (open-ended). Nothing applies until the user says so, so a
 * half-typed date never refetches the list. While a preset is in force the fields show the span
 * it covered when picked (now minus the period, to now), for reference.
 */
function TimeRangeFilter(props: {
  /** Names the pair, such as "Last seen", for assistive technology. */
  legend: string;
  start: string | undefined;
  end: string | undefined;
  /** The preset in force, if any; its span fills the fields. */
  range: Exclude<EventRange, "all"> | undefined;
  onApply: (range: TimeRange) => void;
}) {
  const [from, setFrom] = createSignal("");
  const [to, setTo] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  // What the fields were filled with for a preset: Apply on them unchanged keeps the preset.
  let shown = { from: "", to: "" };
  // The fields follow the applied range or preset and the zone (a zone change re-renders the
  // same instants).
  createEffect(
    on(
      [() => props.start, () => props.end, () => props.range, timeZone],
      ([start, end, range, zone]) => {
        if (start === undefined && end === undefined && range) {
          const now = new Date();
          shown = {
            from: zonedInputValue(rangeStart(range, now), zone),
            to: zonedInputValue(now.toISOString(), zone),
          };
        } else
          shown = {
            from: zonedInputValue(start, zone),
            to: zonedInputValue(end, zone),
          };
        setFrom(shown.from);
        setTo(shown.to);
        setProblem(null);
      },
    ),
  );
  const apply = () => {
    // The fields as filled for the preset in force (or empty for all time): the preset stays.
    if (!active() && from() === shown.from && to() === shown.to) return;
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
      classList={{ active: active() }}
      aria-label={props.legend}
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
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

/** The selector's value while an absolute range is in force: no preset is. */
const ABSOLUTE = "";

/**
 * A list's time window, the same on every page: a preset selector (a period ending now, or all
 * time) and, always beside it, the absolute range (From / To fields, the range calendar, Apply).
 * Exactly one of the two is in force, and it is the marked one (an accent border; the selector
 * reads "Custom" while a range is). Picking a preset drops any absolute range from the URL
 * (`range` replaces `start` / `end`) and fills the From / To fields with the span it covers at
 * pick time. Applying an absolute range drops the preset; Apply on the fields as filled does
 * nothing, so a stray click keeps the preset, which goes on meaning "ending now".
 */
export function PeriodFilter(props: {
  label: string;
  period: EventsSearch;
  onChange: (period: EventsSearch) => void;
  /** The smaller size, for filter bars. */
  compact?: boolean;
}) {
  const absolute = () =>
    props.period.start !== undefined || props.period.end !== undefined;
  const value = () =>
    absolute() ? ABSOLUTE : ((props.period.range ?? "all") as EventRange);
  return (
    <div class="period-filter" classList={{ compact: props.compact }}>
      <label class="sort period-preset" classList={{ active: !absolute() }}>
        {props.label}
        <select
          aria-label={props.label}
          value={value()}
          onChange={(e) => {
            const next = e.currentTarget.value as EventRange;
            props.onChange(next === "all" ? {} : { range: next });
          }}
        >
          <option value={ABSOLUTE} hidden disabled>
            Custom
          </option>
          <For each={EVENT_RANGES}>
            {(r) => <option value={r}>{r === "all" ? "All time" : r}</option>}
          </For>
        </select>
      </label>
      <TimeRangeFilter
        legend={props.label}
        start={props.period.start}
        end={props.period.end}
        range={absolute() ? undefined : props.period.range}
        onApply={(range) => props.onChange(range)}
      />
    </div>
  );
}
