/**
 * The logic of the calendars' horizontal swipe: which way a touch is going, and whether a release
 * moves the month. Kept apart from the component so the thresholds can be tested without a browser.
 */

/** How far (px) a touch must travel before its direction is judged. */
export const SWIPE_SLOP = 8;
/** A release past this fraction of a month's width moves to the neighbouring month. */
export const SWIPE_FRACTION = 0.25;
/** A faster release (px per ms) moves the month even before the distance threshold. */
export const FLICK_SPEED = 0.4;
/** ... but only after this much travel (px), so a twitch is not a flick. */
export const FLICK_MIN = 24;

export type SwipeAxis = "pending" | "horizontal" | "vertical";

/**
 * The gesture's direction from its travel so far. Only a clearly horizontal one (clearly more
 * sideways than up or down) is the calendar's; anything else is left to the page to scroll.
 */
export function swipeAxis(dx: number, dy: number): SwipeAxis {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < SWIPE_SLOP) return "pending";
  return ax > ay * 1.5 ? "horizontal" : "vertical";
}

/**
 * The months a release moves by: -1 (the previous month, after a drag to the right), 1 (the next,
 * after a drag to the left) or 0 (snap back). `step` is one month's width in px; `ms` the gesture's
 * duration.
 */
export function swipeShift(dx: number, ms: number, step: number): -1 | 0 | 1 {
  const far = Math.abs(dx) >= step * SWIPE_FRACTION;
  const flick =
    Math.abs(dx) >= FLICK_MIN && Math.abs(dx) / Math.max(ms, 1) >= FLICK_SPEED;
  if (!far && !flick) return 0;
  return dx < 0 ? 1 : -1;
}
