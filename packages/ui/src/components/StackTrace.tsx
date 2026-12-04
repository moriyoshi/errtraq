import type { HLJSApi } from "highlight.js";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { display, type ExceptionValue, type Frame } from "../api/entries";
import {
  contextLines,
  type FrameEntry,
  type FrameItem,
  frameLocation,
  hasFoldableFrames,
  prepareFrames,
} from "../lib/frames";
import { highlightLines, languageFor, loadHighlighter } from "../lib/highlight";

function FrameRow(props: {
  frame: Frame;
  /** Identical calls folded into this one (recursion); drawn as a stack of cards. */
  repeat?: number;
  platform?: string | null;
}) {
  const [open, setOpen] = createSignal(props.frame.in_app === true);
  const lines = () => contextLines(props.frame);
  // The grammar loads the first time a frame in its language is opened; until then (and when
  // there is none, or loading fails) the lines render as plain text.
  const language = () =>
    open() && lines().length > 0
      ? languageFor(props.frame, props.platform)
      : null;
  // A plain signal, not createResource: a pending resource suspends the route's Suspense
  // boundary, which detaches the event modal's <dialog> and drops it out of the top layer.
  const [highlighter, setHighlighter] = createSignal<HLJSApi | null>(null);
  createEffect(() => {
    const lang = language();
    if (lang) void loadHighlighter(lang).then((h) => setHighlighter(() => h));
  });
  const html = createMemo(() => {
    const hljs = highlighter();
    const lang = language();
    return hljs && lang
      ? highlightLines(
          hljs,
          lang,
          lines().map((l) => l.text),
        )
      : null;
  });
  const hasDetails = () =>
    lines().length > 0 || Object.keys(props.frame.vars ?? {}).length > 0;
  const repeat = () => props.repeat ?? 1;
  return (
    <li
      class="frame"
      classList={{
        "in-app": props.frame.in_app === true,
        repeated: repeat() > 1,
      }}
    >
      {/* The card the stack's back layers are drawn behind: one layer for two calls, two for more. */}
      <div
        class="frame-card"
        classList={{ "stack-1": repeat() === 2, "stack-2": repeat() > 2 }}
      >
        <button
          type="button"
          class="frame-head"
          aria-expanded={open()}
          disabled={!hasDetails()}
          onClick={() => setOpen(!open())}
        >
          <span class="frame-file">{frameLocation(props.frame)}</span>
          <Show when={props.frame.function}>
            <span class="frame-fn"> in {props.frame.function}</span>
          </Show>
          <Show when={props.frame.in_app === true}>
            <span class="chip">in app</span>
          </Show>
          <Show when={repeat() > 1}>
            <span class="chip">repeated {repeat()} times</span>
          </Show>
        </button>
        <Show when={open() && lines().length > 0}>
          <ol class="code">
            <For each={lines()}>
              {(line, i) => (
                <li classList={{ current: line.current }}>
                  <span class="lineno">{line.lineno ?? ""}</span>
                  <Show
                    when={html()?.[i()]}
                    fallback={<code>{line.text}</code>}
                  >
                    {/* Safe: highlight.js escapes the source text and emits only its own
                      <span class="hljs-*"> tags; no frame text reaches here unescaped. */}
                    {(h) => <code innerHTML={h()} />}
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </Show>
        <Show when={open() && Object.keys(props.frame.vars ?? {}).length > 0}>
          <table class="kv vars">
            <tbody>
              <For each={Object.entries(props.frame.vars ?? {})}>
                {([k, v]) => (
                  <tr>
                    <th scope="row">{k}</th>
                    <td>{display(v)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </Show>
      </div>
    </li>
  );
}

function Collapsed(props: { frames: FrameEntry[]; platform?: string | null }) {
  const [open, setOpen] = createSignal(false);
  const count = () => props.frames.reduce((n, f) => n + f.repeat, 0);
  return (
    <li class="frame collapsed">
      <button
        type="button"
        class="link"
        aria-expanded={open()}
        onClick={() => setOpen(!open())}
      >
        {open() ? "Hide" : "Show"} {count()} frames from libraries
      </button>
      <Show when={open()}>
        <ul class="frames nested">
          <For each={props.frames}>
            {(f) => (
              <FrameRow
                frame={f.frame}
                repeat={f.repeat}
                platform={props.platform}
              />
            )}
          </For>
        </ul>
      </Show>
    </li>
  );
}

function Frames(props: { frames: readonly Frame[]; platform?: string | null }) {
  const [all, setAll] = createSignal(false);
  const items = (): FrameItem[] => prepareFrames(props.frames, all());
  return (
    <div>
      <Show when={hasFoldableFrames(props.frames)}>
        <label class="frames-toggle">
          <input
            type="checkbox"
            checked={all()}
            onChange={(e) => setAll(e.currentTarget.checked)}
          />{" "}
          Show all frames
        </label>
      </Show>
      <ul class="frames">
        <For each={items()}>
          {(item) =>
            item.kind === "frame" ? (
              <FrameRow
                frame={item.frame}
                repeat={item.repeat}
                platform={props.platform}
              />
            ) : (
              <Collapsed frames={item.frames} platform={props.platform} />
            )
          }
        </For>
      </ul>
    </div>
  );
}

/** The exception chain, most recently raised exception first. */
export function ExceptionChain(props: {
  values: readonly ExceptionValue[];
  platform?: string | null;
}) {
  const ordered = () => [...props.values].reverse();
  return (
    <For each={ordered()}>
      {(value, i) => (
        <div class="exception">
          <h4>
            <Show when={i() > 0}>
              <span class="muted">caused by </span>
            </Show>
            <span class="exc-type">{value.type ?? "Error"}</span>
            <Show when={value.module}>
              <span class="muted"> ({value.module})</span>
            </Show>
          </h4>
          <Show when={value.value}>
            <p class="exc-value">{value.value}</p>
          </Show>
          <Show when={value.mechanism}>
            {(m) => (
              <p class="muted small">
                mechanism: {m().type ?? "unknown"}
                <Show when={m().handled !== null && m().handled !== undefined}>
                  {m().handled ? ", handled" : ", unhandled"}
                </Show>
              </p>
            )}
          </Show>
          <Show
            when={(value.stacktrace?.frames ?? []).length > 0}
            fallback={<p class="muted small">No stack trace.</p>}
          >
            <Frames
              frames={value.stacktrace?.frames ?? []}
              platform={props.platform}
            />
          </Show>
        </div>
      )}
    </For>
  );
}
