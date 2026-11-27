import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main, ok, parseFlags } from "./lib.mjs";
import { listEntries } from "./logs.mjs";

export const probe = {
  name: "load",
  description: "bounded grouped Firestore ingest load",
  run,
};
export const MAX_EVENTS = 5000;
const keys = ["server_name", "browser.name", "os.name", "runtime.name"];
const profiles = {
  hot: { events: 200, issues: 1, concurrency: 8, cardinality: 4, size: 1024 },
  spread: {
    events: 200,
    issues: 20,
    concurrency: 8,
    cardinality: 4,
    size: 1024,
  },
  wide: { events: 20, issues: 1, concurrency: 4, cardinality: 4, size: 800000 },
};

export function options(flags, config) {
  if (
    !flags.project ||
    !flags.stack ||
    flags.disposable !== true ||
    flags.project !== config.project ||
    flags.stack !== config.stack
  )
    throw new Error(
      "Explicit --project, --stack and --disposable are required",
    );
  const profile = flags.profile ?? "hot";
  if (!Object.hasOwn(profiles, profile))
    throw new Error("Unknown load profile");
  const base = profiles[profile];
  const integer = (name, fallback, max) => {
    const n = Number(flags[name] ?? fallback);
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw new RangeError(`Invalid --${name}`);
    return n;
  };
  const events = integer("events", base.events, MAX_EVENTS);
  const issues = integer("issues", base.issues, Math.min(100, events));
  if ((profile === "hot" || profile === "wide") && issues !== 1)
    throw new RangeError(`${profile} needs one issue`);
  const size = integer("size", base.size, 900000);
  const metricWaitSec = Number(flags["metric-wait"] ?? 0);
  if (
    !Number.isInteger(metricWaitSec) ||
    metricWaitSec < 0 ||
    metricWaitSec > 600
  )
    throw new RangeError("Invalid --metric-wait");
  if (events * size > 128 * 1024 * 1024)
    throw new RangeError("Workload payload exceeds 128 MiB");
  return {
    profile,
    events,
    issues,
    concurrency: integer("concurrency", base.concurrency, 64),
    cardinality: integer("cardinality", base.cardinality, 10),
    size,
    timeoutMs: integer("timeout", 300, 3600) * 1000,
    metricWaitSec,
    baseline: flags.baseline === true,
  };
}

export function workload(opt, runId, now = Date.now()) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(runId))
    throw new Error("Invalid run id");
  const marker = `fsload-${runId.replace(/[^A-Za-z0-9]/g, "")}`;
  if (marker === "fsload-") throw new Error("Invalid run id");
  return Array.from({ length: opt.events }, (_, i) => {
    const issue = i % opt.issues;
    const value = `v${i % opt.cardinality}`;
    const eventId = randomBytes(16).toString("hex");
    const title = `${marker}-${issue}`;
    const event = {
      event_id: eventId,
      message: title,
      fingerprint: [title],
      level: "error",
      environment: "fs-load",
      release: "fs-load",
      tags: Object.fromEntries(keys.map((key) => [key, value])),
      extra: { padding: "x".repeat(opt.size) },
      timestamp: now / 1000,
      platform: "node",
    };
    const body = `${JSON.stringify({ event_id: eventId, sent_at: new Date(now).toISOString() })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}\n`;
    return { eventId, issue, title, value, body };
  });
}

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

export function checkCounts(work, issues) {
  const expected = new Map();
  for (const e of work) expected.set(e.title, (expected.get(e.title) ?? 0) + 1);
  return [...expected].every(
    ([title, count]) =>
      issues.filter((row) => row.title === title).length === 1 &&
      Number(issues.find((row) => row.title === title)?.count) === count,
  );
}

export function compare(a, b) {
  if (
    a.profile !== b.profile ||
    ["events", "issues", "concurrency", "cardinality", "size"].some(
      (key) => a.options?.[key] !== b.options?.[key],
    )
  )
    throw new Error("Workload parameters do not match");
  const value = (x, key) => x.metrics?.[key] ?? null;
  return [
    "acceptance",
    "ingestEventsPerSecond",
    "p50Ms",
    "p95Ms",
    "p99Ms",
    "endToEndMs",
    "recordedEventsPerSecond",
  ].map((key) => ({
    metric: key,
    baseline: value(a, key),
    current: value(b, key),
    delta:
      value(a, key) === null || value(b, key) === null
        ? null
        : value(b, key) - value(a, key),
  }));
}

async function admin(ctx, issueId, projectId, baseline) {
  if (baseline)
    return {
      indexes: "unavailable (baseline)",
      ttl: "unavailable (baseline)",
      bucket: "unavailable (baseline)",
    };
  if (ctx.flags.local)
    return {
      indexes: "unavailable (emulator)",
      ttl: "unavailable (emulator)",
      bucket: "unavailable (emulator)",
    };
  const root = `https://firestore.googleapis.com/v1/${ctx.names.database("store")}`;
  const indexes = await ctx.http(
    "GET",
    `${root}/collectionGroups/statsFacets/indexes?pageSize=1000`,
  );
  const relevant = (indexes.json?.indexes ?? []).filter((index) => {
    const fields = (index.fields ?? []).filter(
      (f) => f.fieldPath !== "__name__",
    );
    return (
      JSON.stringify(fields.map((f) => [f.fieldPath, f.order])) ===
      JSON.stringify([
        ["key", "ASCENDING"],
        ["count", "DESCENDING"],
        ["value", "ASCENDING"],
      ])
    );
  });
  const ttl = await ctx.http(
    "GET",
    `${root}/collectionGroups/statsHours/fields/expiresAt`,
  );
  const bucket = await ctx.http(
    "GET",
    `${root}/documents/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}/statsHours?pageSize=1`,
  );
  return {
    indexes:
      ok(indexes) && !indexes.json?.nextPageToken
        ? relevant.length > 0 && relevant.every((x) => x.state === "READY")
          ? "pass"
          : "fail"
        : indexes.status === 404
          ? "fail"
          : "unavailable",
    ttl: ok(ttl)
      ? ttl.json?.ttlConfig?.state === "ACTIVE"
        ? "pass"
        : "fail"
      : ttl.status === 404
        ? "fail"
        : "unavailable",
    bucket: ok(bucket)
      ? bucket.json?.documents?.[0]?.fields?.expiresAt?.timestampValue
        ? "pass"
        : "fail"
      : bucket.status === 404
        ? "fail"
        : "unavailable",
  };
}

export async function run(ctx) {
  const opt = options(ctx.flags, ctx.config);
  if (ctx.flags.local && ctx.deps.localOnly !== true)
    throw new Error("--local requires an injected loopback harness");
  const boot = await ctx.bootstrap();
  const ingest = await ctx.url("ingest");
  const api = await ctx.url("api");
  if (
    ctx.flags.local &&
    [ingest, api].some(
      (url) =>
        !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname),
    )
  )
    throw new Error("--local requires loopback services");
  const work = workload(opt, ctx.config.runId, ctx.clock.now());
  const base = `/api/0/projects/${ctx.config.org}/${ctx.config.projectSlug}/issues/`;
  const started = ctx.clock.now();
  const timings = [];
  const sent = await ctx.pool(work, opt.concurrency, async (event) => {
    const at = ctx.clock.now();
    const response = await ctx.http(
      "POST",
      `${ingest}/api/${boot.projectId}/envelope/?sentry_key=${encodeURIComponent(boot.publicKey)}`,
      { token: "none", body: event.body },
    );
    timings.push(ctx.clock.now() - at);
    return ok(response);
  });
  const accepted = sent.filter(Boolean).length;
  const ingestMs = ctx.clock.now() - started;
  let issues = [];
  try {
    issues = await ctx.poll(
      "load drain",
      async () => {
        const response = await ctx.http("GET", `${api}${base}?limit=100`, {
          token: boot.token,
        });
        if (!ok(response) || !Array.isArray(response.json)) return undefined;
        const rows = response.json.filter((row) =>
          work.some((event) => event.title === row.title),
        );
        return checkCounts(work, rows) ? rows : undefined;
      },
      { timeoutMs: opt.timeoutMs, intervalMs: 1000 },
    );
  } catch {
    /* report a timed-out load, never a pass */
  }
  const drain = ctx.clock.now() - started;
  let stats = opt.baseline ? "unavailable (baseline)" : "pass";
  let facets = opt.baseline ? "unavailable (baseline)" : "pass";
  let events = issues.length ? "pass" : "fail";
  for (const issue of issues) {
    const wanted = new Set(
      work.filter((e) => e.title === issue.title).map((e) => e.eventId),
    );
    const found = [];
    let cursor;
    do {
      const query = new URLSearchParams({
        limit: "100",
        ...(cursor ? { cursor } : {}),
      });
      const page = await ctx.http(
        "GET",
        `${api}/api/0/issues/${issue.id}/events/?${query}`,
        { token: boot.token },
      );
      if (!ok(page) || !Array.isArray(page.json)) {
        events = "fail";
        break;
      }
      found.push(...page.json.map((row) => row.eventID));
      const next = /rel="next"; results="true"; cursor="([^"]+)"/.exec(
        page.headers.get("link") ?? "",
      )?.[1];
      if (next && (next === cursor || found.length > wanted.size)) {
        events = "fail";
        break;
      }
      cursor = next;
    } while (cursor);
    if (
      found.length !== wanted.size ||
      new Set(found).size !== wanted.size ||
      found.some((id) => !wanted.has(id))
    )
      events = "fail";
  }
  if (!opt.baseline)
    for (const issue of issues) {
      const expected = work.filter((event) => event.title === issue.title);
      const detail = await ctx.http("GET", `${api}/api/0/issues/${issue.id}/`, {
        token: boot.token,
      });
      const points = detail.json?.stats?.["24h"];
      if (
        !ok(detail) ||
        !Array.isArray(points) ||
        points.reduce((n, point) => n + Number(point[1]), 0) !== expected.length
      )
        stats = "fail";
      const tags = await ctx.http(
        "GET",
        `${api}/api/0/issues/${issue.id}/tags/`,
        { token: boot.token },
      );
      for (const key of keys) {
        const facet = tags.json?.find?.((row) => row.key === key);
        const expectedCounts = new Map();
        for (const e of expected)
          expectedCounts.set(e.value, (expectedCounts.get(e.value) ?? 0) + 1);
        const ranked = [...expectedCounts].sort(
          ([a, ac], [b, bc]) => bc - ac || (a < b ? -1 : a > b ? 1 : 0),
        );
        if (
          !ok(tags) ||
          !facet ||
          Number(facet.totalValues) !== expected.length ||
          facet.topValues?.length !== expectedCounts.size ||
          facet.topValues.some(
            (value, i) =>
              ranked[i]?.[0] !== value.value ||
              ranked[i]?.[1] !== Number(value.count),
          )
        )
          facets = "fail";
      }
    }
  if (!issues.length && !opt.baseline) stats = facets = "fail";
  const controls = issues.length
    ? await admin(ctx, issues[0].id, boot.projectId, opt.baseline)
    : { indexes: "unavailable", ttl: "unavailable", bucket: "unavailable" };
  let aborted = "unavailable";
  let retries = "unavailable";
  let redeliveries = "unavailable";
  let deadLetters = "unavailable";
  let firestoreReads = "unavailable";
  let firestoreWrites = "unavailable";
  const measurementEnd = ctx.clock.now();
  if (!ctx.flags.local && opt.metricWaitSec)
    await ctx.clock.sleep(opt.metricWaitSec * 1000);
  if (!opt.baseline && !ctx.flags.local) {
    const scoped = {
      ...ctx,
      flags: { ...ctx.flags, since: new Date(started).toISOString() },
    };
    const logs = await listEntries(
      scoped,
      ["consumer", "record"],
      '(textPayload:"Firestore transaction aborted" OR textPayload:"Firestore transaction retrying" OR textPayload:"Pub/Sub push redelivery")',
      1000,
    );
    if (ok(logs) && logs.entries.length < 1000) {
      const text = (entry) =>
        String(entry.textPayload ?? entry.jsonPayload?.message ?? "");
      retries = logs.entries.filter((entry) =>
        text(entry).includes("Firestore transaction retrying"),
      ).length;
      aborted =
        retries +
        logs.entries.filter((entry) =>
          text(entry).includes("Firestore transaction aborted"),
        ).length;
      redeliveries = logs.entries.filter((entry) =>
        text(entry).includes("Pub/Sub push redelivery"),
      ).length;
    } else aborted = retries = redeliveries = "unavailable or truncated";
  }
  if (!ctx.flags.local) {
    const end = new Date(measurementEnd).toISOString();
    const start = new Date(started - 60000).toISOString();
    const sample = async (filter) => {
      const query = new URLSearchParams({
        filter,
        "interval.startTime": start,
        "interval.endTime": end,
        "aggregation.alignmentPeriod": "60s",
        "aggregation.perSeriesAligner": "ALIGN_SUM",
      });
      const response = await ctx.http(
        "GET",
        `https://monitoring.googleapis.com/v3/projects/${ctx.config.project}/timeSeries?${query}`,
      );
      const series = response.json?.timeSeries;
      if (
        !(
          ok(response) &&
          Array.isArray(series) &&
          series.length &&
          !response.json?.nextPageToken
        )
      )
        return "unavailable";
      const values = series
        .flatMap((row) => row.points ?? [])
        .map((point) => Number(point.value?.int64Value));
      return values.length && values.every(Number.isFinite)
        ? values.reduce((a, b) => a + b, 0)
        : "unavailable";
    };
    deadLetters = await sample(
      `metric.type="pubsub.googleapis.com/subscription/dead_letter_message_count" AND resource.type="pubsub_subscription" AND (resource.labels.subscription_id="${ctx.config.stack}-shared" OR resource.labels.subscription_id="${ctx.config.stack}-record")`,
    );
    const firestoreFilter = (metric) =>
      `metric.type="firestore.googleapis.com/document/${metric}_ops_count" AND resource.type="firestore.googleapis.com/Database" AND resource.labels.database_id="${ctx.names.databaseId("store")}"`;
    [firestoreReads, firestoreWrites] = await Promise.all([
      sample(firestoreFilter("read")),
      sample(firestoreFilter("write")),
    ]);
  }
  const metrics = {
    acceptance: accepted / work.length,
    ingestMs,
    ingestEventsPerSecond: ingestMs > 0 ? (accepted * 1000) / ingestMs : null,
    p50Ms: percentile(timings, 0.5),
    p95Ms: percentile(timings, 0.95),
    p99Ms: percentile(timings, 0.99),
    endToEndMs: drain,
    recordedEventsPerSecond:
      drain > 0 && issues.length === opt.issues
        ? (work.length * 1000) / drain
        : null,
    transactionAborts: aborted,
    transactionRetries: retries,
    redeliveries,
    deadLetters,
    firestoreReads,
    firestoreWrites,
  };
  const checks = {
    counts: issues.length === opt.issues ? "pass" : "fail",
    events,
    stats,
    facets,
    ...controls,
  };
  const result = {
    version: 1,
    profile: opt.profile,
    options: opt,
    runId: ctx.config.runId,
    startedAt: new Date(started).toISOString(),
    measuredUntil: new Date(measurementEnd).toISOString(),
    metrics,
    checks,
  };
  const path = resolve(
    ctx.config.stateDir,
    `fs-load-${ctx.config.runId}-${opt.profile}.json`,
  );
  if (ctx.deps.writeState)
    await ctx.deps.writeState(path, JSON.stringify(result, null, 2));
  else {
    await mkdir(ctx.config.stateDir, { recursive: true });
    await writeFile(path, `${JSON.stringify(result, null, 2)}\n`, {
      flag: "wx",
    });
  }
  ctx.report.info(
    "load metrics",
    `accepted ${accepted}/${work.length}; p50/p95/p99 ${metrics.p50Ms}/${metrics.p95Ms}/${metrics.p99Ms} ms; complete ${drain} ms`,
  );
  const print = ctx.deps.print ?? console.log;
  print(
    `Metric | Value\n${Object.entries(metrics)
      .map(([name, value]) => `${name} | ${value}`)
      .join("\n")}`,
  );
  ctx.report.check(
    "load accepted",
    accepted === work.length,
    `${accepted}/${work.length}`,
  );
  for (const [name, status] of Object.entries(checks)) {
    if (status === "pass") ctx.report.pass(name);
    else if (status === "fail") ctx.report.fail(name);
    else ctx.report.skip(name, status);
  }
  ctx.report.info("load result", path);
  for (const name of [
    "transactionAborts",
    "transactionRetries",
    "redeliveries",
    "deadLetters",
    "firestoreReads",
    "firestoreWrites",
  ])
    if (typeof metrics[name] === "string") ctx.report.skip(name, metrics[name]);
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { flags, positional } = parseFlags(process.argv.slice(2));
  if (flags.compare) {
    const paths = [flags.compare, ...positional];
    if (paths.length !== 2 || paths.some((path) => typeof path !== "string"))
      throw new Error("Use --compare baseline.json current.json");
    console.table(
      compare(
        JSON.parse(await readFile(paths[0], "utf8")),
        JSON.parse(await readFile(paths[1], "utf8")),
      ),
    );
  } else process.exit(await main([probe]));
}
