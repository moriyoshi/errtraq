import { describe, expect, it } from "vitest";
import { conceptDiagrams } from "./concept-diagrams";
import {
  type Box,
  type DiagramSpec,
  junctions,
  LABEL_CHAR_W,
  layout,
  legendEntries,
  type Pt,
  placeLabel,
  route,
} from "./diagram";
import { stackDiagrams } from "./stack-diagrams";

/**
 * A deterministic stand-in for the browser check of the docs diagrams: the same pure layout,
 * routing and label placement the component renders with, asserted against the owner's layout
 * rules. No DOM, no browser. Label boxes use the component's own estimate (LABEL_CHAR_W units a
 * character).
 */

/** Tolerances, in SVG units. */
const BOX_MARGIN = 2; // a line may graze a box side; it may not enter by more than this
const LANE_CLEARANCE = 12; // vertical runs keep this far from a node side
const COLLINEAR_OVERLAP = 2; // different edges may overlap collinearly by at most this
const CENTRE_TOLERANCE = 0.5; // a lone lane sits at the gap's centre within this
const JUNCTION_R = 2.6; // the radius the component draws a junction dot with
const EDGE_TOL = 0.5; // for treating a segment as axis-aligned

interface Seg {
  /** "from -> to" of the owning edge. */
  edge: string;
  fan?: string;
  a: Pt;
  b: Pt;
}

const horizontal = (s: Seg) => Math.abs(s.a[1] - s.b[1]) < EDGE_TOL;
const vertical = (s: Seg) => Math.abs(s.a[0] - s.b[0]) < EDGE_TOL;
const f = (v: number) => v.toFixed(1);

/** Does an axis-aligned segment pass through the interior of a box (inset by `inset`)? */
function segHitsBox(s: Seg, b: Box, inset: number): boolean {
  const x0 = b.x + inset;
  const x1 = b.x + b.w - inset;
  const y0 = b.y + inset;
  const y1 = b.y + b.h - inset;
  if (horizontal(s))
    return (
      s.a[1] > y0 &&
      s.a[1] < y1 &&
      Math.max(s.a[0], s.b[0]) > x0 &&
      Math.min(s.a[0], s.b[0]) < x1
    );
  return (
    s.a[0] > x0 &&
    s.a[0] < x1 &&
    Math.max(s.a[1], s.b[1]) > y0 &&
    Math.min(s.a[1], s.b[1]) < y1
  );
}

function boxesOverlap(p: Box, q: Box): boolean {
  return (
    p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h
  );
}

function circleHitsBox(c: Pt, r: number, b: Box): boolean {
  const dx = Math.max(b.x - c[0], 0, c[0] - (b.x + b.w));
  const dy = Math.max(b.y - c[1], 0, c[1] - (b.y + b.h));
  return dx * dx + dy * dy < r * r;
}

export function checkDiagram(spec: DiagramSpec) {
  const L = layout(spec);
  const routed = route(spec, L.boxes);
  const nodes = spec.nodes.map((n) => ({
    id: n.id,
    box: L.boxes.get(n.id) as Box,
  }));
  const name = (r: (typeof routed)[number]) => `${r.edge.from} -> ${r.edge.to}`;
  const segs: Seg[] = routed.flatMap((r) =>
    r.pts.slice(0, -1).map(
      (a, i): Seg => ({
        edge: name(r),
        fan: r.fan,
        a,
        b: r.pts[i + 1] as Pt,
      }),
    ),
  );
  const dots = junctions(routed);
  const labels = routed
    .filter((r) => r.edge.label)
    .map((r) => ({
      r,
      title: `label "${r.edge.label}" of ${name(r)}`,
      place: placeLabel(r, routed),
    }));

  const problems: Record<string, string[]> = {
    "lines stay out of boxes": [],
    "labels avoid boxes, other lines and junctions": [],
    "vertical lanes keep clear of node sides": [],
    "edges of different fan-outs do not overlap": [],
    "fan-out branch points and lone lanes sit in their gap": [],
    "everything lies inside the viewBox": [],
  };

  // 1. No edge segment passes through a node box (ends excepted: the inset lets a line touch the
  // side it starts or ends at).
  for (const s of segs)
    for (const n of nodes)
      if (segHitsBox(s, n.box, BOX_MARGIN))
        problems["lines stay out of boxes"]?.push(
          `edge ${s.edge}: segment ${f(s.a[0])},${f(s.a[1])} to ${f(s.b[0])},${f(s.b[1])} passes through node ${n.id}`,
        );

  // 2. Labels: not on a node box, not on any edge segment (another edge's or its own), not on a
  // junction dot (this includes the edge's own shared trunk junction).
  for (const l of labels) {
    const b = l.place.box;
    for (const n of nodes)
      if (boxesOverlap(b, n.box))
        problems["labels avoid boxes, other lines and junctions"]?.push(
          `${l.title} overlaps node ${n.id}`,
        );
    for (const s of segs) {
      const hit = horizontal(s)
        ? s.a[1] > b.y + 0.5 &&
          s.a[1] < b.y + b.h - 0.5 &&
          Math.max(s.a[0], s.b[0]) > b.x &&
          Math.min(s.a[0], s.b[0]) < b.x + b.w
        : s.a[0] > b.x + 0.5 &&
          s.a[0] < b.x + b.w - 0.5 &&
          Math.max(s.a[1], s.b[1]) > b.y &&
          Math.min(s.a[1], s.b[1]) < b.y + b.h;
      if (hit)
        problems["labels avoid boxes, other lines and junctions"]?.push(
          `${l.title} (box x ${f(b.x)}..${f(b.x + b.w)}, y ${f(b.y)}..${f(b.y + b.h)}) overlaps a segment of edge ${s.edge}${s.edge === name(l.r) ? " (its own)" : ""}`,
        );
    }
    for (const d of dots)
      if (circleHitsBox(d, JUNCTION_R, b))
        problems["labels avoid boxes, other lines and junctions"]?.push(
          `${l.title} sits on the junction at ${f(d[0])},${f(d[1])}`,
        );
  }

  // 3. A vertical run beside a node (its y-range overlaps the node's) keeps LANE_CLEARANCE from
  // the node's sides, unless it runs inside the node's own x-span (a top/bottom port).
  for (const s of segs) {
    if (!vertical(s) || Math.abs(s.a[1] - s.b[1]) < 1) continue;
    const x = s.a[0];
    const lo = Math.min(s.a[1], s.b[1]);
    const hi = Math.max(s.a[1], s.b[1]);
    for (const n of nodes) {
      const b = n.box;
      if (!(b.y < hi && b.y + b.h > lo)) continue;
      if (x > b.x && x < b.x + b.w) continue;
      const d = Math.min(Math.abs(b.x - x), Math.abs(b.x + b.w - x));
      if (d < LANE_CLEARANCE)
        problems["vertical lanes keep clear of node sides"]?.push(
          `edge ${s.edge}: vertical run at x=${f(x)} is ${f(d)} from a side of node ${n.id} (needs ${LANE_CLEARANCE})`,
        );
    }
  }

  // 4. Edges that are not one fan-out do not run along each other.
  for (let i = 0; i < segs.length; i++)
    for (let j = i + 1; j < segs.length; j++) {
      const p = segs[i] as Seg;
      const q = segs[j] as Seg;
      if (p.edge === q.edge) continue;
      if (p.fan && p.fan === q.fan) continue;
      if (horizontal(p) !== horizontal(q)) continue;
      const h = horizontal(p);
      const [c, k] = h ? [1, 0] : [0, 1];
      if (Math.abs(p.a[c] - q.a[c]) > EDGE_TOL) continue;
      const o =
        Math.min(Math.max(p.a[k], p.b[k]), Math.max(q.a[k], q.b[k])) -
        Math.max(Math.min(p.a[k], p.b[k]), Math.min(q.a[k], q.b[k]));
      if (o > COLLINEAR_OVERLAP)
        problems["edges of different fan-outs do not overlap"]?.push(
          `edges ${p.edge} and ${q.edge} overlap for ${f(o)} along ${h ? "y" : "x"}=${f(p.a[c])}`,
        );
    }

  // 5. Gaps. A fan-out's branch points lie in a column gap, between its source and its targets;
  // a gap whose bending edges all come from one source has their lane at the gap's centre.
  const gapOf = (x: number) => {
    for (let i = 0; i + 1 < L.colX.length; i++) {
      const left = (L.colX[i] as number) + (L.widths[i] as number);
      const right = L.colX[i + 1] as number;
      if (x > left && x < right) return { i, left, right };
    }
    return undefined;
  };
  for (const d of dots) {
    const g = gapOf(d[0]);
    if (!g)
      problems["fan-out branch points and lone lanes sit in their gap"]?.push(
        `junction at ${f(d[0])},${f(d[1])} is not inside any column gap`,
      );
  }
  const bendingBy = new Map<number, { sources: Set<string>; edges: Seg[] }>();
  for (const r of routed) {
    const p = r.pts;
    if (p.length !== 4) continue;
    const first = p[0] as Pt;
    const second = p[1] as Pt;
    if (Math.abs(first[1] - second[1]) > EDGE_TOL) continue; // same-column jog
    const g = gapOf(second[0]);
    if (!g) {
      problems["fan-out branch points and lone lanes sit in their gap"]?.push(
        `edge ${name(r)}: lane at x=${f(second[0])} is not inside any column gap`,
      );
      continue;
    }
    const e = bendingBy.get(g.i) ?? { sources: new Set(), edges: [] };
    e.sources.add(r.edge.from);
    e.edges.push({ edge: name(r), a: second, b: p[2] as Pt });
    bendingBy.set(g.i, e);
  }
  for (const [i, e] of bendingBy) {
    if (e.sources.size !== 1) continue;
    const left = (L.colX[i] as number) + (L.widths[i] as number);
    const right = L.colX[i + 1] as number;
    const centre = (left + right) / 2;
    for (const s of e.edges)
      if (Math.abs(s.a[0] - centre) > CENTRE_TOLERANCE)
        problems["fan-out branch points and lone lanes sit in their gap"]?.push(
          `edge ${s.edge}: the only bending source of gap ${f(left)}..${f(right)} puts its lane at x=${f(s.a[0])}, not the centre ${f(centre)}`,
        );
  }
  // Fan-out junctions also sit between the fan's source and every target.
  for (const d of dots) {
    for (const r of routed) {
      if (!r.fan) continue;
      const from = L.boxes.get(r.edge.from) as Box;
      const to = L.boxes.get(r.edge.to) as Box;
      const rightwards = from.x < to.x;
      const gapLo = rightwards ? from.x + from.w : to.x + to.w;
      const gapHi = rightwards ? to.x : from.x;
      // Only junctions on this edge's own route concern it.
      const onRoute = r.pts.some((p) => p[0] === d[0] && p[1] === d[1]);
      if (onRoute && !(d[0] > gapLo && d[0] < gapHi))
        problems["fan-out branch points and lone lanes sit in their gap"]?.push(
          `edge ${name(r)}: junction at ${f(d[0])},${f(d[1])} is outside the gap ${f(gapLo)}..${f(gapHi)} between its source and target`,
        );
    }
  }

  // 6. Everything inside the viewBox: nodes, edge points and label boxes.
  const inView = (x0: number, y0: number, x1: number, y1: number) =>
    x0 >= 0 && y0 >= 0 && x1 <= L.width && y1 <= L.height;
  for (const n of nodes)
    if (!inView(n.box.x, n.box.y, n.box.x + n.box.w, n.box.y + n.box.h))
      problems["everything lies inside the viewBox"]?.push(
        `node ${n.id} is outside the ${f(L.width)}x${f(L.height)} viewBox`,
      );
  for (const s of segs)
    for (const P of [s.a, s.b])
      if (!inView(P[0], P[1], P[0], P[1]))
        problems["everything lies inside the viewBox"]?.push(
          `edge ${s.edge}: point ${f(P[0])},${f(P[1])} is outside the viewBox`,
        );
  for (const l of labels) {
    const b = l.place.box;
    if (!inView(b.x, b.y, b.x + b.w, b.y + b.h))
      problems["everything lies inside the viewBox"]?.push(
        `${l.title} (box x ${f(b.x)}..${f(b.x + b.w)}, y ${f(b.y)}..${f(b.y + b.h)}) is outside the ${f(L.width)}x${f(L.height)} viewBox`,
      );
  }
  return problems;
}

describe("diagram legend", () => {
  it("lists the kinds a diagram uses, with the default text", () => {
    expect(legendEntries(new Set(["compute", "store"]))).toEqual([
      { kind: "compute", text: "role (compute)" },
      { kind: "store", text: "store" },
    ]);
  });
  it("leaves service unlisted unless the diagram supplies a legend", () => {
    const kinds = new Set<"service" | "package">(["service", "package"]);
    expect(legendEntries(kinds).map((l) => l.kind)).toEqual(["package"]);
    expect(legendEntries(kinds, { service: "outcome" })).toEqual([
      { kind: "package", text: "package" },
      { kind: "service", text: "outcome" },
    ]);
  });
  it("renames entries for a diagram", () => {
    expect(
      legendEntries(new Set(["package", "port"]), {
        package: "adapter package",
      }),
    ).toEqual([
      { kind: "package", text: "adapter package" },
      { kind: "port", text: "port (interface)" },
    ]);
  });
  it("labels every kind the concept diagrams use", () => {
    for (const [name, props] of Object.entries(conceptDiagrams)) {
      const kinds = new Set(props.spec.nodes.map((n) => n.kind ?? "compute"));
      const listed = legendEntries(kinds, props.legend).map((l) => l.kind);
      for (const k of kinds) expect(listed, `${name}: ${k}`).toContain(k);
    }
  });
});

describe("docs diagram layout", () => {
  it("estimates labels at 5.8 units a character", () => {
    expect(LABEL_CHAR_W).toBe(5.8);
  });

  for (const [name, props] of Object.entries({
    ...stackDiagrams,
    ...conceptDiagrams,
  })) {
    describe(`diagram "${name}"`, () => {
      const problems = checkDiagram(props.spec);
      for (const [rule, found] of Object.entries(problems))
        it(rule, () => {
          expect(found, `${name}: ${rule}`).toEqual([]);
        });
    });
  }
});
