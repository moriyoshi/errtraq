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
  | "service";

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

const NODE_H = 52;
const ROW_GAP = 24;
const COL_GAP = 54;
const PAD_X = 10;
const HEAD_H = 26;
const PAD_Y = 8;
const DEFAULT_W = 128;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Pt = [number, number];

interface Routed {
  edge: DiagramEdge;
  pts: Pt[];
}

function layout(spec: DiagramSpec) {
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
function route(spec: DiagramSpec, boxes: Map<string, Box>): Routed[] {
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
    const items = list
      .map((it) => ({
        ...it,
        v: (want[it.i] as { from: number; to: number })[it.end],
      }))
      .sort((p, q) => p.v - q.v || p.i - q.i);
    for (let j = 1; j < items.length; j++) {
      const prev = items[j - 1] as { v: number };
      const cur = items[j] as { v: number };
      if (cur.v - prev.v < PORT_GAP) cur.v = prev.v + PORT_GAP;
    }
    const over = (items[items.length - 1]?.v ?? 0) - hi;
    if (over > 0) for (const it of items) it.v = Math.max(lo, it.v - over);
    for (const it of items) coord.set(`${it.i}:${it.end}`, it.v);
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

  // Vertical lanes in the gap in front of the target, shared by edges with one source.
  const laneOwners = new Map<string, string[]>();
  spec.edges.forEach((e, i) => {
    const s = sides[i] as { from: Side; to: Side };
    if (s.from !== "r" && s.from !== "l") return;
    const b = boxes.get(e.to) as Box;
    const gapKey =
      s.to === "l" ? `l${Math.round(b.x)}` : `r${Math.round(b.x + b.w)}`;
    const owners = laneOwners.get(gapKey) ?? [];
    if (!owners.includes(e.from)) owners.push(e.from);
    laneOwners.set(gapKey, owners);
  });

  return spec.edges.map((edge, i) => {
    const s = sides[i] as { from: Side; to: Side };
    const p = portPos(i, "from");
    const q = portPos(i, "to");
    if (s.from === "t" || s.from === "b") {
      // Same column: a vertical run, with a jog when the ports differ.
      if (Math.abs(p[0] - q[0]) < 0.5) return { edge, pts: [p, q] };
      const my = (p[1] + q[1]) / 2;
      return { edge, pts: [p, [p[0], my], [q[0], my], q] };
    }
    if (Math.abs(p[1] - q[1]) < 0.5) return { edge, pts: [p, q] };
    const b = boxes.get(edge.to) as Box;
    const gapKey =
      s.to === "l" ? `l${Math.round(b.x)}` : `r${Math.round(b.x + b.w)}`;
    const owners = laneOwners.get(gapKey) ?? [];
    const lane = owners.indexOf(edge.from) - (owners.length - 1) / 2;
    const base = s.to === "l" ? b.x - gap / 2 : b.x + b.w + gap / 2;
    const vx = base + lane * 9;
    return { edge, pts: [p, [vx, p[1]], [vx, q[1]], q] };
  });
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

/** The longest run of the route, where the label goes. */
function labelSpot(pts: Pt[]): { x: number; y: number; vertical: boolean } {
  let best = { len: -1, x: 0, y: 0, vertical: false };
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x1, y1] = pts[i] as Pt;
    const [x2, y2] = pts[i + 1] as Pt;
    const len = Math.hypot(x2 - x1, y2 - y1);
    const vertical = Math.abs(x1 - x2) < 0.5;
    // Horizontal runs read better; a vertical one wins only when it is much longer.
    const score = vertical ? len * 0.5 : len;
    if (score > best.len)
      best = { len: score, x: (x1 + x2) / 2, y: (y1 + y2) / 2, vertical };
  }
  return best;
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
];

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
}

export function Diagram({
  spec,
  title,
  description,
  stack,
  note,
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
          {routed.map(({ edge, pts }, i) => {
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
          {spec.nodes.map((n) => (
            <NodeShape key={n.id} n={n} b={boxes.get(n.id) as Box} />
          ))}
          {routed.map(({ edge, pts }, i) => {
            if (!edge.label) return null;
            const spot = labelSpot(pts);
            return (
              <text
                key={`t${edge.from}-${edge.to}`}
                x={spot.vertical ? spot.x + 5 : spot.x}
                y={spot.vertical ? spot.y : spot.y - 6}
                className="dg-edge-label"
                textAnchor={spot.vertical ? "start" : "middle"}
                dominantBaseline={spot.vertical ? "central" : "auto"}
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
        {LEGEND.filter((l) => kinds.has(l.kind)).map((l) => (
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
