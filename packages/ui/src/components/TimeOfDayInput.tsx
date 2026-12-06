import { createSignal, Show } from "solid-js";
import { formatTime, parseTypedTime, type TimeOfDay } from "../lib/calendar";

/** The caret is in the hour part of `HH:mm` while it is at or before the colon. */
const HOUR_PART_END = 2;

/**
 * One time field (24-hour `HH:mm`). It takes what `parseTypedTime` takes (`1530`, `9`, `3pm`,
 * `3:30 pm`), applies it and settles into `HH:mm` on blur or Enter; an entry that is not a time is
 * marked invalid (aria-invalid), is not applied, and the previous time stays. ArrowUp / ArrowDown
 * step by an hour when the caret is in the hour part and by a minute otherwise; Shift steps 15
 * minutes in either part. Steps carry across hours and wrap within the day. Disabled while there is
 * no time to edit.
 */
export function TimeOfDayInput(props: {
  /** The input's accessible name, such as "Time" or "Start time". */
  label: string;
  time: TimeOfDay | undefined;
  onChange: (time: TimeOfDay) => void;
  /** Said beside the field while there is no time. */
  hint?: string;
}) {
  const [draft, setDraft] = createSignal<string | null>(null);
  const [invalid, setInvalid] = createSignal(false);
  let input: HTMLInputElement | undefined;

  /** Applies what is typed, if it is a time, and shows `HH:mm`; flags it otherwise. */
  const settle = () => {
    const text = draft();
    if (text === null) return;
    const time = parseTypedTime(text);
    if (!time) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(null);
    props.onChange(time);
    // The parent may keep an equal time (no re-render): show the canonical text regardless.
    if (input) input.value = formatTime(time);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      // The popover around it applies on this same key; the outer form must not submit.
      e.preventDefault();
      settle();
      return;
    }
    const by = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    if (!by || e.ctrlKey || e.metaKey || e.altKey || !input) return;
    // Step from what is typed when it is a time, else from the last valid time.
    const typed =
      draft() === null ? undefined : parseTypedTime(draft() as string);
    const base = typed ?? props.time;
    if (!base) return;
    e.preventDefault();
    const caret = input.selectionStart ?? 0;
    const hourPart = caret <= HOUR_PART_END;
    const minutes = e.shiftKey ? 15 : hourPart ? 60 : 1;
    const next = (base.hour * 60 + base.minute + by * minutes + 1440) % 1440;
    const time = { hour: Math.floor(next / 60), minute: next % 60 };
    setDraft(null);
    setInvalid(false);
    props.onChange(time);
    input.value = formatTime(time);
    input.setSelectionRange(caret, caret);
  };
  return (
    <div class="dtf-time">
      <input
        ref={input}
        type="text"
        class="dtf-time-input"
        autocomplete="off"
        spellcheck={false}
        maxlength={12}
        placeholder="HH:mm"
        aria-label={props.label}
        aria-invalid={invalid() ? "true" : undefined}
        disabled={!props.time}
        value={draft() ?? (props.time ? formatTime(props.time) : "00:00")}
        onInput={(e) => {
          setDraft(e.currentTarget.value);
          setInvalid(false);
        }}
        onKeyDown={onKeyDown}
        onBlur={settle}
      />
      <Show when={!props.time && props.hint}>
        <span class="muted small">{props.hint}</span>
      </Show>
    </div>
  );
}
