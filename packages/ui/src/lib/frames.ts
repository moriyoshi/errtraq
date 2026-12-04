import type { Frame } from "../api/entries";

/** A frame and its position in the SDK's list; `repeat` counts identical calls folded into it. */
export interface FrameEntry {
  frame: Frame;
  index: number;
  repeat: number;
}

export type FrameItem =
  | ({ kind: "frame" } & FrameEntry)
  | { kind: "collapsed"; frames: FrameEntry[] };

/** Fields that identify a call site; context lines and vars may differ between recursion levels. */
const CALL_SITE = [
  "filename",
  "abs_path",
  "module",
  "function",
  "lineno",
  "colno",
  "in_app",
] as const;

const sameCallSite = (a: Frame, b: Frame) =>
  CALL_SITE.every((key) => (a[key] ?? null) === (b[key] ?? null));

/**
 * Order frames most recent call first (SDKs send them oldest first) and, unless `expandAll`:
 * fold each run of consecutive identical call sites (recursion) into its most recent frame with a
 * `repeat` count, then fold every run of consecutive non-in-app frames into one collapsed item.
 * Library folding is skipped when no frame is in-app (a trace without in-app information is
 * shown whole), and a lone non-in-app frame is kept as is because folding it would hide as much
 * as it shows.
 */
export function prepareFrames(
  frames: readonly Frame[],
  expandAll = false,
): FrameItem[] {
  const ordered: FrameEntry[] = frames
    .map((frame, index) => ({ frame, index, repeat: 1 }))
    .reverse();
  if (expandAll) return ordered.map((f) => ({ kind: "frame", ...f }));
  const entries: FrameEntry[] = [];
  for (const entry of ordered) {
    const last = entries.at(-1);
    if (last && sameCallSite(last.frame, entry.frame)) last.repeat++;
    else entries.push(entry);
  }
  const anyInApp = entries.some((f) => f.frame.in_app === true);
  if (!anyInApp) return entries.map((f) => ({ kind: "frame", ...f }));
  const items: FrameItem[] = [];
  let run: FrameEntry[] = [];
  const flush = () => {
    if (run.length === 1 && run[0]) items.push({ kind: "frame", ...run[0] });
    else if (run.length > 1) items.push({ kind: "collapsed", frames: run });
    run = [];
  };
  for (const entry of entries) {
    if (entry.frame.in_app === true) {
      flush();
      items.push({ kind: "frame", ...entry });
    } else run.push(entry);
  }
  flush();
  return items;
}

/** Whether `prepareFrames` would fold anything, so the "Show all frames" toggle has a use. */
export function hasFoldableFrames(frames: readonly Frame[]): boolean {
  return prepareFrames(frames).some(
    (item) => item.kind === "collapsed" || item.repeat > 1,
  );
}

export interface ContextLine {
  lineno: number | null;
  text: string;
  current: boolean;
}

/** Source context around the failing line, numbered when the frame has a line number. */
export function contextLines(frame: Frame): ContextLine[] {
  if (frame.context_line === null || frame.context_line === undefined)
    return [];
  const pre = frame.pre_context ?? [];
  const post = frame.post_context ?? [];
  const at = typeof frame.lineno === "number" ? frame.lineno : null;
  const number = (offset: number) => (at === null ? null : at + offset);
  return [
    ...pre.map((text, i) => ({
      lineno: number(i - pre.length),
      text,
      current: false,
    })),
    { lineno: at, text: frame.context_line, current: true },
    ...post.map((text, i) => ({
      lineno: number(i + 1),
      text,
      current: false,
    })),
  ];
}

export function frameLocation(frame: Frame): string {
  const file = frame.filename ?? frame.abs_path ?? frame.module ?? "(unknown)";
  const line = typeof frame.lineno === "number" ? `:${frame.lineno}` : "";
  const col =
    typeof frame.lineno === "number" && typeof frame.colno === "number"
      ? `:${frame.colno}`
      : "";
  return `${file}${line}${col}`;
}
