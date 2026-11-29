import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FUNCTIONS, parseState } from "./iam.mjs";
import { main, ok } from "./lib.mjs";

/**
 * Reads Cloud Logging of the run's Cloud Run services (needs `roles/logging.viewer`). Two uses in
 * G8 run 2: the push envelope field names (the `consumer` and `record` services log them at debug
 * level when `ERRTRAQ_LOG_LEVEL=debug` is set, names only, which is the only way to see whether a
 * real push carries `orderingKey` and `deliveryAttempt`), and a scan of warnings and errors for
 * Cloud SQL login, certificate and connection failures. Clean error scans wait for ingestion
 * (60 seconds by default); negative controls poll with --expect. Quota retries and scans are bounded.
 */
export const probe = {
  name: "logs",
  description:
    "push envelope field names and Cloud SQL error classes from Cloud Logging",
  run,
};

const DEFAULT_WINDOW_MS = 3 * 3_600_000;
const SCAN_BUDGET_MS = 120_000;
const POLL_INTERVAL_MS = 10_000;

function secondsFlag(flags, name, fallback, { min = 0, max = 600 } = {}) {
  const raw = flags[name] ?? fallback;
  const value =
    typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < min || value > max)
    throw new Error(`--${name} must be between ${min} and ${max} seconds`);
  return value;
}

function retryAfterMs(response, now) {
  const header = response.headers?.get("retry-after")?.trim();
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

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
  options = {},
) {
  const deadline = Math.min(
    options.deadline ?? Infinity,
    ctx.clock.now() + SCAN_BUDGET_MS,
  );
  const names = services
    .map((fn) => `"${ctx.config.stack}-${fn}"`)
    .join(" OR ");
  const filter =
    options.filter ??
    [
      'resource.type="cloud_run_revision"',
      `resource.labels.service_name=(${names})`,
      `timestamp>="${options.since ?? since(ctx)}"`,
      extra,
    ]
      .filter(Boolean)
      .join(" AND ");
  const entries = [];
  const tokens = new Set();
  let pageToken;
  for (let page = 0; page < (allPages ? 100 : 1); page++) {
    let response;
    let backoff = 1000;
    for (;;) {
      const remaining = deadline - ctx.clock.now();
      if (remaining <= 0)
        return {
          status: 0,
          entries: [],
          incomplete: true,
          reason: "scan time budget exhausted",
        };
      response = await ctx.http(
        "POST",
        "https://logging.googleapis.com/v2/entries:list",
        {
          timeoutMs: Math.min(30_000, remaining),
          json: {
            resourceNames: [`projects/${ctx.config.project}`],
            filter,
            orderBy: "timestamp desc",
            pageSize: limit,
            ...(pageToken ? { pageToken } : {}),
          },
        },
      );
      const throttled =
        response.status === 429 ||
        response.json?.error?.status === "RESOURCE_EXHAUSTED";
      if (!throttled) break;
      const left = deadline - ctx.clock.now();
      const delay = Math.max(backoff, retryAfterMs(response, ctx.clock.now()));
      if (left <= 0 || delay >= left)
        return {
          status: response.status === 200 ? 429 : response.status,
          entries: [],
          incomplete: true,
          reason: "rate limit retry budget exhausted",
        };
      ctx.report.info(
        "Cloud Logging rate limited",
        `retrying in ${delay / 1000} seconds`,
      );
      await ctx.clock.sleep(delay);
      backoff = Math.min(backoff * 2, 30_000);
    }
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

/** Field names, or null if the list is missing, truncated, or malformed. */
export function fieldNames(entry, key) {
  const valid = (value) =>
    Array.isArray(value) &&
    value.every(
      (item) => typeof item === "string" && /^[A-Za-z0-9_]+$/.test(item),
    )
      ? value
      : null;
  if (entry.jsonPayload && Object.hasOwn(entry.jsonPayload, key))
    return valid(entry.jsonPayload[key]);
  const line = text(entry);
  const prefix = "Pub/Sub push envelope fields ";
  const start = line.indexOf(prefix);
  if (start >= 0) {
    const json = line.slice(start + prefix.length);
    const end = json.lastIndexOf(";");
    if (end >= 0) {
      try {
        return valid(JSON.parse(json.slice(0, end))?.[key]);
      } catch {
        return null;
      }
    }
  }
  // Older deployments logged a util.inspect object that Cloud Run may split across entries.
  const match = new RegExp(`${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(line);
  if (!match) return null;
  const contents = match[1].trim();
  if (!contents) return [];
  if (
    !/^(?:(?:"[A-Za-z0-9_]+"|'[A-Za-z0-9_]+')\s*,\s*)*(?:"[A-Za-z0-9_]+"|'[A-Za-z0-9_]+')\s*,?$/.test(
      contents,
    )
  )
    return null;
  return [...contents.matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]);
}

export async function envelopeFields(ctx) {
  const { report } = ctx;
  const wait = secondsFlag(ctx.flags, "wait", 120, { min: 1 });
  const windowStart = since(ctx);
  for (const fn of ["consumer", "record"]) {
    const deadline = ctx.clock.now() + wait * 1000;
    let found;
    while (ctx.clock.now() < deadline) {
      const listed = await listEntries(
        ctx,
        [fn],
        '(logName:"%2Fstdout" OR logName:"%2Fstderr" OR jsonPayload.message="Pub/Sub push envelope fields")',
        300,
        false,
        { deadline, since: windowStart },
      );
      if (listed.status !== 200) {
        found = { failed: listed.status, reason: listed.reason };
        break;
      }
      const entries = assembleEntries(listed.entries).filter((entry) =>
        text(entry).includes("Pub/Sub push envelope fields"),
      );
      if (entries.length) {
        found = { ...listed, entries };
        break;
      }
      const remaining = deadline - ctx.clock.now();
      if (remaining > 0)
        await ctx.clock.sleep(
          Math.min(POLL_INTERVAL_MS, wait * 500, remaining),
        );
    }
    if (!found || found.failed !== undefined) {
      report.fail(
        `${fn}: push envelope field names logged`,
        found?.failed !== undefined
          ? `Cloud Logging answered ${found.failed}${found.reason ? `; ${found.reason}` : ""}`
          : "no entry; is ERRTRAQ_LOG_LEVEL=debug set on the service and has a message been pushed since?",
      );
      continue;
    }
    const leaked = found.entries.filter((entry) =>
      /projects\/|sha256:|eyJ|@/.test(text(entry)),
    );
    if (
      !report.check(
        `${fn}: the log carries field names only`,
        leaked.length === 0,
        () => `${leaked.length} entries look like they carry values`,
      )
    )
      continue;
    const envelope = new Set();
    const message = new Set();
    let malformed = 0;
    for (const entry of found.entries) {
      const envelopeNames = fieldNames(entry, "envelopeFields");
      const messageNames = fieldNames(entry, "messageFields");
      if (!envelopeNames || !messageNames) {
        malformed++;
        continue;
      }
      for (const name of envelopeNames) envelope.add(name);
      for (const name of messageNames) message.add(name);
    }
    if (malformed) {
      report.fail(
        `${fn}: field names could not be parsed`,
        `${malformed} incomplete or malformed entries; retry after log ingestion`,
      );
      continue;
    }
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
    /28P01|password authentication failed|Cloud SQL login token|no pg_hba|IAM authentication|Cloud SQL IAM (?:service account |user )?authentication failed/i,
  ],
  [
    "tls",
    /self[- ]signed|certificate|invalid instance identity|unable to verify|ERR_TLS|hostname\/IP|altnames/i,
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

function reportCheckReadable(listed, report) {
  return report.check(
    "Cloud Logging is readable",
    listed.status === 200,
    `status ${listed.status}${listed.reason ? `; ${listed.reason}` : ""}`,
  );
}

export async function sqlErrors(ctx) {
  const { report } = ctx;
  const expected = ctx.flags.expect;
  if (
    expected !== undefined &&
    !["login", "tls", "identity", "privilege"].includes(expected)
  )
    throw new Error("--expect must be login, tls, identity or privilege");
  const isExpected = (line) =>
    expected === "identity"
      ? line.includes(
          "Cloud SQL server certificate has an invalid instance identity",
        )
      : classify(line) === expected;
  const settle = secondsFlag(ctx.flags, "settle", 60);
  const wait = secondsFlag(ctx.flags, "wait", 120, { min: 1 });
  const windowStart = since(ctx);
  if (!expected) {
    report.info(
      "Cloud Logging settle",
      `waiting ${settle} seconds before the scan; scan budget ${SCAN_BUDGET_MS / 1000} seconds, maximum ${settle + SCAN_BUDGET_MS / 1000} seconds`,
    );
    if (settle) await ctx.clock.sleep(settle * 1000);
  } else
    report.info(
      "Cloud Logging negative control",
      `polling for ${expected} for up to ${wait} seconds`,
    );
  const deadline = ctx.clock.now() + (expected ? wait * 1000 : SCAN_BUDGET_MS);
  let listed;
  for (;;) {
    listed = await listEntries(
      ctx,
      ["ingest", "api", "consumer", "record", "cron", "bootstrap"],
      '(severity>=WARNING OR logName:"%2Fstdout" OR logName:"%2Fstderr")',
      500,
      true,
      { deadline, since: windowStart },
    );
    if (!reportCheckReadable(listed, report)) return;
    const seen = assembleEntries(listed.entries).some((entry) =>
      isExpected(text(entry) || JSON.stringify(entry.jsonPayload ?? {})),
    );
    if (!expected || seen || listed.incomplete || ctx.clock.now() >= deadline)
      break;
    const delay = Math.min(
      POLL_INTERVAL_MS,
      wait * 500,
      deadline - ctx.clock.now(),
    );
    if (delay <= 0) break;
    await ctx.clock.sleep(delay);
    if (ctx.clock.now() >= deadline) break;
  }
  if (listed.incomplete)
    report.fail(
      "Cloud Logging results complete",
      "pagination did not finish; narrow --since and retry",
    );
  const counts = { login: 0, tls: 0, privilege: 0, connect: 0, other: 0 };
  const sample = new Map();
  const entries = assembleEntries(listed.entries);
  let included = 0;
  let identity = 0;
  for (const entry of entries) {
    const line = text(entry) || JSON.stringify(entry.jsonPayload ?? {});
    const kind = classify(line);
    if (
      line.includes(
        "Cloud SQL server certificate has an invalid instance identity",
      )
    )
      identity++;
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
    if (kind === expected || (kind === "tls" && expected === "identity"))
      report.check(
        `expected ${expected} failure logged`,
        (expected === "identity" ? identity : counts[kind]) > 0,
        () => `${expected === "identity" ? identity : counts[kind]} entries`,
      );
    else if (listed.incomplete && counts[kind] === 0)
      report.skip(`no ${kind} failures logged`, "scan incomplete");
    else
      report.check(
        `no ${kind} failures logged`,
        counts[kind] === 0,
        () => `${counts[kind]} entries`,
      );
  }
  if (expected === "identity")
    report.check(
      "no unrelated TLS failures logged",
      counts.tls === identity,
      () => `${counts.tls - identity} entries`,
    );
  report.info(
    "connection errors",
    counts.connect === 0
      ? listed.incomplete
        ? "unknown (scan incomplete)"
        : "none"
      : `${counts.connect} (can be a cold Direct VPC interface or an idle socket; read the sample)`,
  );
}

export function tokenAge(entry) {
  const match = /Pub\/Sub push token verification (\{[^\n]*\});/.exec(
    text(entry),
  );
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    return Number.isInteger(value.ageSeconds) &&
      value.ageSeconds >= -60 &&
      value.ageSeconds <= 31536000 &&
      value.audienceMatch === true
      ? value.ageSeconds
      : null;
  } catch {
    return null;
  }
}

export async function pushTokenAge(ctx) {
  for (const fn of ["consumer", "record"]) {
    const listed = await listEntries(
      ctx,
      [fn],
      '"Pub/Sub push token verification"',
      300,
      true,
    );
    if (!reportCheckReadable(listed, ctx.report)) continue;
    if (listed.incomplete) {
      ctx.report.fail(`${fn}: token age`, "scan incomplete");
      continue;
    }
    const values = listed.entries.map(tokenAge).filter((age) => age !== null);
    if (!values.length)
      ctx.report.fail(
        `${fn}: token age`,
        "no valid verified-token age; check debug logging and delivery",
      );
    else
      ctx.report.info(
        `${fn}: verified push token age`,
        `${values[0]} seconds; audience matched`,
      );
  }
}

export async function coldStarts(ctx) {
  for (const fn of ["consumer", "record", "cron"]) {
    const listed = await listEntries(ctx, [fn], undefined, 500, true);
    if (!reportCheckReadable(listed, ctx.report)) continue;
    if (listed.incomplete) {
      ctx.report.fail(`${fn}: cold start`, "scan incomplete");
      continue;
    }
    const entries = listed.entries
      .filter(
        (e) => e.resource?.labels?.service_name === `${ctx.config.stack}-${fn}`,
      )
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const requests = entries.filter(
      (e) =>
        e.httpRequest?.requestMethod === "POST" &&
        Number(e.httpRequest.status) >= 200 &&
        Number(e.httpRequest.status) < 300 &&
        /^\d+(?:\.\d+)?s$/.test(e.httpRequest.latency ?? ""),
    );
    if (!requests.length) {
      // Say why: nothing at all, only failures, or requests without a latency field.
      const posts = entries.filter(
        (e) => e.httpRequest?.requestMethod === "POST",
      );
      const statuses = [
        ...new Set(posts.map((e) => String(Number(e.httpRequest.status)))),
      ].sort();
      const noLatency = posts.filter(
        (e) => !/^\d+(?:\.\d+)?s$/.test(e.httpRequest.latency ?? ""),
      ).length;
      ctx.report.fail(
        `${fn}: first request`,
        `no successful request with latency in window; ${posts.length} POST request entries (statuses [${statuses.join(", ")}], ${noLatency} without latency); widen --since if 0`,
      );
      continue;
    }
    const first = requests[0];
    ctx.report.info(`${fn}: first request latency`, first.httpRequest.latency);
    if (requests[1])
      ctx.report.info(
        `${fn}: second request latency`,
        requests[1].httpRequest.latency,
      );
    const start = entries.find(
      (e) =>
        text(e).includes("Starting new instance") &&
        e.resource?.labels?.revision_name ===
          first.resource?.labels?.revision_name &&
        e.labels?.instanceId &&
        e.labels.instanceId === first.labels?.instanceId &&
        Date.parse(e.timestamp) <=
          Date.parse(first.timestamp) +
            Number.parseFloat(first.httpRequest.latency) * 1000,
    );
    if (start)
      ctx.report.info(
        `${fn}: startup evidence`,
        "matching revision and instance started by request completion",
      );
    else
      ctx.report.skip(
        `${fn}: startup evidence`,
        "no correlated instance start; latency alone does not prove a cold start",
      );
  }
}

export async function auditUsage(ctx) {
  if (!ctx.config.statePath)
    return ctx.report.fail(
      "audit usage",
      "pass --state <terraform show -json output>",
    );
  const parsed = parseState(
    JSON.parse(
      await (ctx.deps.readFile ?? ((path) => readFile(resolve(path), "utf8")))(
        ctx.config.statePath,
      ),
    ),
  );
  const accounts = new Map(
    FUNCTIONS.map((fn) => [ctx.names.serviceAccount(fn), fn]),
  );
  const filter = [
    `timestamp>=${JSON.stringify(since(ctx))}`,
    ...(typeof ctx.flags.until === "string"
      ? [
          `timestamp<=${JSON.stringify(new Date(ctx.flags.until).toISOString())}`,
        ]
      : []),
    'logName:"%2Fdata_access"',
    `(${[...accounts.keys()].map((email) => `protoPayload.authenticationInfo.principalEmail=${JSON.stringify(email)}`).join(" OR ")})`,
  ].join(" AND ");
  const listed = await listEntries(ctx, [], undefined, 500, true, { filter });
  if (!reportCheckReadable(listed, ctx.report)) return;
  if (listed.incomplete)
    return ctx.report.fail("audit usage", "scan incomplete");
  let total = 0;
  for (const [email, fn] of accounts) {
    const held = new Set(
      parsed.bindings
        .filter((b) => b.member === `serviceAccount:${email}`)
        .flatMap((b) => parsed.roles.get(b.role) ?? []),
    );
    const used = new Set();
    const denied = new Set();
    for (const entry of listed.entries) {
      if (entry.protoPayload?.authenticationInfo?.principalEmail !== email)
        continue;
      for (const auth of entry.protoPayload?.authorizationInfo ?? []) {
        if (
          typeof auth.permission !== "string" ||
          !/^[A-Za-z0-9_.]{1,160}$/.test(auth.permission)
        )
          continue;
        if (auth.granted === true) used.add(auth.permission);
        if (auth.granted === false) denied.add(auth.permission);
      }
    }
    total += used.size + denied.size;
    ctx.report.info(
      `${fn}: audit permissions`,
      `granted [${[...used].sort().join(", ")}]; denied [${[...denied].sort().join(", ")}]; configured custom-role permissions not observed [${[
        ...held,
      ]
        .filter((p) => !used.has(p))
        .sort()
        .join(", ")}]; granted outside custom roles [${[...used]
        .filter((p) => !held.has(p))
        .sort()
        .join(", ")}]`,
    );
  }
  if (!total)
    ctx.report.fail(
      "audit usage",
      "no authorization permissions observed; check audit configuration and ingestion",
    );
  ctx.report.info(
    "audit usage interpretation",
    "observations are incomplete workload evidence; predefined roles and conditional grants require separate review",
  );
}

async function run(ctx) {
  const steps = {
    envelope: envelopeFields,
    errors: sqlErrors,
    token: pushTokenAge,
    cold: coldStarts,
    audit: auditUsage,
  };
  for (const name of String(ctx.flags.only ?? "errors,envelope").split(","))
    if (steps[name]) await steps[name](ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
