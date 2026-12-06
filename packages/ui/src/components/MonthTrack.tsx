import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { MONTHS } from "../lib/calendar";
import { type MonthView, monthAt, monthIndex } from "../lib/range";
import { swipeAxis, swipeShift } from "../lib/swipe";
import { Icon } from "./Icons";

/** Moves of more months than this (a year jump, say) switch at once instead of sliding past them all. */
const MAX_SLIDE = 6;
/** The slide's length; keep in step with `.mt-track` in styles.css. The timer is the backstop for `transitionend`. */
const SLIDE_MS = 200;
/** A horizontal wheel (trackpad) gesture is a pause apart from the one before it. */
const WHEEL_PAUSE_MS = 150;
const REDUCED = "(prefers-reduced-motion: reduce)";

const monthTitle = (m: MonthView) => `${MONTHS[m.month - 1]} ${m.year}`;

/**
 * The calendars' months on a horizontal track that slides when the month changes. A viewport
 * clips the track; only the months on show and one buffer month on each side are in the DOM, keyed
 * by year and month so a grid keeps its node (and its focus) while it slides. The buffers are
 * `inert` and `aria-hidden`, so assistive technology and the keyboard see just the months on show.
 *
 * `first` (the month on the left) is the one source of truth: when it changes, the track slides to
 * it over `SLIDE_MS` (a CSS transform transition) and then recentres its window with no visible
 * jump. A change that lands mid-slide retargets the running transition from where it is, widening
 * the window until it settles, so rapid clicks neither end on the wrong month nor show a blank.
 * Changes of more than `MAX_SLIDE` months, of the month count, and any change under
 * `prefers-reduced-motion: reduce` switch at once. (Year jumps do not cross-fade; sliding twelve
 * months past at once reads as noise, and an instant switch is honest.) A touch drag moves the
 * track with the finger and snaps on release (`lib/swipe.ts`); a horizontal wheel steps a month.
 * Previous and next are `onShift(-1 | 1)`; the caller decides what a shift means.
 */
export function MonthTrack(props: {
  first: MonthView;
  count: 1 | 2;
  /** Previous and next month buttons, a swipe or a wheel: move by this many months. */
  onShift: (by: -1 | 1) => void;
  /** True while something else owns the pointer (a day drag): a swipe then does not start. */
  locked?: () => boolean;
  /** One month's grid; `titleId` names it. */
  grid: (month: MonthView, titleId: string) => JSX.Element;
}) {
  const uid = createUniqueId();
  const count = () => props.count;
  const target = createMemo(() => monthIndex(props.first));
  // The month index the window is centred on, and how far (in months) it reaches beyond that
  // while a slide is under way.
  const [base, setBase] = createSignal(untrack(target));
  const [reach, setReach] = createSignal({ lo: 0, hi: 0 });
  const indices = createMemo(() => {
    const { lo, hi } = reach();
    const from = base() + lo - 1;
    const to = base() + hi + count();
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
  const visible = (index: number) =>
    index >= target() && index < target() + count();

  let viewport: HTMLDivElement | undefined;
  let track: HTMLDivElement | undefined;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastCount = untrack(count);

  const reduced = () =>
    typeof matchMedia === "function" && matchMedia(REDUCED).matches;
  /** Puts the track `months` months along, sliding or at once. */
  const place = (months: number, animate: boolean) => {
    if (!track) return;
    if (!animate) track.style.transition = "none";
    track.style.transform = `translateX(${(-months * 100) / untrack(count)}%)`;
    if (!animate) {
      void track.offsetWidth;
      track.style.transition = "";
    }
  };
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  /** The slide is over (or never was): centre the window on the target, looking the same. */
  const settle = () => {
    stop();
    if (!busy) return;
    busy = false;
    const t = untrack(target);
    batch(() => {
      setBase(t);
      setReach({ lo: 0, hi: 0 });
    });
    place(0, false);
  };
  const jump = (to: number) => {
    stop();
    busy = false;
    batch(() => {
      setBase(to);
      setReach({ lo: 0, hi: 0 });
    });
    place(0, false);
  };

  createEffect(
    on(
      [target, count],
      ([to, n]) => {
        const resized = n !== lastCount;
        lastCount = n;
        const by = to - untrack(base);
        if (resized || reduced() || Math.abs(by) > MAX_SLIDE) {
          jump(to);
          return;
        }
        if (by === 0 && !busy) {
          place(0, false);
          return;
        }
        setReach((r) => ({ lo: Math.min(r.lo, by), hi: Math.max(r.hi, by) }));
        busy = true;
        place(by, true);
        stop();
        timer = setTimeout(settle, SLIDE_MS + 80);
      },
      { defer: true },
    ),
  );
  onCleanup(stop);

  // Touch: the track follows a clearly horizontal drag and snaps on release.
  let drag:
    | { id: number; x: number; y: number; at: number; active: boolean }
    | undefined;
  let swallow = false;
  const step = () => (viewport?.clientWidth ?? 1) / untrack(count);
  const onPointerDown = (e: PointerEvent) => {
    swallow = false;
    if (e.pointerType === "mouse" || !e.isPrimary || busy) return;
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      at: e.timeStamp,
      active: false,
    };
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id || !track || !viewport) return;
    if (props.locked?.()) {
      drag = undefined;
      return;
    }
    const dx = e.clientX - drag.x;
    if (!drag.active) {
      const axis = swipeAxis(dx, e.clientY - drag.y);
      if (axis === "pending") return;
      if (axis === "vertical") {
        drag = undefined;
        return;
      }
      drag.active = true;
      viewport.setPointerCapture(e.pointerId);
    }
    const reach = step();
    track.style.transition = "none";
    track.style.transform = `translateX(${Math.max(-reach, Math.min(reach, dx))}px)`;
  };
  const release = (e: PointerEvent, cancelled: boolean) => {
    if (!drag || e.pointerId !== drag.id || !track) return;
    const { x, at, active } = drag;
    drag = undefined;
    if (!active) return;
    swallow = true;
    track.style.transition = "";
    const by = cancelled
      ? 0
      : swipeShift(e.clientX - x, e.timeStamp - at, step());
    const before = untrack(target);
    if (by !== 0) props.onShift(by);
    // Nothing moved the month (a short drag, or a refused shift): glide back.
    if (untrack(target) === before) place(0, !reduced());
  };
  // A drag that ends over a day must not also pick it.
  const onClickCapture = (e: MouseEvent) => {
    if (!swallow) return;
    swallow = false;
    e.preventDefault();
    e.stopPropagation();
  };

  // A horizontal trackpad scroll steps one month per gesture.
  let lastWheel = Number.NEGATIVE_INFINITY;
  const onWheel = (e: WheelEvent) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || Math.abs(e.deltaX) < 4)
      return;
    e.preventDefault();
    const fresh = e.timeStamp - lastWheel > WHEEL_PAUSE_MS;
    lastWheel = e.timeStamp;
    if (fresh && Math.abs(e.deltaX) >= 16) props.onShift(e.deltaX > 0 ? 1 : -1);
  };
  onMount(() => {
    viewport?.addEventListener("wheel", onWheel, { passive: false });
    viewport?.addEventListener("click", onClickCapture, true);
    onCleanup(() => {
      viewport?.removeEventListener("wheel", onWheel);
      viewport?.removeEventListener("click", onClickCapture, true);
    });
    place(0, false);
  });

  const shown = () =>
    Array.from({ length: count() }, (_, i) =>
      monthTitle(monthAt(target() + i)),
    ).join(", ");

  return (
    <div class="mt" classList={{ single: count() === 1 }}>
      <div class="mt-nav">
        <button
          type="button"
          class="icon-btn"
          aria-label="Previous month"
          onClick={() => props.onShift(-1)}
        >
          <Icon name="chevronLeft" />
        </button>
        <button
          type="button"
          class="icon-btn"
          aria-label="Next month"
          onClick={() => props.onShift(1)}
        >
          <Icon name="chevronRight" />
        </button>
      </div>
      <div
        class="mt-viewport"
        ref={viewport}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => release(e, false)}
        onPointerCancel={(e) => release(e, true)}
      >
        <div
          class="mt-track"
          ref={track}
          onTransitionEnd={(e) => {
            if (e.target === track && e.propertyName === "transform") settle();
          }}
        >
          <For each={indices()}>
            {(index) => {
              const month = monthAt(index);
              const titleId = `mt-title-${uid}-${index}`;
              const on = () => visible(index);
              return (
                <div
                  class="mt-month"
                  aria-hidden={on() ? undefined : "true"}
                  style={{ left: `${((index - base()) * 100) / count()}%` }}
                  ref={(el) =>
                    createEffect(() => el.toggleAttribute("inert", !on()))
                  }
                >
                  <div class="mt-title" id={titleId}>
                    {monthTitle(month)}
                  </div>
                  {props.grid(month, titleId)}
                </div>
              );
            }}
          </For>
        </div>
      </div>
      <div class="sr-only" aria-live="polite">
        {shown()}
      </div>
    </div>
  );
}
