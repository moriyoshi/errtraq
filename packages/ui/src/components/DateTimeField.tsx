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
  addDays,
  addMonths,
  addYears,
  type CalendarDate,
  displayValue,
  endOfWeek,
  isValidDate,
  joinValue,
  monthGrid,
  parseTyped,
  sameDate,
  splitValue,
  startOfWeek,
  type TimeOfDay,
  type Weekday,
  weekdayOrder,
} from "../lib/calendar";
import { Icon } from "./Icons";

/** Monday first, as ISO 8601 and most of the world. */
const FIRST_WEEKDAY: Weekday = 1;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const two = (n: number) => String(n).padStart(2, "0");

/** "Monday, 7 December 2026": the day button's name for assistive technology. */
function dayName(date: CalendarDate, weekday: Weekday): string {
  return `${WEEKDAYS[weekday]}, ${date.day} ${MONTHS[date.month - 1]} ${date.year}`;
}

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
}) {
  const id = createUniqueId();
  const dialogId = `dtf-dialog-${id}`;
  const titleId = `dtf-title-${id}`;
  const defaultTime = () => props.defaultTime ?? { hour: 0, minute: 0 };
  const [open, setOpen] = createSignal(false);
  const [draft, setDraft] = createSignal(displayValue(props.value));
  // The day the keyboard is on; the month shown follows it.
  const [cursor, setCursor] = createSignal<CalendarDate>({
    year: 2000,
    month: 1,
    day: 1,
  });
  const [hourDraft, setHourDraft] = createSignal<string | null>(null);
  const [minuteDraft, setMinuteDraft] = createSignal<string | null>(null);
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
  const grid = () => monthGrid(cursor().year, cursor().month, FIRST_WEEKDAY);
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
    setHourDraft(null);
    setMinuteDraft(null);
    if (refocus) toggle?.focus();
  };
  const focusCursor = () =>
    popover
      ?.querySelector<HTMLElement>('[role="gridcell"] button[tabindex="0"]')
      ?.focus();

  // Below the field, left edges aligned; moved left to stay inside the window, and above the
  // field when there is no room below and more above.
  const place = () => {
    if (!popover || !root) return;
    popover.style.left = "0px";
    popover.classList.remove("above");
    const box = popover.getBoundingClientRect();
    const field = root.getBoundingClientRect();
    const margin = 8;
    const width = document.documentElement.clientWidth;
    const shift = Math.min(0, width - margin - box.right);
    popover.style.left = `${Math.max(shift, margin - field.left)}px`;
    const room = window.innerHeight - field.bottom;
    popover.classList.toggle(
      "above",
      box.height + margin > room && field.top > room,
    );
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
    const c = cursor();
    let next: CalendarDate | undefined;
    switch (e.key) {
      case "ArrowLeft":
        next = addDays(c, -1);
        break;
      case "ArrowRight":
        next = addDays(c, 1);
        break;
      case "ArrowUp":
        next = addDays(c, -7);
        break;
      case "ArrowDown":
        next = addDays(c, 7);
        break;
      case "Home":
        next = startOfWeek(c, FIRST_WEEKDAY);
        break;
      case "End":
        next = endOfWeek(c, FIRST_WEEKDAY);
        break;
      case "PageUp":
        next = e.shiftKey ? addYears(c, -1) : addMonths(c, -1);
        break;
      case "PageDown":
        next = e.shiftKey ? addYears(c, 1) : addMonths(c, 1);
        break;
      default:
        return;
    }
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

  // The hour and minute boxes: a valid number applies at once; a half-typed one waits.
  const editTime = (part: "hour" | "minute", text: string) => {
    const set = part === "hour" ? setHourDraft : setMinuteDraft;
    set(text);
    const current = selected();
    if (!current || !/^\d{1,2}$/.test(text)) return;
    const n = Number(text);
    if (n > (part === "hour" ? 23 : 59)) return;
    setValue(current.date, { ...current.time, [part]: n });
  };
  const stepTime = (part: "hour" | "minute", e: KeyboardEvent) => {
    const step = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    const current = selected();
    if (!step || !current) return;
    e.preventDefault();
    const size = part === "hour" ? 24 : 60;
    const n = (current.time[part] + step + size) % size;
    (part === "hour" ? setHourDraft : setMinuteDraft)(null);
    setValue(current.date, { ...current.time, [part]: n });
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
      <Show when={open()}>
        <div
          class="dtf-popover"
          id={dialogId}
          ref={popover}
          role="dialog"
          aria-modal="false"
          aria-label={`Calendar, ${props["aria-label"]}`}
        >
          <div class="dtf-head">
            <button
              type="button"
              class="icon-btn"
              aria-label="Previous month"
              onClick={() => setCursor(addMonths(cursor(), -1))}
            >
              <Icon name="chevronLeft" />
            </button>
            <div class="dtf-title" id={titleId} aria-live="polite">
              {MONTHS[cursor().month - 1]} {cursor().year}
            </div>
            <button
              type="button"
              class="icon-btn"
              aria-label="Next month"
              onClick={() => setCursor(addMonths(cursor(), 1))}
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
                      {(day, index) => {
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
                              aria-label={dayName(
                                day,
                                headers()[index()] as Weekday,
                              )}
                              aria-current={
                                sameDate(day, today()) ? "date" : undefined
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
          <fieldset class="dtf-time" aria-label="Time of day">
            <input
              type="text"
              inputmode="numeric"
              maxlength={2}
              aria-label="Hour"
              disabled={!selected()}
              value={hourDraft() ?? two(selected()?.time.hour ?? 0)}
              onInput={(e) => editTime("hour", e.currentTarget.value)}
              onKeyDown={(e) => stepTime("hour", e)}
              onBlur={() => setHourDraft(null)}
            />
            <span aria-hidden="true">:</span>
            <input
              type="text"
              inputmode="numeric"
              maxlength={2}
              aria-label="Minute"
              disabled={!selected()}
              value={minuteDraft() ?? two(selected()?.time.minute ?? 0)}
              onInput={(e) => editTime("minute", e.currentTarget.value)}
              onKeyDown={(e) => stepTime("minute", e)}
              onBlur={() => setMinuteDraft(null)}
            />
            <Show when={!selected()}>
              <span class="muted small">Pick a day first</span>
            </Show>
          </fieldset>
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
