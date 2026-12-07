import { createEffect, createSignal, For, on, Show } from "solid-js";
import {
  EVENT_RANGES,
  type EventRange,
  type EventsSearch,
  rangeStart,
} from "../lib/search";
import { instantOfZonedInput, zonedInputValue } from "../lib/time";
import { timeZone } from "../lib/time-settings";
import { DateRangePicker } from "./DateRangePicker";
import { DateTimeField } from "./DateTimeField";

/** The selector's value while an absolute range is in force (or being entered): no preset is. */
const CUSTOM = "custom";

/**
 * A list's time window, the same on every page: one selector (All time, a period ending now, or
 * Custom) and, beside it, the From / To fields with the range calendar. Exactly one is in force,
 * and it is the marked one (an accent border).
 *
 * - A preset replaces any absolute range in the URL (`range` instead of `start` / `end`) and fills
 *   the fields with the span it covers at pick time, for reference; the list keeps meaning
 *   "ending now".
 * - Custom turns the span in the fields into an absolute range; from All time (empty fields) it
 *   only moves focus to From and waits for a date.
 * - All time lifts the filter.
 * - Fields wall times in the chosen display zone, kept as ISO 8601 UTC; either may stay empty
 *   (open-ended). An edit applies on Enter, when focus leaves the pair, or from the calendar, so
 *   a half-typed date never refetches the list; fields left as filled apply nothing.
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
  // Custom picked with nothing to apply yet (from All time): the selector holds it until a range
  // is applied or another option is picked.
  const [entering, setEntering] = createSignal(false);
  const custom = () => absolute() || entering();
  const value = () => (custom() ? CUSTOM : (props.period.range ?? "all"));

  const [from, setFrom] = createSignal("");
  const [to, setTo] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  // What the fields were last filled with: committing them unchanged applies nothing.
  let shown = { from: "", to: "" };
  let fromField: HTMLDivElement | undefined;
  // The fields follow the applied range or preset and the zone (a zone change re-renders the same
  // instants).
  createEffect(
    on(
      [
        () => props.period.start,
        () => props.period.end,
        () => props.period.range,
        timeZone,
      ],
      ([start, end, range, zone]) => {
        if (start === undefined && end === undefined && range) {
          const now = new Date();
          // To is now rounded up to the minute the fields can say, so Custom keeps the events
          // received earlier in the current minute.
          const end = new Date(Math.ceil(now.getTime() / 60_000) * 60_000);
          shown = {
            from: zonedInputValue(rangeStart(range, now), zone),
            to: zonedInputValue(end.toISOString(), zone),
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
  // Leaving Custom for a preset or All time ends an entry in progress.
  createEffect(
    on(
      () => props.period.range,
      () => setEntering(false),
      { defer: true },
    ),
  );

  /** Apply the fields as an absolute range; `force` applies them even unchanged (Custom). */
  const commit = (force = false) => {
    if (!force && from() === shown.from && to() === shown.to) return;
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
    // Both fields emptied: nothing is left to filter by, which is All time.
    if (!start && !end) {
      if (absolute()) props.onChange({});
      return;
    }
    setEntering(false);
    props.onChange({ ...(start ? { start } : {}), ...(end ? { end } : {}) });
  };

  const pick = (next: string) => {
    setProblem(null);
    if (next === CUSTOM) {
      // A preset's span is in the fields: it becomes the range. With nothing there, wait for one.
      if (from() || to()) commit(true);
      else {
        setEntering(true);
        fromField?.querySelector("input")?.focus();
      }
      return;
    }
    setEntering(false);
    props.onChange(
      next === "all" ? {} : { range: next as Exclude<EventRange, "all"> },
    );
  };

  const now = () => zonedInputValue(new Date().toISOString(), timeZone());
  return (
    <div class="period-filter" classList={{ compact: props.compact }}>
      <label class="sort period-preset" classList={{ active: !custom() }}>
        {props.label}
        <select
          aria-label={props.label}
          value={value()}
          onChange={(e) => pick(e.currentTarget.value)}
        >
          <For each={EVENT_RANGES}>
            {(r) => <option value={r}>{r === "all" ? "All time" : r}</option>}
          </For>
          <option value={CUSTOM}>Custom</option>
        </select>
      </label>
      <form
        class="time-range"
        classList={{ active: custom() }}
        aria-label={props.label}
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
        onKeyDown={(e) => {
          // No submit button, so Enter in a field does not submit the form by itself.
          if (
            e.key === "Enter" &&
            e.target instanceof HTMLInputElement &&
            !e.target.closest(".drp")
          ) {
            e.preventDefault();
            commit();
          }
        }}
        onFocusOut={(e) => {
          // The calendar applies (or cancels) through its own buttons; focus moving about inside
          // it, or out of it to nowhere, is not the fields being left.
          if (e.target instanceof Element && e.target.closest(".drp")) return;
          const next = e.relatedTarget;
          if (!(next instanceof Node && e.currentTarget.contains(next)))
            commit();
        }}
      >
        <div class="time-range-field" ref={fromField}>
          <span>From</span>
          <DateTimeField
            aria-label={`${props.label} from`}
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
            aria-label={`${props.label} to`}
            value={to()}
            onInput={setTo}
            now={now}
            defaultTime={{ hour: 23, minute: 59 }}
            calendar={false}
          />
        </div>
        {/* One calendar for the pair: it fills both fields and applies them. */}
        <DateRangePicker
          label={props.label}
          start={from()}
          end={to()}
          now={now}
          zone={timeZone()}
          onApply={(start, end) => {
            setFrom(start);
            setTo(end);
            commit(true);
          }}
        />
        <span
          class="muted small"
          title="Times are read in the time zone chosen in the header"
        >
          {timeZone()}
        </span>
        <Show when={problem()}>
          <span class="small error" role="alert">
            {problem()}
          </span>
        </Show>
      </form>
    </div>
  );
}
