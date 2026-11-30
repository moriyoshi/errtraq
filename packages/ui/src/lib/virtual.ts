/**
 * Fixed-height row windowing for a scrolling table. Rows `[start, end)` are rendered; `before` and
 * `after` are the heights of the spacer rows standing in for the rest, so the scroll height stays
 * what the full list would be.
 */
export interface VirtualWindow {
  start: number;
  end: number;
  before: number;
  after: number;
}

export interface VirtualInput {
  /** Rows loaded so far. */
  count: number;
  /** Height of one row in px. */
  rowHeight: number;
  /** The scroller's `scrollTop`. */
  scrollTop: number;
  /** The scroller's visible height. */
  viewport: number;
  /** Height of the sticky header above the first row, which scrolls with the content. */
  headerHeight?: number;
  /** Extra rows rendered on each side of the visible ones. */
  overscan?: number;
}

export function virtualWindow(input: VirtualInput): VirtualWindow {
  const { rowHeight } = input;
  const count = Math.max(0, Math.floor(input.count));
  const overscan = input.overscan ?? 5;
  if (count === 0 || !(rowHeight > 0))
    return { start: 0, end: 0, before: 0, after: 0 };
  const top = Math.max(0, input.scrollTop - (input.headerHeight ?? 0));
  const first = Math.min(count - 1, Math.floor(top / rowHeight));
  const visible = Math.max(
    1,
    Math.ceil(Math.max(0, input.viewport) / rowHeight),
  );
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, first + visible + 1 + overscan);
  return {
    start,
    end,
    before: start * rowHeight,
    after: (count - end) * rowHeight,
  };
}

/**
 * Whether the window is close enough to the end of the loaded rows to fetch the next page: the
 * last `threshold` rows are within (or beyond) the rendered window.
 */
export function nearEnd(
  window: VirtualWindow,
  count: number,
  threshold = 10,
): boolean {
  return window.end >= count - threshold;
}
