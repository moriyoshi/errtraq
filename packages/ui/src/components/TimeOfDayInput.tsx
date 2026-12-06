import { createSignal, Show } from "solid-js";
import type { TimeOfDay } from "../lib/calendar";

const two = (n: number) => String(n).padStart(2, "0");

/**
 * Hour and minute boxes (24 hours): a valid number applies at once, a half-typed one waits, and
 * ArrowUp / ArrowDown step with wrap-around. Disabled while there is no time to edit.
 */
export function TimeOfDayInput(props: {
  /** The fieldset's name, such as "Time of day" or "Start time". */
  label: string;
  hourLabel: string;
  minuteLabel: string;
  time: TimeOfDay | undefined;
  onChange: (time: TimeOfDay) => void;
  /** Said beside the boxes while there is no time. */
  hint?: string;
}) {
  const [hourDraft, setHourDraft] = createSignal<string | null>(null);
  const [minuteDraft, setMinuteDraft] = createSignal<string | null>(null);
  const draftOf = (part: "hour" | "minute") =>
    part === "hour" ? setHourDraft : setMinuteDraft;
  const edit = (part: "hour" | "minute", text: string) => {
    draftOf(part)(text);
    const current = props.time;
    if (!current || !/^\d{1,2}$/.test(text)) return;
    const n = Number(text);
    if (n > (part === "hour" ? 23 : 59)) return;
    props.onChange({ ...current, [part]: n });
  };
  const step = (part: "hour" | "minute", e: KeyboardEvent) => {
    const by = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    const current = props.time;
    if (!by || !current) return;
    e.preventDefault();
    const size = part === "hour" ? 24 : 60;
    draftOf(part)(null);
    props.onChange({ ...current, [part]: (current[part] + by + size) % size });
  };
  return (
    <fieldset class="dtf-time" aria-label={props.label}>
      <input
        type="text"
        inputmode="numeric"
        maxlength={2}
        aria-label={props.hourLabel}
        disabled={!props.time}
        value={hourDraft() ?? two(props.time?.hour ?? 0)}
        onInput={(e) => edit("hour", e.currentTarget.value)}
        onKeyDown={(e) => step("hour", e)}
        onBlur={() => setHourDraft(null)}
      />
      <span aria-hidden="true">:</span>
      <input
        type="text"
        inputmode="numeric"
        maxlength={2}
        aria-label={props.minuteLabel}
        disabled={!props.time}
        value={minuteDraft() ?? two(props.time?.minute ?? 0)}
        onInput={(e) => edit("minute", e.currentTarget.value)}
        onKeyDown={(e) => step("minute", e)}
        onBlur={() => setMinuteDraft(null)}
      />
      <Show when={!props.time && props.hint}>
        <span class="muted small">{props.hint}</span>
      </Show>
    </fieldset>
  );
}
