#!/usr/bin/env node
// Seeds a running errtraq server with enough varied data to smoke-test every UI screen by hand:
// `pnpm seed:ui` after `pnpm dev:local` (which writes both to .env.local),
// or `pnpm seed:ui -- --dsn <DSN> [--token <JWT>]` after `errtraq dev` printed both.
//
// Plain .mjs on purpose (as packages/ui/e2e/seed.mjs): the SDK reads source context from the file
// the frames name, so the issue pages show real context lines. Events go through the real Sentry
// SDK; with a token the script also uses the API to create releases, set issue statuses and
// cause one regression. Statistics are bucketed by receive time, so every count lands in the
// current hour: sparklines and histograms show one bar, not a history.
import { parseArgs } from "node:util";
import * as Sentry from "@sentry/node";

const USAGE = `Usage: pnpm seed:ui -- --dsn <DSN> [--token <JWT>] [--org default] [--project default] [--api <origin>]

  --dsn      the DSN errtraq dev prints (env ERRTRAQ_DSN; pnpm seed:ui reads
             .env.local, which errtraq dev --write-env writes)
  --token    the JWT errtraq dev prints (env ERRTRAQ_TOKEN); without it only events are sent
  --org      organization slug for the API steps (default: default)
  --project  project slug for the API steps (default: default)
  --api      API origin (default: the DSN's origin)`;

// `pnpm seed:ui -- --dsn ...` passes the `--` through; parseArgs would read it as the end of options.
const argv = process.argv.slice(2);
const { values: args } = parseArgs({
  args: argv[0] === "--" ? argv.slice(1) : argv,
  options: {
    dsn: { type: "string", default: process.env.ERRTRAQ_DSN },
    token: { type: "string", default: process.env.ERRTRAQ_TOKEN },
    org: { type: "string", default: "default" },
    project: { type: "string", default: "default" },
    api: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
if (args.help || !args.dsn) {
  console.log(USAGE);
  process.exit(args.help ? 0 : 2);
}
const api = args.api ?? new URL(args.dsn).origin;

// ---- the cast -------------------------------------------------------------------------------

const RELEASES = ["web@1.0.0", "web@1.1.0", "web@2.0.0"];
const ENVIRONMENTS = ["production", "staging", "development"];
const USERS = [
  { id: "u-1001", email: "ada@example.test", username: "ada" },
  { id: "u-1002", email: "grace@example.test", username: "grace" },
  { id: "u-1003", email: "linus@example.test", username: "linus" },
  { id: "u-1004", email: "margaret@example.test", username: "margaret" },
  { id: "u-1005", email: "ken@example.test", username: "ken" },
  { ip_address: "203.0.113.7" },
];
const BROWSERS = [
  { name: "Firefox", version: "133.0" },
  { name: "Chrome", version: "131.0" },
  { name: "Safari", version: "18.1" },
];
const OSES = [
  { name: "macOS", version: "15.1" },
  { name: "Windows", version: "11" },
  { name: "Ubuntu", version: "24.04" },
];
const REGIONS = ["ap-northeast-1", "us-east-1", "eu-west-1"];

const pick = (list, n) => list[n % list.length];

// ---- error factories: distinct stacks, so each groups into its own issue ----------------------

class PaymentDeclinedError extends Error {
  name = "PaymentDeclinedError";
}
class UpstreamTimeoutError extends Error {
  name = "UpstreamTimeoutError";
}
function chargeCard(amount) {
  if (amount > 0)
    throw new PaymentDeclinedError(`card declined for ${amount} JPY`);
}
function submitOrder(amount) {
  chargeCard(amount);
}
function checkout(amount) {
  submitOrder(amount);
}
function fetchInventory(sku) {
  throw new UpstreamTimeoutError(
    `inventory service timed out after 3000 ms (sku ${sku})`,
  );
}
function loadProfile(user) {
  return user.profile.displayName; // TypeError on a missing profile
}
function parseSettings(text) {
  return JSON.parse(text); // SyntaxError
}
function renderWidget(depth) {
  if (depth > 0) return renderWidget(depth - 1);
  throw new RangeError("widget layout exceeded the grid");
}
function wrapWithCause() {
  try {
    parseSettings("{broken");
  } catch (cause) {
    throw new Error("could not load workspace settings", { cause });
  }
}
function unicodeFailure() {
  throw new Error("請求書の生成に失敗しました: 顧客 ID が見つかりません 🧾");
}
function longMessageFailure() {
  throw new Error(
    `validation failed: ${Array.from({ length: 40 }, (_, i) => `field_${i} must not be empty`).join("; ")}`,
  );
}

/** Ten families of generated errors, so the list has more than one page (the UI pages by 25). */
function generatedFailure(n) {
  const kinds = [TypeError, RangeError, SyntaxError, EvalError, URIError];
  const Kind = kinds[n % kinds.length];
  // A per-n function name keeps the stacks, and so the issues, apart.
  const fn = {
    [`job_${n}`]() {
      throw new Kind(`background job ${n} failed`);
    },
  }[`job_${n}`];
  fn();
}

let captured = 0;
/** Flush every 10 events: a burst overflows the SDK transport buffer (64), which drops events. */
async function pace() {
  if (++captured % 10 === 0 && !(await Sentry.flush(30_000)))
    throw new Error("Sentry flush timed out");
}
/**
 * Applies the per-event attributes on a scope of its own. The SDK processes events
 * asynchronously, so anything shared and mutable would leak into the next event.
 */
function withAttributes(overrides, send) {
  const { tags, contexts, level, user, extra, ...rest } = overrides;
  Sentry.withScope((scope) => {
    if (level) scope.setLevel(level);
    if (user) scope.setUser(user);
    scope.setTags({ ...tags, seed: "ui-smoke" });
    for (const [name, value] of Object.entries(contexts ?? {}))
      scope.setContext(name, value);
    if (extra) scope.setExtras(extra);
    // release, environment and request are event fields, not scope data.
    scope.addEventProcessor((event) => Object.assign(event, rest));
    send();
  });
}
async function capture(make, overrides = {}) {
  try {
    make();
  } catch (error) {
    withAttributes(overrides, () => Sentry.captureException(error));
  }
  await pace();
}
async function message(text, overrides = {}) {
  withAttributes(overrides, () =>
    Sentry.captureMessage(text, overrides.level ?? "info"),
  );
  await pace();
}
/** Shared, rotating attributes: release, environment, user, tags and contexts per event index. */
function attrs(i, extra = {}) {
  return {
    release: pick(RELEASES, i),
    environment: pick(ENVIRONMENTS, i),
    user: pick(USERS, i),
    tags: {
      region: pick(REGIONS, i),
      "customer.tier": pick(["free", "pro", "enterprise"], i),
      "feature.new_checkout": i % 2 ? "on" : "off",
    },
    contexts: { browser: pick(BROWSERS, i), os: pick(OSES, i) },
    ...extra,
  };
}

// ---- send -----------------------------------------------------------------------------------

async function sendEvents() {
  Sentry.init({
    dsn: args.dsn,
    release: RELEASES[0],
    environment: "production",
    sendDefaultPii: false,
    // Without it the SDK reports this machine's hostname as the `server_name` tag.
    serverName: "seed-worker-1",
    maxValueLength: 100_000,
    normalizeDepth: 6,
    // Dedupe drops repeated identical events, and the process handlers would report the
    // seeder's own failures into the project it seeds.
    integrations: (defaults) =>
      defaults.filter(
        (i) =>
          !["Dedupe", "OnUncaughtException", "OnUnhandledRejection"].includes(
            i.name,
          ),
      ),
  });
  Sentry.addBreadcrumb({
    category: "navigation",
    message: "/cart -> /checkout",
    level: "info",
  });
  Sentry.addBreadcrumb({
    category: "ui.click",
    message: "button#pay",
    level: "info",
  });
  Sentry.addBreadcrumb({
    category: "http",
    type: "http",
    data: {
      method: "POST",
      url: "https://api.example.test/orders",
      status_code: 502,
    },
    level: "warning",
  });
  Sentry.addBreadcrumb({
    category: "console",
    message: "retrying payment (2/3)",
    level: "warning",
  });

  let sent = 0;
  // A hot issue: 40 events across releases, environments and users (frequency sort, tag facets).
  for (let i = 0; i < 40; i++, sent++)
    await capture(
      () => checkout(1000 + i),
      attrs(i, {
        request: {
          method: "POST",
          url: "https://shop.example.test/api/checkout",
          headers: {
            "User-Agent": "Mozilla/5.0",
            "Content-Type": "application/json",
          },
        },
        extra: { cartItems: (i % 5) + 1, orderId: `ord-${5000 + i}` },
      }),
    );
  // Warm issues: 8 to 12 events each.
  for (let i = 0; i < 12; i++, sent++)
    await capture(() => fetchInventory(`sku-${i % 4}`), attrs(i));
  for (let i = 0; i < 8; i++, sent++)
    await capture(() => loadProfile({}), attrs(i + 1));
  // A fixed fingerprint, so the regression in the API step (another call site) joins this issue.
  for (let i = 0; i < 9; i++, sent++)
    await capture(
      () => renderWidget(4),
      attrs(i + 2, { fingerprint: ["seed-widget-layout"] }),
    );
  // One-offs with special shapes.
  await capture(wrapWithCause, attrs(3)); // chained exception (cause)
  await capture(() => parseSettings("{oops"), attrs(4));
  await capture(unicodeFailure, attrs(5));
  await capture(longMessageFailure, attrs(6));
  await capture(() => checkout(1), attrs(7, { level: "fatal" })); // a fatal occurrence of the hot issue
  await capture(
    () => fetchInventory("sku-fatal"),
    attrs(8, { level: "fatal" }),
  );
  sent += 6;
  // Message events (no stack) at several levels.
  await message(
    "Disk usage above 85% on worker-3",
    attrs(9, { level: "warning" }),
  );
  await message(
    "Nightly export finished with 3 skipped rows",
    attrs(10, { level: "info" }),
  );
  await message("Feature flag cache refreshed", attrs(11, { level: "debug" }));
  for (let i = 0; i < 5; i++)
    await message(
      "Rate limit reached for tenant acme",
      attrs(i, { level: "warning" }),
    );
  sent += 8;
  // A payload above the 200 KB inline limit, so the event is stored as an overflow blob.
  await capture(
    () => renderWidget(1),
    attrs(12, {
      extra: {
        snapshot: "x".repeat(260_000),
        note: "oversized on purpose (overflow payload)",
      },
      tags: { region: "us-east-1", oversized: "yes" },
    }),
  );
  sent++;
  // Generated families: 22 issues, so issues + messages exceed two UI pages of 25.
  for (let n = 0; n < 22; n++, sent++)
    await capture(() => generatedFailure(n), attrs(n));

  if (!(await Sentry.flush(30_000))) throw new Error("Sentry flush timed out");
  return sent;
}

// ---- API steps (with a token) -----------------------------------------------------------------

async function call(method, path, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${args.token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok)
    throw new Error(
      `${method} ${path}: ${response.status} ${await response.text()}`,
    );
  return response.status === 204 ? null : response.json();
}

async function allIssues() {
  const issues = [];
  let cursor = "";
  for (;;) {
    const page = await fetch(
      `${api}/api/0/projects/${args.org}/${args.project}/issues/?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      { headers: { authorization: `Bearer ${args.token}` } },
    );
    if (!page.ok)
      throw new Error(`issues list: ${page.status} ${await page.text()}`);
    issues.push(...(await page.json()));
    const next = /<[^>]+>; rel="next"; results="true"; cursor="([^"]*)"/.exec(
      page.headers.get("link") ?? "",
    );
    if (!next) return issues;
    cursor = next[1];
  }
}

async function waitForIssues(minimum) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const issues = await allIssues();
    if (issues.length >= minimum) return issues;
    if (Date.now() > deadline)
      throw new Error(
        `only ${issues.length} issues after 60 s (expected ${minimum})`,
      );
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function apiSteps() {
  for (const [i, version] of RELEASES.entries())
    await call("POST", `/api/0/organizations/${args.org}/releases/`, {
      version,
      projects: [args.project],
      // The newest release stays unreleased (no date), as a release in progress.
      ...(i < RELEASES.length - 1
        ? {
            dateReleased: new Date(
              Date.now() - (RELEASES.length - i) * 86_400_000,
            ).toISOString(),
          }
        : {}),
    }).catch((error) => {
      // An existing release (a second seed run) is not an error for a smoke seed.
      if (!/409|already/i.test(String(error))) throw error;
    });

  const issues = await waitForIssues(35);
  // The most frequent issue with the text (several issues can share a title).
  const find = (text) =>
    issues
      .filter((issue) => String(issue.title).includes(text))
      .sort((a, b) => Number(b.count) - Number(a.count))[0];
  const set = async (issue, status) =>
    issue && call("PUT", `/api/0/issues/${issue.id}/`, { status });
  // Resolved and ignored issues for the status tabs.
  await set(find("background job 1 failed"), "resolved");
  await set(find("background job 2 failed"), "resolved");
  await set(find("could not load workspace settings"), "resolved");
  await set(find("background job 3 failed"), "ignored");
  await set(find("Feature flag cache refreshed"), "ignored");
  // A regression: resolve, then the same error happens again.
  const regressed = find("widget layout exceeded the grid");
  await set(regressed, "resolved");
  await capture(
    () => renderWidget(4),
    attrs(20, { release: RELEASES[2], fingerprint: ["seed-widget-layout"] }),
  );
  if (!(await Sentry.flush(15_000))) throw new Error("Sentry flush timed out");
  return issues.length;
}

// ---- main -----------------------------------------------------------------------------------

const sent = await sendEvents();
console.log(`Sent ${sent} events to ${new URL(args.dsn).origin}.`);
if (args.token) {
  const count = await apiSteps();
  console.log(
    `Ensured ${RELEASES.length} releases; ${count} issues seen; set 3 resolved, 2 ignored, 1 regressed.`,
  );
} else {
  console.log(
    "No --token: releases, statuses and the regression were skipped.",
  );
}
await Sentry.close(2000);
