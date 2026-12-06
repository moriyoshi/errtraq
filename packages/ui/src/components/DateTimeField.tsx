import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import {
  addMonths,
  type CalendarDate,
  dayName,
  displayValue,
  gridKeyTarget,
  isValidDate,
  joinValue,
  monthGrid,
  parseTyped,
  sameDate,
  splitValue,
  type TimeOfDay,
  WEEKDAYS,
  type Weekday,
  weekdayOrder,
} from "../lib/calendar";
import { Icon } from "./Icons";
import { MonthTrack } from "./MonthTrack";
import { holdFocus, placePopover } from "./popover";
import { TimeOfDayInput } from "./TimeOfDayInput";

/** Monday first, as ISO 8601 and most of the world. */
const FIRST_WEEKDAY: Weekday = 1;

/**
 * One bound of a time range: a text field (`YYYY-MM-DD HH:mm`, typed or filled in) and a calendar
 * popover. The value is what a `datetime-local` input holds, `YYYY-MM-DDTHH:mm` or empty, a wall
 * time in whichever zone the caller shows. Text that is not (yet) a full date and time is passed
 * on as typed, so the form can say it is incomplete, rather than being quietly dropped. The
 * popover follows the WAI-ARIA date picker dialog pattern.
 */
export function DateTimeField(props: {
  value: string;
  onInput: (value: string) => void;
  /** The text field's accessible name; the popover's is derived from it. */
  "aria-label": string;
  /** The current wall time in the caller's zone, as a value; marks today and fills "Now". */
  now: () => string;
  /**
   * The time of day a picked day gets while the field holds none: `00:00` for a start, `23:59`
   * for an end. Once the field has a time, picking a day keeps it.
   */
  defaultTime?: TimeOfDay;
  /** False leaves out the calendar button and its popover: a range picker beside it does that job. */
  calendar?: boolean;
}) {
  const id = createUniqueId();
  const dialogId = `dtf-dialog-${id}`;
  const defaultTime = () => props.defaultTime ?? { hour: 0, minute: 0 };
  const [open, setOpen] = createSignal(false);
  const [draft, setDraft] = createSignal(displayValue(props.value));
  // The day the keyboard is on; the month shown follows it.
  const [cursor, setCursor] = createSignal<CalendarDate>({
    year: 2000,
    month: 1,
    day: 1,
  });
  let root: HTMLDivElement | undefined;
  let toggle: HTMLButtonElement | undefined;
  let popover: HTMLDivElement | undefined;

  // A typed date alone takes the default time; a missing year is the latest that is not ahead of today.
  const typedDefaults = () => ({
    time: defaultTime(),
    today: splitValue(props.now())?.date,
  });
  const emitted = (text: string) =>
    text.trim() === "" ? "" : (parseTyped(text, typedDefaults()) ?? text);
  // Follow the value when something else changes it (a zone change, Clear, a picked day).
  createEffect(
    on(
      () => props.value,
      (value) => {
        if (value !== emitted(draft())) setDraft(displayValue(value));
      },
    ),
  );

  const selected = () => splitValue(props.value);
  const today = () => splitValue(props.now())?.date;
  const headers = () => weekdayOrder(FIRST_WEEKDAY);

  const setValue = (date: CalendarDate, time: TimeOfDay) =>
    props.onInput(joinValue(date, time));

  const openPopover = () => {
    const start = selected()?.date ??
      today() ?? { year: 2000, month: 1, day: 1 };
    setCursor(isValidDate(start) ? start : { year: 2000, month: 1, day: 1 });
    setOpen(true);
    queueMicrotask(() => {
      place();
      focusCursor();
    });
  };
  const close = (refocus: boolean) => {
    setOpen(false);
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

  const move = (next: CalendarDate) => {
    setCursor(next);
    queueMicrotask(focusCursor);
  };
  const onGridKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const next = gridKeyTarget(e.key, e.shiftKey, cursor(), FIRST_WEEKDAY);
    if (!next) return;
    e.preventDefault();
    move(next);
  };
  const onRootKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open()) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };
  const onFocusOut = (e: FocusEvent) => {
    const to = e.relatedTarget as Node | null;
    if (open() && to && root && !root.contains(to)) close(false);
  };

  const pick = (date: CalendarDate) => {
    setCursor(date);
    setValue(date, selected()?.time ?? defaultTime());
  };
  const setNow = () => {
    const now = splitValue(props.now());
    if (!now) return;
    setCursor(now.date);
    setValue(now.date, now.time);
  };
  const clear = () => {
    props.onInput("");
    close(true);
  };

  const typed = (text: string) => {
    setDraft(text);
    props.onInput(emitted(text));
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: handles Escape for the popover inside
    <div class="dtf" ref={root} onKeyDown={onRootKey} onFocusOut={onFocusOut}>
      <input
        type="text"
        class="dtf-input"
        inputmode="numeric"
        autocomplete="off"
        spellcheck={false}
        placeholder="YYYY-MM-DD HH:mm"
        title="Also Dec 6, 2026, 6 Dec or 12/6 (month first; the latest such date when the year is left out), with a time such as 15:30 or 3:30 pm; a date alone takes the default time"
        aria-label={props["aria-label"]}
        value={draft()}
        onInput={(e) => typed(e.currentTarget.value)}
        onBlur={() => {
          // A complete entry settles into the canonical look.
          const full = parseTyped(draft(), typedDefaults());
          if (full) setDraft(displayValue(full));
        }}
      />
      <Show when={props.calendar !== false}>
        <button
          type="button"
          class="icon-btn dtf-toggle"
          ref={toggle}
          aria-label={`Choose date, ${props["aria-label"]}`}
          aria-haspopup="dialog"
          aria-expanded={open()}
          aria-controls={open() ? dialogId : undefined}
          onClick={() => (open() ? close(true) : openPopover())}
        >
          <Icon name="calendarMonth" />
        </button>
      </Show>
      <Show when={open()}>
        <div
          class="dtf-popover"
          id={dialogId}
          ref={popover}
          role="dialog"
          aria-modal="false"
          aria-label={`Calendar, ${props["aria-label"]}`}
        >
          <MonthTrack
            first={{ year: cursor().year, month: cursor().month }}
            count={1}
            onShift={(by) => setCursor(addMonths(cursor(), by))}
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
                              const isSelected = () =>
                                sameDate(day, selected()?.date);
                              const isCursor = () => sameDate(day, cursor());
                              return (
                                // biome-ignore lint/a11y/useFocusableInteractive: its button inside takes the focus
                                <td
                                  class="dtf-cell"
                                  // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the grid's cell
                                  role="gridcell"
                                  aria-selected={isSelected()}
                                >
                                  <button
                                    type="button"
                                    class="dtf-day"
                                    classList={{
                                      outside: day.outside,
                                      today: sameDate(day, today()),
                                      selected: isSelected(),
                                    }}
                                    tabindex={isCursor() ? 0 : -1}
                                    aria-label={dayName(day)}
                                    aria-current={
                                      sameDate(day, today())
                                        ? "date"
                                        : undefined
                                    }
                                    onClick={() => pick(day)}
                                  >
                                    {day.day}
                                  </button>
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
          <TimeOfDayInput
            label="Time"
            time={selected()?.time}
            hint="Pick a day first"
            onChange={(time) => {
              const current = selected();
              if (current) setValue(current.date, time);
            }}
          />
          <div class="dtf-actions">
            <button type="button" onClick={setNow}>
              Now
            </button>
            <button type="button" onClick={clear} disabled={props.value === ""}>
              Clear
            </button>
            <button type="button" class="primary" onClick={() => close(true)}>
              Done
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}
