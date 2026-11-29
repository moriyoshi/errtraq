import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * The `@sentry/node` assertions shared by the standalone run (`scripts/e2e.mjs`) and the Workers
 * run (`scripts/cloudflare-emulated/sdk.test.mjs`). Nothing here has a side effect at import time;
 * each function takes the SDK module and the environment's own way of calling the API.
 *
 * An environment (`env`) supplies:
 *   base            the project API prefix, e.g. `/api/0/projects/default/default`
 *   api(path, init) the parsed JSON of an authenticated request that must answer 200
 *   rawApi(path, init) the authenticated `Response`
 *   unauthenticated(path) the status of a request without credentials
 *   waitFor(fn, label) polls `fn` until it returns a truthy value
 *
 * Grouping keys on the in-app stack frames (module and function of each frame, no line numbers),
 * so an event groups with another only when its whole call chain names the same functions. An
 * error built inline at some other call site carries other frames and opens a separate issue: that
 * is why a regression event once built inline in the Workers test body never reopened the first
 * issue (it arrived, as a new issue with count 1; it was not dropped). `firstError` therefore
 * fixes the stack to a single frame, so that the fixture events and the regression event group
 * together wherever the caller builds them.
 */
export function firstError(index) {
  const error = new TypeError(`first failure ${index}`);
  error.stack = `TypeError: first failure ${index}\n    at firstError (${new URL(import.meta.url).pathname}:1:1)`;
  return error;
}
export function secondError() {
  return new RangeError("second failure");
}
export const HUGE = "x".repeat(220000);

/** Initialize the SDK against the DSN every fixture event is sent to. */
export function initSdk(Sentry, dsn) {
  Sentry.init({ dsn, maxValueLength: 500000, release: "fixture-release" });
}

/** The fixture events: three of one error, one of another, a message, a large payload, a session. */
export async function captureFixtureEvents(Sentry) {
  for (let i = 0; i < 3; i++) Sentry.captureException(firstError(i));
  Sentry.captureException(secondError());
  Sentry.captureMessage("fixture message");
  Sentry.withScope((scope) => {
    scope.setExtra("large", HUGE);
    Sentry.captureMessage("large payload");
  });
  Sentry.startSession();
  Sentry.captureSession();
  assert.equal(await Sentry.flush(15000), true);
}

/**
 * Grouping, counts, events, the large payload, the unauthenticated refusal and cursor paging.
 * Returns the issues and the first issue (the regression step needs it).
 */
export async function assertFixtureIssues(env) {
  const { api, rawApi, base, waitFor } = env;
  const issues = await waitFor(async () => {
    const rows = await api(`${base}/issues/`);
    return rows.length === 4 && rows.some((x) => Number(x.count) === 3)
      ? rows
      : null;
  }, "issues");
  const first = issues.find((x) => x.title.includes("first failure")),
    second = issues.find((x) => x.title.includes("second failure")),
    message = issues.find((x) => x.title.includes("fixture message")),
    large = issues.find((x) => x.title.includes("large payload"));
  assert.ok(first && second && message && large);
  assert.equal(first.count, "3");
  assert.equal(second.count, "1");
  assert.equal(message.count, "1");
  const events = await api(`/api/0/issues/${first.id}/events/`);
  assert.equal(events.length, 3);
  const latest = await api(`/api/0/issues/${first.id}/events/latest/`);
  assert.equal(
    (await api(`${base}/events/${latest.eventID}/`)).eventID,
    latest.eventID,
  );
  const largeEvent = await api(`/api/0/issues/${large.id}/events/latest/`);
  assert.equal(largeEvent.extra.large, HUGE);
  assert.equal(await env.unauthenticated(`${base}/issues/`), 401);
  let cursor = "",
    paged = [];
  do {
    const response = await rawApi(
      `${base}/issues/?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
    );
    assert.equal(response.status, 200);
    paged.push(...(await response.json()));
    cursor =
      response.headers
        .get("link")
        ?.match(/rel="next"; results="true"; cursor="([^"]+)"/)?.[1] ?? "";
  } while (cursor);
  assert.equal(new Set(paged.map((x) => x.id)).size, 4);
  return { issues, first };
}

/** A gzip replay of an SDK envelope: `post(url, init)` returns the `Response` of the ingest call. */
export async function replayGzip(replay, post) {
  assert.ok(replay);
  const raw =
    replay.encoding === "gzip" ? gunzipSync(replay.bytes) : replay.bytes;
  const response = await post(replay.url, {
    method: "POST",
    headers: { "content-encoding": "gzip" },
    body: gzipSync(raw),
  });
  assert.equal(response.status, 200);
}

/**
 * Resolve the first issue, report the same error again through the SDK and wait for the issue to
 * reopen with count 4. The event is built by `firstError`: it must carry the stack frames of the
 * first three so that it groups into the same issue.
 */
export async function assertRegression(env, Sentry, first) {
  const { api, waitFor } = env;
  await api(`/api/0/issues/${first.id}/`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "resolved" }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  Sentry.captureException(firstError(4));
  assert.equal(await Sentry.flush(10000), true);
  await waitFor(async () => {
    const issue = await api(`/api/0/issues/${first.id}/`);
    return issue.count === "4" && issue.status === "unresolved";
  }, "regression");
}
