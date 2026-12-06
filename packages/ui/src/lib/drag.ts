/**
 * The range picker's drag selection: when a press becomes a drag, and when a drag held at the edge
 * of the month track turns the month. Kept apart from the component so the thresholds and the
 * dwell can be tested without a browser.
 *
 * A mouse or pen press becomes a drag once the pointer has travelled `DRAG_SLOP` px; a plain click
 * never moves that far, and a click that wobbles within the slop is still a click. A touch press
 * becomes a drag only by a long press (`LONG_PRESS_MS` without moving more than
 * `LONG_PRESS_TOLERANCE` px), so a quicker horizontal move is the swipe that changes the month,
 * and a vertical one scrolls the page.
 */

export const DRAG_SLOP = 6;
export const LONG_PRESS_MS = 400;
export const LONG_PRESS_TOLERANCE = 10;
/** The width (px) of the strip inside each side of the track that turns the month when held. */
export const EDGE_PX = 20;
/** Held in the strip this long (ms) turns the month once ... */
export const EDGE_DWELL_MS = 450;
/** ... and again this often (ms) while it is still held. */
export const EDGE_REPEAT_MS = 700;

/** Whether a mouse or pen press that has moved by (`dx`, `dy`) has become a drag. */
export function dragStarts(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= DRAG_SLOP;
}

/** Whether a touch press has moved too far to still be a long press (it is a swipe or a scroll). */
export function pressSlips(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) > LONG_PRESS_TOLERANCE;
}

/** -1 in the left edge strip (or beyond the left), 1 in the right one, else 0. */
export function edgeZone(x: number, left: number, right: number): -1 | 0 | 1 {
  if (x <= left + EDGE_PX) return -1;
  if (x >= right - EDGE_PX) return 1;
  return 0;
}

export interface EdgeState {
  zone: -1 | 0 | 1;
  /** When the pointer entered the zone. */
  since: number;
  /** When the month last turned in this zone (negative infinity before the first). */
  last: number;
}

export const freshEdge = (): EdgeState => ({
  zone: 0,
  since: 0,
  last: Number.NEGATIVE_INFINITY,
});

/**
 * One tick of the dwell: the new state and the months to turn by now (0 for none). Entering a
 * zone starts the dwell; leaving it (or changing sides) starts over.
 */
export function edgeStep(
  state: EdgeState,
  zone: -1 | 0 | 1,
  now: number,
): { state: EdgeState; shift: -1 | 0 | 1 } {
  if (zone !== state.zone)
    return {
      state: { zone, since: now, last: Number.NEGATIVE_INFINITY },
      shift: 0,
    };
  if (zone === 0) return { state, shift: 0 };
  const first = state.last === Number.NEGATIVE_INFINITY;
  const due = first
    ? now - state.since >= EDGE_DWELL_MS
    : now - state.last >= EDGE_REPEAT_MS;
  return due
    ? { state: { ...state, last: now }, shift: zone }
    : { state, shift: 0 };
}
