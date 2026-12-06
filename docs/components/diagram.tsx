import type { ReactNode } from "react";
import { useId } from "react";

/**
 * A small declarative diagram renderer: nodes sit on a column and row grid, edges are routed as
 * straight or one-bend orthogonal lines, and everything is plain inline SVG that takes its colors
 * from the docs theme (see the `.dg-*` classes in app/global.css), so light and dark both read well.
 */

export type NodeKind =
  | "actor"
  | "entry"
  | "compute"
  | "queue"
  | "store"
  | "service"
  | "package"
  | "port";

export interface DiagramNode {
  id: string;
  /** One or two short lines; "\n" splits them. */
  label: string;
  /** A smaller second line, usually the provider service. */
  sub?: string;
  col: number;
  row: number;
  /** Rows the node spans (a tall store receiving many edges). Default 1. */
  rowSpan?: number;
  kind?: NodeKind;
  /** Drawn dashed: not part of the base stack. */
  optional?: boolean;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  optional?: boolean;
  /** Arrowheads at both ends. */
  both?: boolean;
}

export interface DiagramSpec {
  /** Column header texts, left to right. */
  columns: { title?: string; width?: number }[];
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  /** Horizontal gap between columns; widen it when edges carry labels. */
  gap?: number;
}

export const NODE_H = 52;
const ROW_GAP = 24;
export const COL_GAP = 54;
/** Estimated width of one edge-label character at the edge label size (10.5px). */
export const LABEL_CHAR_W = 5.8;
/** Estimated height of an edge label's text. */
export const LABEL_H = 10.5;
/** How far a label sits off its line. */
export const LABEL_OFFSET = 6;
/** Spacing between the lanes of sources sharing one gap. */
export const LANE_STEP = 9;
const PAD_X = 10;
const HEAD_H = 26;
const PAD_Y = 8;
const DEFAULT_W = 128;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Pt = [number, number];

export interface Routed {
  edge: DiagramEdge;
  pts: Pt[];
  /** The fan-out this edge belongs to: edges leaving one side of a node share a trunk. */
  fan?: string;
}

export function layout(spec: DiagramSpec) {
  const gap = spec.gap ?? COL_GAP;
  const widths = spec.columns.map((c) => c.width ?? DEFAULT_W);
  const colX: number[] = [];
  let x = PAD_X;
  for (const w of widths) {
    colX.push(x);
    x += w + gap;
  }
  const width = x - gap + PAD_X;
  const rows = Math.max(...spec.nodes.map((n) => n.row + (n.rowSpan ?? 1)));
  const height = HEAD_H + PAD_Y + rows * NODE_H + (rows - 1) * ROW_GAP + PAD_Y;
  const boxes = new Map<string, Box>();
  for (const n of spec.nodes) {
    const span = n.rowSpan ?? 1;
    boxes.set(n.id, {
      x: colX[n.col] ?? 0,
      y: HEAD_H + PAD_Y + n.row * (NODE_H + ROW_GAP),
      w: widths[n.col] ?? DEFAULT_W,
      h: span * NODE_H + (span - 1) * ROW_GAP,
    });
  }
  return { colX, widths, width, height, boxes };
}

type Side = "l" | "r" | "t" | "b";

/** Route every edge, spreading the ports of a node side evenly so edges do not pile up. */
export function route(spec: DiagramSpec, boxes: Map<string, Box>): Routed[] {
  const gap = spec.gap ?? COL_GAP;
  const nodeById = new Map(spec.nodes.map((n) => [n.id, n]));
  const sides: { from: Side; to: Side }[] = spec.edges.map((e) => {
    const a = nodeById.get(e.from);
    const b = nodeById.get(e.to);
    if (!a || !b)
      throw new Error(
        `diagram edge ${e.from} -> ${e.to} names an unknown node`,
      );
    if (a.col < b.col) return { from: "r", to: "l" };
    if (a.col > b.col) return { from: "l", to: "r" };
    return a.row < b.row ? { from: "b", to: "t" } : { from: "t", to: "b" };
  });

  // Ports. Each edge wants to be straight: both ends take the same coordinate when the two boxes
  // overlap along the side, else each end takes the point nearest the other box. Edges that land
  // on one side of a node are then kept at least PORT_GAP apart.
  const MARGIN = 9;
  const PORT_GAP = 13;
  const want = spec.edges.map((e, i) => {
    const s = sides[i] as { from: Side; to: Side };
    const A = boxes.get(e.from) as Box;
    const B = boxes.get(e.to) as Box;
    const horizontal = s.from === "l" || s.from === "r";
    const lo = (b: Box) => (horizontal ? b.y : b.x) + MARGIN;
    const hi = (b: Box) => (horizontal ? b.y + b.h : b.x + b.w) - MARGIN;
    const mid = (b: Box) => (horizontal ? b.y + b.h / 2 : b.x + b.w / 2);
    const clamp = (v: number, b: Box) => Math.min(Math.max(v, lo(b)), hi(b));
    const oLo = Math.max(lo(A), lo(B));
    const oHi = Math.min(hi(A), hi(B));
    if (oLo <= oHi) {
      // Prefer the centre of the smaller box when it lies inside the other.
      const target = A.h + A.w <= B.h + B.w ? mid(A) : mid(B);
      const v = Math.min(Math.max(target, oLo), oHi);
      return { from: v, to: v };
    }
    return { from: clamp(mid(B), A), to: clamp(mid(A), B) };
  });

  // Fan-out: edges leaving the left or right side of one node that would bend share a single port
  // and run as one trunk that branches, instead of leaving as parallel lines. The trunk carries at
  // most one edge that can run straight (the one nearest the middle of the node), so it stays
  // straight to that target; other straight edges keep ports of their own. Two-way edges stay
  // separate.
  const fans = new Map<string, number[]>();
  spec.edges.forEach((e, i) => {
    const s = sides[i] as { from: Side; to: Side };
    if (e.both || (s.from !== "l" && s.from !== "r")) return;
    const k = `${e.from}:${s.from}`;
    fans.set(k, [...(fans.get(k) ?? []), i]);
  });
  const fanOf = new Map<number, string>();
  for (const [k, list] of fans) {
    if (list.length < 2) continue;
    const A = boxes.get(
      (spec.edges[list[0] as number] as DiagramEdge).from,
    ) as Box;
    const midA = A.y + A.h / 2;
    const w = (i: number) => want[i] as { from: number; to: number };
    const straight = list
      .filter((i) => w(i).from === w(i).to)
      .sort((p, q) => Math.abs(w(p).from - midA) - Math.abs(w(q).from - midA));
    const bending = list.filter((i) => w(i).from !== w(i).to);
    const members =
      straight.length > 0 ? [...bending, straight[0] as number] : bending;
    if (bending.length === 0 || members.length < 2) continue;
    const y = straight.length > 0 ? w(straight[0] as number).from : midA;
    for (const i of members) {
      w(i).from = y;
      fanOf.set(i, k);
    }
  }

  const groups = new Map<string, { i: number; end: "from" | "to" }[]>();
  spec.edges.forEach((e, i) => {
    for (const end of ["from", "to"] as const) {
      const k = `${end === "from" ? e.from : e.to}:${(sides[i] as { from: Side; to: Side })[end]}`;
      const list = groups.get(k) ?? [];
      list.push({ i, end });
      groups.set(k, list);
    }
  });
  const coord = new Map<string, number>();
  for (const [k, list] of groups) {
    const [id, side] = k.split(":") as [string, Side];
    const box = boxes.get(id) as Box;
    const horizontal = side === "l" || side === "r";
    const lo = (horizontal ? box.y : box.x) + MARGIN;
    const hi = (horizontal ? box.y + box.h : box.x + box.w) - MARGIN;
    // A fan-out's edges take one port together; every other edge end takes its own.
    const units = new Map<
      string,
      { i: number; v: number; members: { i: number; end: "from" | "to" }[] }
    >();
    for (const it of list) {
      const key =
        (it.end === "from" ? fanOf.get(it.i) : undefined) ??
        `${it.i}:${it.end}`;
      const unit = units.get(key);
      if (unit) unit.members.push(it);
      else
        units.set(key, {
          i: it.i,
          v: (want[it.i] as { from: number; to: number })[it.end],
          members: [it],
        });
    }
    const items = [...units.values()].sort((p, q) => p.v - q.v || p.i - q.i);
    for (let j = 1; j < items.length; j++) {
      const prev = items[j - 1] as { v: number };
      const cur = items[j] as { v: number };
      if (cur.v - prev.v < PORT_GAP) cur.v = prev.v + PORT_GAP;
    }
    const over = (items[items.length - 1]?.v ?? 0) - hi;
    if (over > 0) for (const it of items) it.v = Math.max(lo, it.v - over);
    for (const it of items)
      for (const m of it.members) coord.set(`${m.i}:${m.end}`, it.v);
  }
  const portPos = (i: number, end: "from" | "to"): Pt => {
    const e = spec.edges[i] as DiagramEdge;
    const side = (sides[i] as { from: Side; to: Side })[end];
    const box = boxes.get(end === "from" ? e.from : e.to) as Box;
    const v = coord.get(`${i}:${end}`) as number;
    if (side === "l") return [box.x, v];
    if (side === "r") return [box.x + box.w, v];
    if (side === "t") return [v, box.y];
    return [v, box.y + box.h];
  };

  // Vertical lanes in the gap in front of the target, shared by edges with one source. Only edges
  // that bend take a lane; a straight edge crosses the gap without one, so a gap with one bending
  // source puts its lane (and a fan-out's branch point) in the middle.
  const laneOwners = new Map<string, string[]>();
  spec.edges.forEach((e, i) => {
    const s = sides[i] as { from: Side; to: Side };
    if (s.from !== "r" && s.from !== "l") return;
    if (Math.abs(portPos(i, "from")[1] - portPos(i, "to")[1]) < 0.5) return;
    const b = boxes.get(e.to) as Box;
    const gapKey =
      s.to === "l" ? `l${Math.round(b.x)}` : `r${Math.round(b.x + b.w)}`;
    const owners = laneOwners.get(gapKey) ?? [];
    if (!owners.includes(e.from)) owners.push(e.from);
    laneOwners.set(gapKey, owners);
  });

  return spec.edges.map((edge, i): Routed => {
    const s = sides[i] as { from: Side; to: Side };
    const p = portPos(i, "from");
    const q = portPos(i, "to");
    const fan = fanOf.get(i);
    if (s.from === "t" || s.from === "b") {
      // Same column: a vertical run, with a jog when the ports differ.
      if (Math.abs(p[0] - q[0]) < 0.5) return { edge, pts: [p, q] };
      const my = (p[1] + q[1]) / 2;
      return { edge, pts: [p, [p[0], my], [q[0], my], q] };
    }
    if (Math.abs(p[1] - q[1]) < 0.5) return { edge, pts: [p, q], fan };
    const b = boxes.get(edge.to) as Box;
    const gapKey =
      s.to === "l" ? `l${Math.round(b.x)}` : `r${Math.round(b.x + b.w)}`;
    const owners = laneOwners.get(gapKey) ?? [];
    const lane = owners.indexOf(edge.from) - (owners.length - 1) / 2;
    const base = s.to === "l" ? b.x - gap / 2 : b.x + b.w + gap / 2;
    const vx = base + lane * LANE_STEP;
    return { edge, pts: [p, [vx, p[1]], [vx, q[1]], q], fan };
  });
}

function onSegment(P: Pt, a: Pt, b: Pt): boolean {
  const within = (v: number, x: number, y: number) =>
    v >= Math.min(x, y) - 0.5 && v <= Math.max(x, y) + 0.5;
  if (Math.abs(a[0] - b[0]) < 0.5)
    return Math.abs(P[0] - a[0]) < 0.5 && within(P[1], a[1], b[1]);
  return Math.abs(P[1] - a[1]) < 0.5 && within(P[0], a[0], b[0]);
}

/** The direction a route travels on from P, or undefined when P is not on it or ends it. */
function headingFrom(P: Pt, pts: Pt[]): string | undefined {
  for (let j = 0; j + 1 < pts.length; j++) {
    const b = pts[j + 1] as Pt;
    if (!onSegment(P, pts[j] as Pt, b)) continue;
    const dx = b[0] - P[0];
    const dy = b[1] - P[1];
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    return `${Math.sign(Math.round(dx))},${Math.sign(Math.round(dy))}`;
  }
  return undefined;
}

/** Where a fan-out's trunk splits: a point its edges leave in different directions. */
export function junctions(routed: Routed[]): Pt[] {
  const byFan = new Map<string, Pt[][]>();
  for (const r of routed)
    if (r.fan) byFan.set(r.fan, [...(byFan.get(r.fan) ?? []), r.pts]);
  const dots: Pt[] = [];
  for (const paths of byFan.values()) {
    const seen = new Set<string>();
    for (const pts of paths)
      for (const P of pts.slice(1, -1)) {
        const key = `${P[0].toFixed(1)},${P[1].toFixed(1)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const headings = new Set(
          paths.map((other) => headingFrom(P, other)).filter(Boolean),
        );
        if (headings.size > 1) dots.push(P);
      }
  }
  return dots;
}

/**
 * The runs of a fan-out edge where its label may go: the parts no other labelled edge of the fan
 * runs along. Segments are first cut where another edge of the fan branches off, so the straight
 * edge of a fan gets its own run after the junction.
 */
export function ownRuns(r: Routed, routed: Routed[]): Pt[][] {
  if (!r.fan) return [r.pts];
  const fan = routed.filter((o) => o !== r && o.fan === r.fan);
  const labelled = fan.filter((o) => o.edge.label);
  const along = (P: Pt, o: Routed) =>
    o.pts.some((_, k) =>
      k + 1 < o.pts.length
        ? onSegment(P, o.pts[k] as Pt, o.pts[k + 1] as Pt)
        : false,
    );
  const runs: Pt[][] = [];
  for (let j = 0; j + 1 < r.pts.length; j++) {
    const a = r.pts[j] as Pt;
    const b = r.pts[j + 1] as Pt;
    const horizontal = Math.abs(a[1] - b[1]) < 0.5;
    const k = horizontal ? 0 : 1;
    const cuts = fan
      .flatMap((o) => o.pts)
      .filter((P) => onSegment(P, a, b))
      .map((P) => P[k]);
    const stops = [...new Set([a[k], b[k], ...cuts])].sort((p, q) => p - q);
    for (let s = 0; s + 1 < stops.length; s++) {
      const lo = stops[s] as number;
      const hi = stops[s + 1] as number;
      if (hi - lo < 0.5) continue;
      const P: Pt = horizontal ? [lo, a[1]] : [a[0], lo];
      const Q: Pt = horizontal ? [hi, a[1]] : [a[0], hi];
      const mid: Pt = [(P[0] + Q[0]) / 2, (P[1] + Q[1]) / 2];
      if (!labelled.some((o) => along(mid, o))) runs.push([P, Q]);
    }
  }
  // Join pieces that continue one another in a straight line, so a label can span a junction.
  const joined: Pt[][] = [];
  for (const run of runs) {
    const prev = joined[joined.length - 1];
    const [P, Q] = run as [Pt, Pt];
    const end = prev?.[1];
    const start = prev?.[0];
    if (
      prev &&
      end &&
      start &&
      Math.abs(end[0] - P[0]) < 0.5 &&
      Math.abs(end[1] - P[1]) < 0.5 &&
      (Math.abs(start[0] - Q[0]) < 0.5 || Math.abs(start[1] - Q[1]) < 0.5)
    )
      prev[1] = Q;
    else joined.push([P, Q]);
  }
  return joined.length > 0 ? joined : [r.pts];
}

function pathOf(pts: Pt[]): string {
  return pts
    .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`)
    .join(" ");
}

function arrow(tip: Pt, from: Pt): string {
  const dx = tip[0] - from[0];
  const dy = tip[1] - from[1];
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const L = 8;
  const W = 3.6;
  const bx = tip[0] - ux * L;
  const by = tip[1] - uy * L;
  return `M${tip[0].toFixed(1)} ${tip[1].toFixed(1)} L${(bx - uy * W).toFixed(1)} ${(by + ux * W).toFixed(1)} L${(bx + uy * W).toFixed(1)} ${(by - ux * W).toFixed(1)} Z`;
}

/**
 * Where the label goes among the given parts of a route: a horizontal run long enough to hold it
 * first (the text is estimated at 5.8 units a character at the edge label size), then the longest.
 */
export function labelSpot(
  runs: Pt[][],
  label: string,
): { x: number; y: number; vertical: boolean } {
  const need = label.length * LABEL_CHAR_W + 14;
  let best = { len: -1, x: 0, y: 0, vertical: false };
  for (const pts of runs)
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x1, y1] = pts[i] as Pt;
      const [x2, y2] = pts[i + 1] as Pt;
      const len = Math.hypot(x2 - x1, y2 - y1);
      const vertical = Math.abs(x1 - x2) < 0.5;
      // Horizontal runs read better; a vertical one wins only when it is much longer.
      const score =
        (vertical ? len * 0.5 : len) + (!vertical && len >= need ? 1e4 : 0);
      if (score > best.len)
        best = { len: score, x: (x1 + x2) / 2, y: (y1 + y2) / 2, vertical };
    }
  return best;
}

export interface LabelPlacement {
  /** The text's x and y attributes. */
  x: number;
  y: number;
  vertical: boolean;
  /** Set below its line (a branch runs up through the spot above). */
  below: boolean;
  /** The estimated bounding box of the rendered text. */
  box: Box;
}

/**
 * Where an edge's label is drawn. A label sits above its line unless a line runs up through that
 * spot (a branch leaving the junction upwards, say); then it goes below.
 */
export function placeLabel(r: Routed, routed: Routed[]): LabelPlacement {
  const label = r.edge.label ?? "";
  const spot = labelSpot(ownRuns(r, routed), label);
  const w = label.length * LABEL_CHAR_W;
  const half = w / 2;
  const below =
    !spot.vertical &&
    routed.some(({ pts }) =>
      pts.some((p, k) => {
        const q = pts[k + 1];
        if (!q || Math.abs(p[0] - q[0]) > 0.5) return false;
        return (
          p[0] > spot.x - half - 2 &&
          p[0] < spot.x + half + 2 &&
          Math.min(p[1], q[1]) < spot.y - 2 &&
          Math.max(p[1], q[1]) > spot.y - 16
        );
      }),
    );
  if (spot.vertical)
    return {
      x: spot.x + 5,
      y: spot.y,
      vertical: true,
      below: false,
      box: { x: spot.x + 5, y: spot.y - LABEL_H / 2, w, h: LABEL_H },
    };
  const y = below ? spot.y + LABEL_OFFSET : spot.y - LABEL_OFFSET;
  return {
    x: spot.x,
    y,
    vertical: false,
    below,
    box: { x: spot.x - half, y: below ? y : y - LABEL_H, w, h: LABEL_H },
  };
}

function NodeShape({ n, b }: { n: DiagramNode; b: Box }) {
  const kind = n.kind ?? "compute";
  const cls = `dg-node dg-${kind}${n.optional ? " dg-optional" : ""}`;
  const lines = n.label.split("\n");
  const cx = b.x + b.w / 2;
  const total = lines.length + (n.sub ? 0.85 : 0);
  const lh = 14;
  let y = b.y + b.h / 2 - ((total - 1) * lh) / 2;
  if (kind === "store") y += 3;
  const textNodes = lines.map((line, i) => (
    <text
      key={line}
      x={cx}
      y={y + i * lh}
      className="dg-label"
      textAnchor="middle"
      dominantBaseline="central"
    >
      {line}
    </text>
  ));
  const subNode = n.sub ? (
    <text
      x={cx}
      y={y + (lines.length - 1) * lh + 14}
      className="dg-sub"
      textAnchor="middle"
      dominantBaseline="central"
    >
      {n.sub}
    </text>
  ) : null;
  let shape: ReactNode;
  if (kind === "store") {
    const ry = 5;
    const { x, y: top, w, h } = b;
    shape = (
      <>
        <path
          className={cls}
          d={`M${x} ${top + ry} A${w / 2} ${ry} 0 0 1 ${x + w} ${top + ry} V${top + h - ry} A${w / 2} ${ry} 0 0 1 ${x} ${top + h - ry} Z`}
        />
        <path
          className={`${cls} dg-lid`}
          d={`M${x} ${top + ry} A${w / 2} ${ry} 0 0 0 ${x + w} ${top + ry}`}
        />
      </>
    );
  } else if (kind === "queue") {
    shape = (
      <rect
        className={cls}
        x={b.x}
        y={b.y}
        width={b.w}
        height={b.h}
        rx={b.h / 2}
      />
    );
  } else if (kind === "port") {
    shape = (
      <>
        <rect className={cls} x={b.x} y={b.y} width={b.w} height={b.h} rx={3} />
        <rect
          className={`${cls} dg-lid`}
          x={b.x + 4}
          y={b.y + 4}
          width={b.w - 8}
          height={b.h - 8}
          rx={2}
        />
      </>
    );
  } else if (kind === "actor") {
    shape = (
      <rect className={cls} x={b.x} y={b.y} width={b.w} height={b.h} rx={4} />
    );
  } else {
    shape = (
      <rect className={cls} x={b.x} y={b.y} width={b.w} height={b.h} rx={8} />
    );
  }
  return (
    <g>
      {shape}
      {textNodes}
      {subNode}
    </g>
  );
}

const LEGEND: { kind: NodeKind; text: string }[] = [
  { kind: "actor", text: "client" },
  { kind: "entry", text: "entry point or trigger" },
  { kind: "compute", text: "role (compute)" },
  { kind: "queue", text: "queue topic" },
  { kind: "store", text: "store" },
  { kind: "package", text: "package" },
  { kind: "port", text: "port (interface)" },
  { kind: "service", text: "service" },
];

/**
 * The legend entries of a diagram: the kinds it uses, in a fixed order. A `service` entry is
 * listed only when the diagram supplies a `legend` (the stack diagrams leave it unlisted), and
 * `legend` can rename any kind for the diagram, so a shape says what it shows there.
 */
export function legendEntries(
  kinds: Set<NodeKind>,
  legend?: Partial<Record<NodeKind, string>>,
): { kind: NodeKind; text: string }[] {
  return LEGEND.filter((l) =>
    l.kind === "service" ? legend?.service !== undefined : kinds.has(l.kind),
  ).map((l) => ({ kind: l.kind, text: legend?.[l.kind] ?? l.text }));
}

export interface DiagramProps {
  spec: DiagramSpec;
  /** The accessible name. */
  title: string;
  /** A sentence or two of text alternative; the connections are appended automatically. */
  description: string;
  /** The example stack the diagram matches, shown under it. */
  stack?: string;
  /** Extra text under the diagram, such as what the dashed parts need. */
  note?: string;
  /** Renames legend entries for this diagram (and lists `service` when given). */
  legend?: Partial<Record<NodeKind, string>>;
}

export function Diagram({
  spec,
  title,
  description,
  stack,
  note,
  legend,
}: DiagramProps) {
  const uid = useId();
  const { width, height, boxes, colX, widths } = layout(spec);
  const routed = route(spec, boxes);
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  const flat = (s: string) => s.replace(/\n/g, " ");
  const connections = spec.edges
    .map(
      (e) =>
        `${flat((byId.get(e.from) as DiagramNode).label)} to ${flat((byId.get(e.to) as DiagramNode).label)}${e.label ? ` (${e.label})` : ""}${e.optional ? ", optional" : ""}`,
    )
    .join("; ");
  const hasOptional =
    spec.nodes.some((n) => n.optional) || spec.edges.some((e) => e.optional);
  const kinds = new Set(spec.nodes.map((n) => n.kind ?? "compute"));
  return (
    <figure className="not-prose my-6 rounded-lg border border-fd-border bg-fd-card/50 p-3">
      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-labelledby={`${uid}t ${uid}d`}
          className="dg-svg mx-auto block h-auto"
          style={{
            width: "100%",
            minWidth: Math.round(width * 0.7),
            maxWidth: width,
          }}
        >
          <title id={`${uid}t`}>{title}</title>
          <desc
            id={`${uid}d`}
          >{`${description} Connections: ${connections}.`}</desc>
          {spec.columns.map((c, i) =>
            c.title ? (
              <text
                key={colX[i]}
                x={(colX[i] ?? 0) + (widths[i] ?? DEFAULT_W) / 2}
                y={13}
                className="dg-head"
                textAnchor="middle"
              >
                {c.title}
              </text>
            ) : null,
          )}
          {routed.map(({ edge, pts }) => {
            const last = pts[pts.length - 1] as Pt;
            const prev = pts[pts.length - 2] as Pt;
            const first = pts[0] as Pt;
            const second = pts[1] as Pt;
            return (
              <g
                key={`e${edge.from}-${edge.to}`}
                className={`dg-edge${edge.optional ? " dg-optional" : ""}`}
              >
                <path d={pathOf(pts)} fill="none" className="dg-line" />
                <path d={arrow(last, prev)} className="dg-head-fill" />
                {edge.both ? (
                  <path d={arrow(first, second)} className="dg-head-fill" />
                ) : null}
              </g>
            );
          })}
          {junctions(routed).map(([x, y]) => (
            <circle
              key={`j${x.toFixed(1)},${y.toFixed(1)}`}
              cx={x}
              cy={y}
              r={2.6}
              className="dg-head-fill"
            />
          ))}
          {spec.nodes.map((n) => (
            <NodeShape key={n.id} n={n} b={boxes.get(n.id) as Box} />
          ))}
          {routed.map((r) => {
            const { edge } = r;
            if (!edge.label) return null;
            const place = placeLabel(r, routed);
            return (
              <text
                key={`t${edge.from}-${edge.to}`}
                x={place.x}
                y={place.y}
                className="dg-edge-label"
                textAnchor={place.vertical ? "start" : "middle"}
                dominantBaseline={
                  place.vertical ? "central" : place.below ? "hanging" : "auto"
                }
              >
                {edge.label}
              </text>
            );
          })}
        </svg>
      </div>
      <ul
        className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fd-muted-foreground"
        aria-hidden="true"
      >
        {legendEntries(kinds, legend).map((l) => (
          <li key={l.kind} className="flex items-center gap-1.5">
            <span className={`dg-swatch dg-${l.kind}`} />
            {l.text}
          </li>
        ))}
        {hasOptional ? (
          <li className="flex items-center gap-1.5">
            <span className="dg-swatch dg-compute dg-optional" />
            optional
          </li>
        ) : null}
      </ul>
      {stack || note ? (
        <figcaption className="mt-2 text-sm text-fd-muted-foreground">
          {stack ? (
            <>
              Matches <code>{stack}</code>.{" "}
            </>
          ) : null}
          {note}
        </figcaption>
      ) : null}
    </figure>
  );
}
