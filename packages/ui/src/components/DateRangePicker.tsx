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
  formatDate,
  gridKeyTarget,
  isValidDate,
  joinValue,
  monthGrid,
  parseDate,
  sameDate,
  splitValue,
  type TimeOfDay,
  WEEKDAYS,
  type Weekday,
  weekdayOrder,
} from "../lib/calendar";
import {
  dragStarts,
  type EdgeState,
  edgeStep,
  edgeZone,
  freshEdge,
  LONG_PRESS_MS,
  pressSlips,
} from "../lib/drag";
import {
  type DayRange,
  inRange,
  type MonthView,
  normalizeRange,
  pickDay,
  previewRange,
  rangeDayName,
  rangeRole,
  rangeSummary,
  viewFollowing,
  visibleMonths,
} from "../lib/range";
import { Icon } from "./Icons";
import { MonthTrack } from "./MonthTrack";
import { holdFocus, placePopover } from "./popover";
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
  const headers = () => weekdayOrder(FIRST_WEEKDAY);
  // While a drag is on, the span is the one from the pressed day to the pointer's, either way round.
  const [dragFrom, setDragFrom] = createSignal<CalendarDate | undefined>();
  const span = () => {
    const from = dragFrom();
    return from
      ? normalizeRange(from, hover() ?? from)
      : previewRange(range(), hover());
  };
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
    if (refocus && toggle) holdFocus(toggle);
  };
  const focusCursor = () =>
    popover
      ?.querySelector<HTMLElement>('[role="gridcell"] button[tabindex="0"]')
      ?.focus({ preventScroll: true });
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

  // Drag selection (see lib/drag.ts): press a day, move (or long-press on touch), release on the
  // end. Pressed on the start or the end of a chosen range, the drag moves that end and the other
  // stays. A drag held at an edge of the track turns the month. Escape cancels the drag.
  interface Press {
    id: number;
    type: string;
    x: number;
    y: number;
    from: CalendarDate;
    /** The end that stays when the drag moves the other one of a chosen range. */
    anchor?: CalendarDate;
    timer?: ReturnType<typeof setTimeout>;
  }
  let press: Press | undefined;
  let draft:
    | { range: DayRange; cursor: CalendarDate; said: string }
    | undefined;
  let last = { x: 0, y: 0 };
  let edge: EdgeState = freshEdge();
  let ticker: ReturnType<typeof setInterval> | undefined;
  let swallow = false;
  let swallowTimer: ReturnType<typeof setTimeout> | undefined;
  const dragging = () => dragFrom() !== undefined;
  /** For a day that is an end of a chosen range, the other end: the one a drag from it keeps. */
  const handleAnchor = (day: CalendarDate): CalendarDate | undefined => {
    const { start, end } = range();
    if (!start || !end) return undefined;
    if (sameDate(day, start)) return end;
    if (sameDate(day, end)) return start;
    return undefined;
  };
  /** The click that follows a drag's release is not a pick. */
  const swallowClick = () => {
    swallow = true;
    clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => {
      swallow = false;
    }, 400);
  };
  const dayAt = (x: number, y: number): CalendarDate | undefined => {
    const el = document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>("button.dtf-day[data-date]");
    return el ? parseDate(el.dataset.date ?? "") : undefined;
  };
  const follow = (x: number, y: number) => {
    last = { x, y };
    const day = dayAt(x, y);
    if (day) setHover(day);
  };
  const tick = () => {
    const box = popover
      ?.querySelector<HTMLElement>(".mt-viewport")
      ?.getBoundingClientRect();
    if (!box) return;
    const step = edgeStep(
      edge,
      edgeZone(last.x, box.left, box.right),
      performance.now(),
    );
    edge = step.state;
    if (step.shift) shiftMonths(step.shift);
    // The month under a held pointer changes as the track moves.
    follow(last.x, last.y);
  };
  const onDragKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    cancelDrag();
  };
  const unlisten = () => {
    clearTimeout(press?.timer);
    press = undefined;
    document.removeEventListener("pointermove", onDocMove);
    document.removeEventListener("pointerup", onDocUp);
    document.removeEventListener("pointercancel", onDocCancel);
    document.removeEventListener("keydown", onDragKey, true);
    clearInterval(ticker);
    ticker = undefined;
    setDragFrom(undefined);
  };
  const beginDrag = () => {
    if (!press || dragging()) return;
    clearTimeout(press.timer);
    const from = press.from;
    const anchor = press.anchor ?? from;
    const moving = sameDate(anchor, range().end) ? "start" : "end";
    draft = { range: range(), cursor: cursor(), said: said() };
    setRange({ start: anchor });
    setHover(from);
    setDragFrom(anchor);
    setSaid(
      press.anchor
        ? `Moving the ${moving}: ${dayName(from)}`
        : `Start: ${dayName(from)}`,
    );
    edge = freshEdge();
    ticker = setInterval(tick, 60);
    document.addEventListener("keydown", onDragKey, true);
  };
  const cancelDrag = () => {
    const saved = draft;
    draft = undefined;
    unlisten();
    swallowClick();
    if (!saved) return;
    setRange(saved.range);
    setCursor(saved.cursor);
    setHover(undefined);
    setSaid("Selection cancelled");
  };
  const onDayDown = (e: PointerEvent, day: CalendarDate) => {
    swallow = false;
    if (e.button !== 0 || !e.isPrimary) return;
    unlisten();
    press = {
      id: e.pointerId,
      type: e.pointerType,
      x: e.clientX,
      y: e.clientY,
      from: day,
      anchor: handleAnchor(day),
    };
    last = { x: e.clientX, y: e.clientY };
    // A touch becomes a drag by a long press; a quicker move is the swipe.
    if (e.pointerType === "touch")
      press.timer = setTimeout(beginDrag, LONG_PRESS_MS);
    document.addEventListener("pointermove", onDocMove);
    document.addEventListener("pointerup", onDocUp);
    document.addEventListener("pointercancel", onDocCancel);
  };
  function onDocMove(e: PointerEvent) {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!dragging()) {
      if (press.type === "touch") {
        if (pressSlips(dx, dy)) unlisten();
        return;
      }
      if (!dragStarts(dx, dy)) return;
      beginDrag();
    }
    follow(e.clientX, e.clientY);
  }
  function onDocUp(e: PointerEvent) {
    if (!press || e.pointerId !== press.id) return;
    if (!dragging()) {
      unlisten();
      return;
    }
    const { from, anchor } = press;
    const saved = draft;
    const hit = dayAt(e.clientX, e.clientY) ?? hover();
    draft = undefined;
    unlisten();
    swallowClick();
    if (!saved) return;
    if (!hit || sameDate(hit, from)) {
      // It ended where it began: an end moved back leaves the range as it was; otherwise it was a
      // click after all.
      setRange(saved.range);
      setSaid(saved.said);
      if (!anchor) pick(from);
      return;
    }
    const next = normalizeRange(anchor ?? from, hit);
    setRange(next);
    setCursor(hit);
    setSaid(
      anchor
        ? sameDate(next.start, next.end)
          ? `Range: ${dayName(hit)}`
          : sameDate(hit, next.start)
            ? `Start: ${dayName(hit)}`
            : `End: ${dayName(hit)}`
        : compareDates(hit, from) > 0
          ? `End: ${dayName(hit)}`
          : `Range: ${dayName(next.start)} to ${dayName(next.end)}`,
    );
  }
  function onDocCancel(e: PointerEvent) {
    if (!press || e.pointerId !== press.id) return;
    if (dragging()) cancelDrag();
    else unlisten();
  }
  onCleanup(() => {
    clearTimeout(swallowTimer);
    unlisten();
  });
  createEffect(() => {
    if (!open()) unlisten();
  });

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
            ref={(el) => {
              // A held touch that has become a drag must not also scroll the page.
              el.addEventListener("contextmenu", (e) => {
                if (press || dragging()) e.preventDefault();
              });
              el.addEventListener(
                "touchmove",
                (e) => {
                  if (dragging()) e.preventDefault();
                },
                { passive: false },
              );
            }}
            onPointerLeave={() => setHover(undefined)}
            onFocusOut={(e) => {
              const to = e.relatedTarget as Node | null;
              if (!to || !e.currentTarget.contains(to)) setHover(undefined);
            }}
          >
            <MonthTrack
              first={view()}
              count={count()}
              onShift={shiftMonths}
              locked={dragging}
              grid={(month, titleId) => {
                const grid = () =>
                  monthGrid(month.year, month.month, FIRST_WEEKDAY);
                return (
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
                                  shown() ? rangeRole(day, range()) : undefined;
                                const edge = () =>
                                  shown() ? rangeRole(day, span()) : undefined;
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
                                          // An end of a chosen range can be dragged.
                                          handle:
                                            isEnd() &&
                                            !!range().end &&
                                            !dragging(),
                                        }}
                                        tabindex={
                                          !day.outside &&
                                          sameDate(day, cursor())
                                            ? 0
                                            : -1
                                        }
                                        aria-label={rangeDayName(day, range())}
                                        aria-current={
                                          sameDate(day, today())
                                            ? "date"
                                            : undefined
                                        }
                                        onPointerEnter={() => setHover(day)}
                                        onFocus={() => setHover(day)}
                                        data-date={formatDate(day)}
                                        onPointerDown={(e) => onDayDown(e, day)}
                                        onClick={() => {
                                          if (swallow) swallow = false;
                                          else pick(day);
                                        }}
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
                );
              }}
            />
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
              {rangeSummary(
                dragFrom() ? (span() ?? range()) : range(),
                startTime(),
                endTime(),
              )}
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
