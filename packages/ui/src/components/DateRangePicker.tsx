import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  addMonths,
  type CalendarDate,
  compareDates,
  dayName,
  gridKeyTarget,
  isValidDate,
  joinValue,
  MONTHS,
  monthGrid,
  sameDate,
  splitValue,
  type TimeOfDay,
  WEEKDAYS,
  type Weekday,
  weekdayOrder,
} from "../lib/calendar";
import {
  type DayRange,
  inRange,
  type MonthView,
  pickDay,
  previewRange,
  rangeDayName,
  rangeRole,
  rangeSummary,
  viewFollowing,
  visibleMonths,
} from "../lib/range";
import { Icon } from "./Icons";
import { placePopover } from "./popover";
import { TimeOfDayInput } from "./TimeOfDayInput";

/** Monday first, as ISO 8601 and most of the world. */
const FIRST_WEEKDAY: Weekday = 1;
const START_TIME: TimeOfDay = { hour: 0, minute: 0 };
const END_TIME: TimeOfDay = { hour: 23, minute: 59 };
/** Two months side by side need this much window; below it the picker shows one. */
const WIDE = "(min-width: 40rem)";
const FALLBACK: CalendarDate = { year: 2000, month: 1, day: 1 };

/**
 * A calendar button and a popover to pick a whole range in one go: two months side by side (one
 * on a phone), a click on a start day and one on an end day, and the times of day below. Values
 * are what a `datetime-local` input holds, `YYYY-MM-DDTHH:mm`. Nothing reaches the caller until
 * Apply; Cancel and Escape drop the draft. The popover follows the WAI-ARIA date picker dialog
 * pattern, with the range's days named and announced.
 */
export function DateRangePicker(props: {
  /** Names the range, such as "Last seen"; the button and dialog names derive from it. */
  label: string;
  /** The current bounds as values; empty or incomplete ones start the picker empty. */
  start: string;
  end: string;
  /** The current wall time in the caller's zone, as a value; marks today. */
  now: () => string;
  /** The zone the times are in, said in the popover. */
  zone?: string;
  /** Apply: both bounds as values, or both empty when the range was cleared. */
  onApply: (start: string, end: string) => void;
}) {
  const id = createUniqueId();
  const dialogId = `drp-dialog-${id}`;
  const [open, setOpen] = createSignal(false);
  const [range, setRange] = createSignal<DayRange>({});
  const [startTime, setStartTime] = createSignal<TimeOfDay>(START_TIME);
  const [endTime, setEndTime] = createSignal<TimeOfDay>(END_TIME);
  // The day the keyboard is on, and the month on the left of the view.
  const [cursor, setCursor] = createSignal<CalendarDate>(FALLBACK);
  const [view, setView] = createSignal<MonthView>({ year: 2000, month: 1 });
  // The day the pointer or the keyboard is on, for the preview of the span.
  const [hover, setHover] = createSignal<CalendarDate | undefined>();
  const [said, setSaid] = createSignal("");
  const [wide, setWide] = createSignal(true);
  let root: HTMLDivElement | undefined;
  let toggle: HTMLButtonElement | undefined;
  let popover: HTMLDivElement | undefined;

  const count = (): 1 | 2 => (wide() ? 2 : 1);
  const today = () => splitValue(props.now())?.date;
  const months = () => visibleMonths(view(), count());
  const headers = () => weekdayOrder(FIRST_WEEKDAY);
  const span = () => previewRange(range(), hover());
  const ordered = () => {
    const r = range();
    return !(
      r.start &&
      r.end &&
      sameDate(r.start, r.end) &&
      endTime().hour * 60 + endTime().minute <=
        startTime().hour * 60 + startTime().minute
    );
  };
  // What stands in the way of Apply: an end still to pick (the summary says so), or a one-day range
  // that ends first.
  const incomplete = () => !!range().start && !range().end;
  const problem = () =>
    ordered() ? null : "The start must be before the end.";

  const keepOnShow = (date: CalendarDate) =>
    setView(viewFollowing(untrack(view), date, count()));
  createEffect(() => {
    if (!open()) return;
    keepOnShow(cursor());
  });
  createEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia(WIDE);
    const sync = () => setWide(query.matches);
    sync();
    query.addEventListener("change", sync);
    onCleanup(() => query.removeEventListener("change", sync));
  });

  const openPopover = () => {
    const from = splitValue(props.start);
    const to = splitValue(props.end);
    setRange(
      from
        ? to && compareDates(to.date, from.date) >= 0
          ? { start: from.date, end: to.date }
          : { start: from.date }
        : {},
    );
    setStartTime(from?.time ?? START_TIME);
    setEndTime(to?.time ?? END_TIME);
    const now = today();
    const anchor = from?.date ?? now ?? FALLBACK;
    const start = isValidDate(anchor) ? anchor : FALLBACK;
    setCursor(start);
    // With nothing chosen, the month before today leads, so today's month sits on the right.
    const lead = from || !now || count() === 1 ? start : addMonths(start, -1);
    setView({ year: lead.year, month: lead.month });
    setHover(undefined);
    setSaid("");
    setOpen(true);
    queueMicrotask(() => {
      place();
      focusCursor();
      // On a phone the popover can hang below the fold: bring all of it into view.
      popover?.scrollIntoView({ block: "nearest" });
    });
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    setHover(undefined);
    if (refocus) toggle?.focus();
  };
  const focusCursor = () =>
    popover
      ?.querySelector<HTMLElement>('[role="gridcell"] button[tabindex="0"]')
      ?.focus();
  const place = () => {
    if (popover && root) placePopover(popover, root);
  };

  // Closes on a press elsewhere and when focus moves on by keyboard.
  const outside = (e: Event) => {
    if (root && !root.contains(e.target as Node)) close(false);
  };
  createEffect(() => {
    if (!open()) return;
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
    });
  });
  // The popover's width changes with the months on show.
  createEffect(() => {
    count();
    if (open()) queueMicrotask(place);
  });

  const shiftMonths = (by: number) => {
    const next = addMonths({ ...view(), day: 1 }, by);
    const nextView = { year: next.year, month: next.month };
    setView(nextView);
    const shown = visibleMonths(nextView, count());
    const c = cursor();
    if (!shown.some((m) => m.year === c.year && m.month === c.month))
      setCursor(addMonths(c, by));
  };

  const onGridKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const next = gridKeyTarget(e.key, e.shiftKey, cursor(), FIRST_WEEKDAY);
    if (!next) return;
    e.preventDefault();
    setCursor(next);
    queueMicrotask(focusCursor);
  };
  const apply = () => {
    if (problem() || incomplete()) return;
    const { start, end } = range();
    props.onApply(
      start && end ? joinValue(start, startTime()) : "",
      start && end ? joinValue(end, endTime()) : "",
    );
    close(true);
  };
  const onRootKey = (e: KeyboardEvent) => {
    if (!open()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (
      e.key === "Enter" &&
      (e.target as HTMLElement).tagName === "INPUT"
    ) {
      // An Enter in a time box applies the range; it must not submit the form around the popover.
      e.preventDefault();
      // A time that did not parse is flagged and waits to be fixed instead of applying around it.
      if ((e.target as HTMLElement).getAttribute("aria-invalid") !== "true")
        apply();
    }
  };
  const onFocusOut = (e: FocusEvent) => {
    const to = e.relatedTarget as Node | null;
    if (open() && to && root && !root.contains(to)) close(false);
  };

  const pick = (day: CalendarDate) => {
    const next = pickDay(range(), day);
    setRange(next);
    setCursor(day);
    setSaid(next.end ? `End: ${dayName(day)}` : `Start: ${dayName(day)}`);
  };
  const clear = () => {
    setRange({});
    setStartTime(START_TIME);
    setEndTime(END_TIME);
    setSaid("Range cleared");
    focusCursor();
  };

  const monthTitle = (m: MonthView) => `${MONTHS[m.month - 1]} ${m.year}`;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: handles Escape for the popover inside
    <div class="drp" ref={root} onKeyDown={onRootKey} onFocusOut={onFocusOut}>
      <button
        type="button"
        class="icon-btn dtf-toggle"
        ref={toggle}
        aria-label={`Choose range, ${props.label}`}
        aria-haspopup="dialog"
        aria-expanded={open()}
        aria-controls={open() ? dialogId : undefined}
        onClick={() => (open() ? close(true) : openPopover())}
      >
        <Icon name="calendarMonth" />
      </button>
      <Show when={open()}>
        <div
          class="dtf-popover drp-popover"
          id={dialogId}
          ref={popover}
          role="dialog"
          aria-modal="false"
          aria-label={`Calendar, ${props.label}`}
        >
          <div
            class="drp-months"
            classList={{ single: count() === 1 }}
            onPointerLeave={() => setHover(undefined)}
            onFocusOut={(e) => {
              const to = e.relatedTarget as Node | null;
              if (!to || !e.currentTarget.contains(to)) setHover(undefined);
            }}
          >
            <For each={months()}>
              {(month, index) => {
                const titleId = `drp-title-${id}-${index()}`;
                const grid = () =>
                  monthGrid(month.year, month.month, FIRST_WEEKDAY);
                return (
                  <div class="drp-month">
                    <div class="dtf-head">
                      <button
                        type="button"
                        class="icon-btn"
                        classList={{ ghost: index() > 0 }}
                        aria-label="Previous month"
                        tabindex={index() > 0 ? -1 : undefined}
                        onClick={() => shiftMonths(-1)}
                      >
                        <Icon name="chevronLeft" />
                      </button>
                      <div class="dtf-title" id={titleId} aria-live="polite">
                        {monthTitle(month)}
                      </div>
                      <button
                        type="button"
                        class="icon-btn"
                        classList={{ ghost: index() < months().length - 1 }}
                        aria-label="Next month"
                        tabindex={
                          index() < months().length - 1 ? -1 : undefined
                        }
                        onClick={() => shiftMonths(1)}
                      >
                        <Icon name="chevronRight" />
                      </button>
                    </div>
                    <table
                      class="dtf-grid"
                      // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the date picker pattern's grid
                      role="grid"
                      aria-labelledby={titleId}
                      onKeyDown={onGridKey}
                    >
                      <thead>
                        <tr>
                          <For each={headers()}>
                            {(weekday) => (
                              <th
                                class="dtf-weekday"
                                scope="col"
                                abbr={WEEKDAYS[weekday]}
                              >
                                {(WEEKDAYS[weekday] as string).slice(0, 2)}
                              </th>
                            )}
                          </For>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={grid()}>
                          {(week) => (
                            <tr>
                              <For each={week}>
                                {(day) => {
                                  // Side by side, the days of the neighbouring month are in its own
                                  // grid: left blank here rather than named twice.
                                  const shown = () =>
                                    !day.outside || count() === 1;
                                  const role = () =>
                                    shown()
                                      ? rangeRole(day, range())
                                      : undefined;
                                  const edge = () =>
                                    shown()
                                      ? rangeRole(day, span())
                                      : undefined;
                                  const isEnd = () =>
                                    role() === "start" ||
                                    role() === "end" ||
                                    role() === "only";
                                  return (
                                    // biome-ignore lint/a11y/useFocusableInteractive: its button inside takes the focus
                                    <td
                                      class="dtf-cell drp-cell"
                                      classList={{
                                        band: shown() && inRange(day, span()),
                                        "band-start":
                                          edge() === "start" ||
                                          (edge() === "only" && !!span()?.end),
                                        "band-end":
                                          edge() === "end" ||
                                          (edge() === "only" && !!span()?.end),
                                      }}
                                      // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the grid's cell
                                      role="gridcell"
                                      aria-selected={isEnd()}
                                    >
                                      <Show when={shown()}>
                                        <button
                                          type="button"
                                          class="dtf-day"
                                          classList={{
                                            outside: day.outside,
                                            today: sameDate(day, today()),
                                            selected: isEnd(),
                                          }}
                                          tabindex={
                                            !day.outside &&
                                            sameDate(day, cursor())
                                              ? 0
                                              : -1
                                          }
                                          aria-label={rangeDayName(
                                            day,
                                            range(),
                                          )}
                                          aria-current={
                                            sameDate(day, today())
                                              ? "date"
                                              : undefined
                                          }
                                          onPointerEnter={() => setHover(day)}
                                          onFocus={() => setHover(day)}
                                          onClick={() => pick(day)}
                                        >
                                          {day.day}
                                        </button>
                                      </Show>
                                    </td>
                                  );
                                }}
                              </For>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                );
              }}
            </For>
          </div>
          <div class="drp-times">
            <div class="drp-time">
              <span class="muted small" aria-hidden="true">
                Start time
              </span>
              <TimeOfDayInput
                label="Start time"
                time={startTime()}
                onChange={setStartTime}
              />
            </div>
            <div class="drp-time">
              <span class="muted small" aria-hidden="true">
                End time
              </span>
              <TimeOfDayInput
                label="End time"
                time={endTime()}
                onChange={setEndTime}
              />
            </div>
          </div>
          <p class="drp-summary">
            <span class="drp-span">
              {rangeSummary(range(), startTime(), endTime())}
            </span>
            <Show when={problem()}>
              <span class="small error">{problem()}</span>
            </Show>
            <Show when={props.zone}>
              <span class="muted small">({props.zone})</span>
            </Show>
          </p>
          <div class="sr-only" role="status" aria-live="polite">
            {said()}
          </div>
          <div class="dtf-actions">
            <button type="button" onClick={clear}>
              Clear
            </button>
            <button type="button" onClick={() => close(true)}>
              Cancel
            </button>
            <button
              type="button"
              class="primary"
              disabled={problem() !== null || incomplete()}
              onClick={apply}
            >
              Apply
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}
