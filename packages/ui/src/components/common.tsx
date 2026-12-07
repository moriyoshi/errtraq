import { type JSX, Show } from "solid-js";
import { isApiError } from "../api/errors";
import { absoluteTime, isoTime, relativeTime } from "../lib/time";
import { timeFormat, timeZone } from "../lib/time-settings";
import { Icon } from "./Icons";

/** A timestamp in the chosen format and zone (ISO 8601, local, by default); the other form is the tooltip. */
export function Time(props: { value: string | null | undefined }) {
  const absolute = () => timeFormat() === "absolute";
  return (
    <time
      class="timestamp"
      datetime={props.value ?? undefined}
      title={
        absolute()
          ? relativeTime(props.value)
          : absoluteTime(props.value, timeZone())
      }
    >
      {absolute()
        ? isoTime(props.value, timeZone())
        : relativeTime(props.value)}
    </time>
  );
}

export function Level(props: { level: string | null | undefined }) {
  return (
    <span class="level" data-level={props.level ?? "unknown"}>
      {props.level ?? "unknown"}
    </span>
  );
}

export function Loading(props: { label?: string }) {
  return (
    <p class="muted" role="status">
      {props.label ?? "Loading…"}
    </p>
  );
}

/**
 * Loads a list again. Disabled while the list is fetching anything (a page further down included),
 * so a refresh never races a page load; the icon turns only while the refresh itself runs.
 */
export function RefreshButton(props: {
  fetching: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <button
      type="button"
      class="refresh"
      classList={{ spinning: props.refreshing }}
      disabled={props.fetching}
      aria-busy={props.refreshing}
      onClick={() => props.onRefresh()}
    >
      <Icon name="refresh" />
      Refresh
    </button>
  );
}

export function ErrorNotice(props: { error: unknown; retry?: () => void }) {
  const text = () => {
    const e = props.error;
    if (isApiError(e, "notFound")) return "Not found.";
    if (isApiError(e, "forbidden"))
      return "This token is not allowed to see this.";
    if (e instanceof Error) return e.message;
    return "Something went wrong.";
  };
  return (
    <div class="notice error" role="alert">
      <span>{text()}</span>
      <Show when={props.retry}>
        <button type="button" class="link" onClick={() => props.retry?.()}>
          Retry
        </button>
      </Show>
    </div>
  );
}

export function Section(props: {
  title: string;
  id?: string;
  children: JSX.Element;
  aside?: JSX.Element;
}) {
  return (
    <section class="panel" id={props.id}>
      <header class="panel-head">
        <h3>{props.title}</h3>
        {props.aside}
      </header>
      <div class="panel-body">{props.children}</div>
    </section>
  );
}

/** A key/value table. Values are always rendered as text. */
export function KeyValues(props: { rows: [string, string][] }) {
  return (
    <table class="kv">
      <tbody>
        {props.rows.map(([k, v]) => (
          <tr>
            <th scope="row">{k}</th>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
