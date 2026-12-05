import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import {
  type Breadcrumb,
  breadcrumbsSchema,
  display,
  exceptionSchema,
  headerPairs,
  messageSchema,
  requestSchema,
} from "../api/entries";
import type { ErrtraqEvent } from "../api/schemas";
import { breadcrumbTime } from "../lib/time";
import { timeZone } from "../lib/time-settings";
import { KeyValues, Section, Time } from "./common";
import { ExceptionChain } from "./StackTrace";

/** Rows for a free-form object; nested values become compact JSON text. */
function rowsOf(
  object: Record<string, unknown> | null | undefined,
): [string, string][] {
  return Object.entries(object ?? {})
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => [k, display(v)]);
}

const PRIMARY_CONTEXTS = ["os", "browser", "runtime", "device"];

function contextSummary(value: unknown): string {
  if (!value || typeof value !== "object") return display(value);
  const v = value as Record<string, unknown>;
  const name = display(v.name);
  const version = display(v.version);
  return [name, version].filter(Boolean).join(" ");
}

function Contexts(props: { contexts: Record<string, unknown> }) {
  const names = () => {
    const all = Object.keys(props.contexts);
    return [
      ...PRIMARY_CONTEXTS.filter((n) => all.includes(n)),
      ...all.filter((n) => !PRIMARY_CONTEXTS.includes(n)).sort(),
    ];
  };
  return (
    <div class="contexts">
      <For each={names()}>
        {(name) => {
          const value = () => props.contexts[name];
          const object = () =>
            value() && typeof value() === "object" && !Array.isArray(value())
              ? (value() as Record<string, unknown>)
              : null;
          return (
            <div class="context">
              <h4>
                {name}
                <Show
                  when={
                    PRIMARY_CONTEXTS.includes(name) && contextSummary(value())
                  }
                >
                  <span class="muted"> {contextSummary(value())}</span>
                </Show>
              </h4>
              <KeyValues
                rows={
                  object() ? rowsOf(object()) : [["value", display(value())]]
                }
              />
            </div>
          );
        }}
      </For>
    </div>
  );
}

function Breadcrumbs(props: { values: Breadcrumb[] }) {
  return (
    <div class="scroll-x">
      <table class="table">
        <thead>
          <tr>
            <th>Time</th>
            <th>Type</th>
            <th>Category</th>
            <th>Level</th>
            <th>Message</th>
          </tr>
        </thead>
        <tbody>
          <For each={props.values}>
            {(crumb) => (
              <tr>
                <td class="nowrap">
                  {breadcrumbTime(crumb.timestamp, timeZone())}
                </td>
                <td>{crumb.type ?? ""}</td>
                <td>{crumb.category ?? ""}</td>
                <td>{crumb.level ?? ""}</td>
                <td class="wrap">
                  {crumb.message ?? ""}
                  <Show when={crumb.data !== undefined && crumb.data !== null}>
                    <div class="muted small mono">{display(crumb.data)}</div>
                  </Show>
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

/**
 * Save `text` as a file through a Blob URL. The URL is revoked right after the click (the
 * download has started by then). A `blob:` navigation for a download is allowed by the build's
 * CSP, which has no `navigate-to` or `form-action` for it and does not govern `<a download>`.
 */
function downloadJson(text: string, filename: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoke after the click has been handled; revoking synchronously can cancel the download.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function Raw(props: { event: ErrtraqEvent }) {
  const [open, setOpen] = createSignal(false);
  const json = createMemo(() =>
    open() ? JSON.stringify(props.event, null, 2) : "",
  );
  return (
    <Section
      title="Raw JSON"
      aside={
        <span class="raw-actions">
          <button
            type="button"
            class="link"
            onClick={() =>
              downloadJson(
                JSON.stringify(props.event, null, 2),
                `event-${props.event.eventID.replace(/[^A-Za-z0-9._-]/g, "_")}.json`,
              )
            }
          >
            Download JSON
          </button>
          <button type="button" class="link" onClick={() => setOpen(!open())}>
            {open() ? "Hide" : "Show"}
          </button>
        </span>
      }
    >
      <Show when={open()} fallback={<p class="muted small">Hidden.</p>}>
        <pre class="raw">{json()}</pre>
      </Show>
    </Section>
  );
}

/** One stored event. Every payload field is optional and rendered as text only. */
export function EventView(props: { event: ErrtraqEvent }) {
  // The exception (or message) goes to the main lane, the breadcrumbs below both lanes at full
  // width, and the other entries join the side lane.
  const sections = createMemo(() => {
    const main: JSX.Element[] = [];
    const wide: JSX.Element[] = [];
    const out: JSX.Element[] = [];
    for (const entry of props.event.entries) {
      if (entry.type === "exception") {
        const parsed = exceptionSchema.safeParse(entry.data);
        const values = parsed.success ? parsed.data : [];
        if (values.length)
          main.push(
            <Section title="Exception">
              <ExceptionChain values={values} platform={props.event.platform} />
            </Section>,
          );
      } else if (entry.type === "message") {
        const parsed = messageSchema.safeParse(entry.data);
        const text = parsed.success
          ? (parsed.data.formatted ?? parsed.data.message)
          : null;
        if (text)
          main.push(
            <Section title="Message">
              <p class="exc-value">{text}</p>
            </Section>,
          );
      } else if (entry.type === "breadcrumbs") {
        const parsed = breadcrumbsSchema.safeParse(entry.data);
        const values = parsed.success ? parsed.data : [];
        if (values.length)
          wide.push(
            <Section title={`Breadcrumbs (${values.length})`}>
              <Breadcrumbs values={values} />
            </Section>,
          );
      } else if (entry.type === "request") {
        const parsed = requestSchema.safeParse(entry.data);
        if (parsed.success) {
          const r = parsed.data;
          const rows: [string, string][] = [
            ...(r.method ? ([["method", r.method]] as [string, string][]) : []),
            ...(r.url ? ([["url", r.url]] as [string, string][]) : []),
            ...(r.query_string
              ? ([["query", display(r.query_string)]] as [string, string][])
              : []),
            ...headerPairs(r.headers),
            ...(r.data !== undefined && r.data !== null
              ? ([["body", display(r.data)]] as [string, string][])
              : []),
          ];
          if (rows.length)
            out.push(
              <Section title="Request">
                <KeyValues rows={rows} />
              </Section>,
            );
        }
      }
    }
    return { main, wide, side: out };
  });
  const user = () => {
    const u = props.event.user;
    return u ? rowsOf(u as Record<string, unknown>) : [];
  };
  const contexts = () => props.event.contexts ?? {};
  return (
    <div class="event">
      <dl class="meta">
        <div>
          <dt>Event ID</dt>
          <dd class="mono">{props.event.eventID}</dd>
        </div>
        <div>
          <dt>Occurred</dt>
          <dd>
            <Time value={props.event.dateCreated} />
          </dd>
        </div>
        <Show when={props.event.environment}>
          <div>
            <dt>Environment</dt>
            <dd>{props.event.environment}</dd>
          </div>
        </Show>
        <Show when={props.event.release}>
          <div>
            <dt>Release</dt>
            <dd>{props.event.release}</dd>
          </div>
        </Show>
        <Show when={props.event.platform}>
          <div>
            <dt>Platform</dt>
            <dd>{props.event.platform}</dd>
          </div>
        </Show>
      </dl>
      {/* Two lanes when the view is wide enough (a container query): the exception on the left,
          the rest on the right. Without an exception or message the rest takes the full width. */}
      <div
        class="event-lanes"
        classList={{ "has-main": sections().main.length > 0 }}
      >
        <Show when={sections().main.length > 0}>
          <div class="event-lane event-lane-main">{sections().main}</div>
        </Show>
        <div class="event-lane event-lane-side">
          {sections().side}
          <Show when={props.event.tags.length > 0}>
            <Section title="Tags">
              <ul class="tags">
                <For each={props.event.tags}>
                  {(tag) => (
                    <li>
                      <span class="tag-key">{tag.key}</span>
                      <span class="tag-value">{tag.value}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Section>
          </Show>
          <Show when={user().length > 0}>
            <Section title="User">
              <KeyValues rows={user()} />
            </Section>
          </Show>
          <Show when={Object.keys(contexts()).length > 0}>
            <Section title="Contexts">
              <Contexts contexts={contexts()} />
            </Section>
          </Show>
          <Show when={props.event.sdk}>
            {(sdk) => (
              <Show when={rowsOf(sdk()).length > 0}>
                <Section title="SDK">
                  <KeyValues rows={rowsOf(sdk())} />
                </Section>
              </Show>
            )}
          </Show>
          <Show
            when={props.event.extra && rowsOf(props.event.extra).length > 0}
          >
            <Section title="Additional data">
              <KeyValues rows={rowsOf(props.event.extra)} />
            </Section>
          </Show>
        </div>
      </div>
      {sections().wide}
      <Raw event={props.event} />
    </div>
  );
}
