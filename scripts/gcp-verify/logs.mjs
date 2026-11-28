import { fileURLToPath } from "node:url";
import { main, ok } from "./lib.mjs";

/**
 * Reads Cloud Logging of the run's Cloud Run services (needs `roles/logging.viewer`). Two uses in
 * G8 run 2: the push envelope field names (the `consumer` and `record` services log them at debug
 * level when `ERRTRAQ_LOG_LEVEL=debug` is set, names only, which is the only way to see whether a
 * real push carries `orderingKey` and `deliveryAttempt`), and a scan of warnings and errors for
 * Cloud SQL login, certificate and connection failures. Logging lags by seconds; reads poll.
 */
export const probe = {
  name: "logs",
  description:
    "push envelope field names and Cloud SQL error classes from Cloud Logging",
  run,
};

const DEFAULT_WINDOW_MS = 3 * 3_600_000;

const since = (ctx) =>
  typeof ctx.flags.since === "string"
    ? new Date(ctx.flags.since).toISOString()
    : new Date(ctx.clock.now() - DEFAULT_WINDOW_MS).toISOString();

/** Entries of the given services, newest first; `limit` is the page size. */
export async function listEntries(
  ctx,
  services,
  extra,
  limit = 300,
  allPages = false,
) {
  const names = services
    .map((fn) => `"${ctx.config.stack}-${fn}"`)
    .join(" OR ");
  const filter = [
    'resource.type="cloud_run_revision"',
    `resource.labels.service_name=(${names})`,
    `timestamp>="${since(ctx)}"`,
    extra,
  ]
    .filter(Boolean)
    .join(" AND ");
  const entries = [];
  const tokens = new Set();
  let pageToken;
  for (let page = 0; page < (allPages ? 100 : 1); page++) {
    const response = await ctx.http(
      "POST",
      "https://logging.googleapis.com/v2/entries:list",
      {
        json: {
          resourceNames: [`projects/${ctx.config.project}`],
          filter,
          orderBy: "timestamp desc",
          pageSize: limit,
          ...(pageToken ? { pageToken } : {}),
        },
      },
    );
    if (!ok(response))
      return { status: response.status, entries: [], incomplete: false };
    entries.push(...(response.json?.entries ?? []));
    const next = response.json?.nextPageToken;
    if (!allPages || !next)
      return { status: response.status, entries, incomplete: false };
    if (typeof next !== "string" || tokens.has(next))
      return { status: response.status, entries, incomplete: true };
    tokens.add(next);
    pageToken = next;
  }
  return { status: 200, entries, incomplete: true };
}

const text = (entry) =>
  String(entry.textPayload ?? entry.jsonPayload?.message ?? "");

// Compare RFC 3339 instants without losing the sub-millisecond digits.
function timestampParts(value) {
  const match =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/i.exec(
      value ?? "",
    );
  if (!match) return [0, 0];
  return [
    Date.parse(`${match[1]}${match[3]}`),
    Number((match[2] ?? "").padEnd(9, "0")),
  ];
}

const severityRank = (severity) =>
  ({
    DEFAULT: 0,
    DEBUG: 100,
    INFO: 200,
    NOTICE: 300,
    WARNING: 400,
    ERROR: 500,
    CRITICAL: 600,
    ALERT: 700,
    EMERGENCY: 800,
  })[severity] ?? (typeof severity === "number" ? severity : 0);

// Cloud Run may split an inspect object into separate entries. Only join contiguous lines
// from the same revision and instance; retain complete JSON and single-entry messages.
export function assembleEntries(entries) {
  const ordered = [...entries].sort((a, b) => {
    const [aSeconds, aNanos] = timestampParts(a.timestamp);
    const [bSeconds, bNanos] = timestampParts(b.timestamp);
    return (
      aSeconds - bSeconds ||
      aNanos - bNanos ||
      String(a.insertId ?? "").localeCompare(String(b.insertId ?? ""))
    );
  });
  const result = [];
  const pending = new Map();
  for (const entry of ordered) {
    const revision = entry.resource?.labels?.revision_name;
    const instance = entry.labels?.instanceId;
    const key =
      revision && instance ? JSON.stringify([revision, instance]) : undefined;
    const line = entry.textPayload;
    const current = key && pending.get(key);
    if (current && typeof line === "string" && !line.includes("\n")) {
      current.textPayload += `\n${line}`;
      if (severityRank(entry.severity) > severityRank(current.severity))
        current.severity = entry.severity;
      if (/^}\s*$/.test(line)) pending.delete(key);
      continue;
    }
    if (key) pending.delete(key);
    const copy = { ...entry };
    result.push(copy);
    if (
      key &&
      typeof line === "string" &&
      !line.includes("\n") &&
      /\{\s*$/.test(line)
    )
      pending.set(key, copy);
  }
  return result;
}

/** The quoted names of `<key>: [ ... ]` in util.inspect output, or the array of a JSON payload. */
export function fieldNames(entry, key) {
  const json = entry.jsonPayload?.[key];
  if (Array.isArray(json)) return json.map(String);
  const match = new RegExp(`${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(text(entry));
  if (!match) return [];
  return [...match[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]);
}

export async function envelopeFields(ctx) {
  const { report } = ctx;
  for (const fn of ["consumer", "record"]) {
    let found;
    try {
      found = await ctx.poll(
        `${fn} envelope log`,
        async () => {
          const listed = await listEntries(
            ctx,
            [fn],
            '(logName:"%2Fstdout" OR logName:"%2Fstderr" OR jsonPayload.message="Pub/Sub push envelope fields")',
            300,
          );
          if (listed.status !== 200) return { failed: listed.status };
          const entries = assembleEntries(listed.entries).filter((entry) =>
            text(entry).includes("Pub/Sub push envelope fields"),
          );
          return entries.length ? { ...listed, entries } : undefined;
        },
        { timeoutMs: Number(ctx.flags.wait ?? 120) * 1000, intervalMs: 10_000 },
      );
    } catch {
      found = undefined;
    }
    if (!found || found.failed) {
      report.fail(
        `${fn}: push envelope field names logged`,
        found?.failed
          ? `Cloud Logging answered ${found.failed}`
          : "no entry; is ERRTRAQ_LOG_LEVEL=debug set on the service and has a message been pushed since?",
      );
      continue;
    }
    const envelope = new Set();
    const message = new Set();
    for (const entry of found.entries) {
      for (const name of fieldNames(entry, "envelopeFields"))
        envelope.add(name);
      for (const name of fieldNames(entry, "messageFields")) message.add(name);
    }
    const leaked = found.entries.filter((entry) =>
      /projects\/|sha256:|eyJ|@/.test(text(entry)),
    );
    report.check(
      `${fn}: the log carries field names only`,
      leaked.length === 0,
      () => `${leaked.length} entries look like they carry values`,
    );
    report.info(
      `${fn}: ${found.entries.length} envelope log entries`,
      `envelope fields [${[...envelope].sort().join(", ")}], message fields [${[...message].sort().join(", ")}]`,
    );
    report.info(
      `${fn}: deliveryAttempt in the push body`,
      envelope.has("deliveryAttempt") ? "present" : "absent",
    );
    report.info(
      `${fn}: orderingKey in the push body`,
      message.has("orderingKey") ? "present" : "absent",
    );
  }
}

/** First matching class wins; the order is most specific first. */
export const ERROR_CLASSES = [
  [
    "login",
    /28P01|password authentication failed|Cloud SQL login token|no pg_hba|IAM authentication/i,
  ],
  [
    "tls",
    /self[- ]signed|certificate|unable to verify|ERR_TLS|hostname\/IP|altnames/i,
  ],
  [
    "privilege",
    /42501|permission denied|must be owner|insufficient privilege/i,
  ],
  [
    "connect",
    /ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENOENT|ECONNRESET|connection terminated|timeout/i,
  ],
];

export function classify(line) {
  for (const [name, pattern] of ERROR_CLASSES)
    if (pattern.test(line)) return name;
  return "other";
}

export async function sqlErrors(ctx) {
  const { report } = ctx;
  const listed = await listEntries(
    ctx,
    ["ingest", "api", "consumer", "record", "cron", "bootstrap"],
    '(severity>=WARNING OR logName:"%2Fstdout" OR logName:"%2Fstderr")',
    500,
    true,
  );
  if (
    !report.check(
      "Cloud Logging is readable",
      listed.status === 200,
      `status ${listed.status}`,
    )
  )
    return;
  if (listed.incomplete)
    report.fail(
      "Cloud Logging results complete",
      "pagination did not finish; narrow --since and retry",
    );
  const counts = { login: 0, tls: 0, privilege: 0, connect: 0, other: 0 };
  const sample = new Map();
  const entries = assembleEntries(listed.entries);
  let included = 0;
  for (const entry of entries) {
    const line = text(entry) || JSON.stringify(entry.jsonPayload ?? {});
    const kind = classify(line);
    if (
      severityRank(entry.severity) < 400 &&
      kind === "other" &&
      !/error/i.test(line)
    )
      continue;
    included++;
    counts[kind]++;
    if (!sample.has(kind)) sample.set(kind, line.slice(0, 160));
  }
  report.info(
    "warnings, errors and recognized failure messages since the start of the window",
    `${included} entries: ${Object.entries(counts)
      .map(([name, count]) => `${name} ${count}`)
      .join(", ")}`,
  );
  for (const [kind, line] of sample) report.info(`first ${kind} entry`, line);
  for (const kind of ["login", "tls", "privilege"]) {
    if (listed.incomplete && counts[kind] === 0)
      report.skip(`no ${kind} failures logged`, "scan incomplete");
    else
      report.check(
        `no ${kind} failures logged`,
        counts[kind] === 0,
        () => `${counts[kind]} entries`,
      );
  }
  report.info(
    "connection errors",
    counts.connect === 0
      ? listed.incomplete
        ? "unknown (scan incomplete)"
        : "none"
      : `${counts.connect} (can be a cold Direct VPC interface or an idle socket; read the sample)`,
  );
}

async function run(ctx) {
  const steps = { envelope: envelopeFields, errors: sqlErrors };
  for (const name of String(ctx.flags.only ?? "errors,envelope").split(","))
    if (steps[name]) await steps[name](ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
