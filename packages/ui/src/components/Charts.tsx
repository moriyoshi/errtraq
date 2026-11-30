import { For, Show } from "solid-js";
import type { EventCounts } from "../api/schemas";
import { bars, type Point, peak, sparklinePoints, total } from "../lib/series";

const dayFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const hourFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});
/** UTC label of a bucket start: the hour for hourly series, the day otherwise. */
export function bucketLabel(seconds: number, step: number): string {
  const date = new Date(seconds * 1000);
  return step < 86_400
    ? `${hourFormat.format(date)} UTC`
    : `${dayFormat.format(date)} UTC`;
}

/**
 * A small inline line chart for an issue row. The text alternative states the total and the
 * peak, and the total is also printed, so the information never depends on colour or shape.
 */
export function Sparkline(props: {
  points: readonly Point[];
  /** Human period, such as "24 hours". */
  period: string;
}) {
  const width = 96;
  const height = 24;
  const sum = () => total(props.points);
  const label = () =>
    `${sum()} events in the last ${props.period}, up to ${peak(props.points)} in one interval`;
  return (
    <div class="spark" data-testid="sparkline">
      <svg
        role="img"
        aria-label={label()}
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        preserveAspectRatio="none"
      >
        <title>{label()}</title>
        <line
          class="spark-base"
          x1="0"
          y1={height - 0.5}
          x2={width}
          y2={height - 0.5}
        />
        <polyline
          class="spark-line"
          fill="none"
          points={sparklinePoints(props.points, width, height)}
        />
      </svg>
      <span class="spark-total small muted">
        {sum()} / {props.period}
      </span>
    </div>
  );
}

/** A bar chart with first/last labels and the peak printed, one `<title>` per bar. */
export function BarChart(props: {
  points: readonly Point[];
  step: number;
  label: string;
}) {
  const width = 640;
  const height = 96;
  const rects = () => bars(props.points, width, height, { gap: 2 });
  const first = () => props.points[0]?.[0];
  const last = () => props.points.at(-1)?.[0];
  return (
    <figure class="bar-chart" data-testid="bar-chart">
      <svg
        role="img"
        aria-label={`${props.label}: ${total(props.points)} events, peak ${peak(props.points)}`}
        viewBox={`0 0 ${width} ${height + 18}`}
        preserveAspectRatio="none"
      >
        <title>{`${props.label}: ${total(props.points)} events`}</title>
        <line class="bar-axis" x1="0" y1={height} x2={width} y2={height} />
        <For each={rects()}>
          {(bar) => (
            <rect
              class="bar"
              classList={{ "bar-empty": bar.count === 0 }}
              x={bar.x}
              y={bar.count === 0 ? height - 1 : bar.y}
              width={bar.width}
              height={bar.count === 0 ? 1 : bar.height}
            >
              <title>
                {bucketLabel(bar.time, props.step)}: {bar.count}
              </title>
            </rect>
          )}
        </For>
        <Show when={first() !== undefined}>
          <text class="bar-label" x="0" y={height + 14}>
            {bucketLabel(first() as number, props.step)}
          </text>
          <text class="bar-label" x={width} y={height + 14} text-anchor="end">
            {bucketLabel(last() as number, props.step)}
          </text>
        </Show>
      </svg>
      <figcaption class="small muted">
        {total(props.points)} events, peak {peak(props.points)} per{" "}
        {props.step < 86_400 ? "hour" : "day"} (by time received)
      </figcaption>
    </figure>
  );
}

/**
 * The issue's trend for the events list's period: hourly for 1h and 24h, daily (the last 7, 14 or
 * 30 days) otherwise; "all" shows the 30 days the counters keep. Without filters it reads the
 * issue's exact per-hour statistics. With filters it shows `filtered`, counted by the server within
 * a budget; when that count is partial the caption says how much it covers.
 */
export function IssueTrend(props: {
  stats: Record<string, Array<[number, number]>>;
  range: string | undefined;
  /** Present while filters apply: their counts (or undefined while loading). */
  filtered?: { counts?: EventCounts; loading: boolean };
}) {
  const days = () => {
    const range = props.range ?? "all";
    return range === "7d" ? 7 : range === "14d" ? 14 : 30;
  };
  const hourly = () => props.range === "1h" || props.range === "24h";
  const name = () => (hourly() ? "Last 24 hours" : `Last ${days()} days`);
  const view = () => {
    if (props.filtered) {
      const counts = props.filtered.counts;
      return counts ? { points: counts.points, step: counts.step } : undefined;
    }
    if (hourly())
      return props.stats["24h"]
        ? { points: props.stats["24h"], step: 3600 }
        : undefined;
    const daily = props.stats["30d"];
    return daily ? { points: daily.slice(-days()), step: 86_400 } : undefined;
  };
  return (
    <div class="issue-trend">
      {/* Keyed: the chart gets the value, not an accessor, so a filter change that briefly
          empties the counts cannot make it read a stale `<Show>` value. */}
      <Show
        when={view()}
        keyed
        fallback={
          <Show when={props.filtered?.loading}>
            <p class="small muted">Counting matching events…</p>
          </Show>
        }
      >
        {(v) => (
          <BarChart
            points={v.points}
            step={v.step}
            label={props.filtered ? `${name()}, matching the filters` : name()}
          />
        )}
      </Show>
      <Show when={props.filtered?.counts} keyed>
        {(counts) => (
          <p class="small muted trend-note">
            <Show
              when={counts.complete}
              fallback={
                <>
                  Matching events among the latest {counts.examined} only; older
                  events in this period were not counted.
                </>
              }
            >
              Matching events only.
            </Show>
          </p>
        )}
      </Show>
    </div>
  );
}
