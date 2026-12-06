/**
 * The demo's seed scenario, after `scripts/seed-ui-smoke.mjs`: the events are built here as
 * envelopes (no SDK) and posted through the backend's own ingest app, each with the receive time
 * the caller's `setAge` arranges, so lists and sparklines show days of history.
 */

export interface SeedHost {
  /** Posts an envelope to the ingest app and rejects unless it was accepted. */
  post(envelope: Uint8Array): Promise<void>;
  /** Makes the backend clock report `now - ageMs` (0 restores it). */
  setAge(ageMs: number): void;
  /** Resolves when the queue has nothing pending or in flight. */
  drain(): Promise<void>;
  /** Calls the API with the demo token; resolves to the parsed JSON body (null for 204). */
  api(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<unknown>;
  /** The ETag of a resource, for an `If-Match` precondition. */
  etag(path: string): Promise<string>;
  /** The titles and ids of every issue of the project. */
  issues(): Promise<{ id: string; title: string; count: number }[]>;
  dsn: string;
}

export const SEED_RELEASES = ["web@1.0.0", "web@1.1.0", "web@2.0.0"] as const;
const ENVIRONMENTS = ["production", "staging", "development"];
const USERS: Record<string, string>[] = [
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
const pick = <T>(list: readonly T[], n: number): T =>
  list[n % list.length] as T;

interface Frame {
  function: string;
  filename?: string;
  lineno?: number;
}
interface ExceptionSpec {
  type: string;
  value: string;
  frames: Frame[];
}
interface EventSpec {
  exceptions?: ExceptionSpec[];
  message?: string;
  level?: string;
  fingerprint?: string[];
  release?: string;
  environment?: string;
  user?: Record<string, string>;
  tags?: Record<string, string>;
  contexts?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  request?: Record<string, unknown>;
}

const frames = (...names: string[]): Frame[] =>
  names.map((function_, index) => ({
    function: function_,
    filename: "app/shop.js",
    lineno: 10 + index * 7,
  }));
const checkoutFrames = frames("checkout", "submitOrder", "chargeCard");
const inventoryFrames = frames("loadCart", "fetchInventory");
const profileFrames = frames("renderHeader", "loadProfile");
const widgetFrames = frames("layoutDashboard", "renderWidget");
const kinds = [
  "TypeError",
  "RangeError",
  "SyntaxError",
  "EvalError",
  "URIError",
];

/** Rotating shared attributes: release, environment, user, tags and contexts per event index. */
function attrs(i: number, extra: Partial<EventSpec> = {}): EventSpec {
  return {
    release: pick(SEED_RELEASES, i),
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
const error = (
  type: string,
  value: string,
  frameList: Frame[],
  spec: EventSpec,
): EventSpec => ({
  ...spec,
  exceptions: [{ type, value, frames: frameList }],
});

const uuid = () => crypto.randomUUID().replaceAll("-", "");

/** One Sentry envelope holding one event, at `timestamp` (the receive time). */
export function buildEnvelope(
  spec: EventSpec,
  timestamp: string,
  dsn: string,
): Uint8Array {
  const eventId = uuid();
  const { exceptions, message, level, user, contexts, ...rest } = spec;
  const event = {
    event_id: eventId,
    timestamp,
    platform: "javascript",
    level: level ?? "error",
    ...(exceptions
      ? {
          exception: {
            values: exceptions.map((item) => ({
              type: item.type,
              value: item.value,
              stacktrace: {
                frames: item.frames.map((frame) => ({
                  ...frame,
                  in_app: true,
                })),
              },
            })),
          },
        }
      : {}),
    ...(message ? { message } : {}),
    ...(user ? { user } : {}),
    ...(contexts ? { contexts } : {}),
    ...rest,
    breadcrumbs: {
      values: [
        {
          category: "navigation",
          message: "/cart -> /checkout",
          level: "info",
        },
        { category: "ui.click", message: "button#pay", level: "info" },
        {
          category: "console",
          message: "retrying payment (2/3)",
          level: "warning",
        },
      ],
    },
    server_name: "demo-web-1",
  };
  const encoder = new TextEncoder();
  const lines = [
    JSON.stringify({ event_id: eventId, sent_at: timestamp, dsn }),
    JSON.stringify({ type: "event" }),
    JSON.stringify(event),
  ];
  return encoder.encode(`${lines.join("\n")}\n`);
}

/** The events of the scenario, in no particular order (the seeder sorts them by age). */
function scenario(): EventSpec[] {
  const specs: EventSpec[] = [];
  const add = (spec: EventSpec) => specs.push(spec);
  // A hot issue: 40 events across releases, environments and users.
  for (let i = 0; i < 40; i++)
    add(
      error(
        "PaymentDeclinedError",
        `card declined for ${1000 + i} JPY`,
        checkoutFrames,
        attrs(i, {
          request: {
            method: "POST",
            url: "https://shop.example.test/api/checkout",
            headers: { "User-Agent": "Mozilla/5.0" },
          },
          extra: { cartItems: (i % 5) + 1, orderId: `ord-${5000 + i}` },
        }),
      ),
    );
  // Warm issues.
  for (let i = 0; i < 12; i++)
    add(
      error(
        "UpstreamTimeoutError",
        `inventory service timed out after 3000 ms (sku sku-${i % 4})`,
        inventoryFrames,
        attrs(i),
      ),
    );
  for (let i = 0; i < 8; i++)
    add(
      error(
        "TypeError",
        "Cannot read properties of undefined (reading 'displayName')",
        profileFrames,
        attrs(i + 1),
      ),
    );
  // A fixed fingerprint, so the regression joins this issue.
  for (let i = 0; i < 9; i++)
    add(
      error(
        "RangeError",
        "widget layout exceeded the grid",
        widgetFrames,
        attrs(i + 2, { fingerprint: ["seed-widget-layout"] }),
      ),
    );
  // One-offs with special shapes: a chained cause, unicode, a long message, fatal ones.
  add({
    ...attrs(3),
    exceptions: [
      {
        type: "SyntaxError",
        value: "Unexpected token b in JSON at position 1",
        frames: frames("loadWorkspace", "parseSettings"),
      },
      {
        type: "Error",
        value: "could not load workspace settings",
        frames: frames("loadWorkspace", "wrapWithCause"),
      },
    ],
  });
  add(
    error(
      "SyntaxError",
      "Unexpected token o in JSON at position 1",
      frames("loadWorkspace", "parseSettings"),
      attrs(4),
    ),
  );
  add(
    error(
      "Error",
      "請求書の生成に失敗しました: 顧客 ID が見つかりません 🧾",
      frames("renderInvoice", "unicodeFailure"),
      attrs(5),
    ),
  );
  add(
    error(
      "Error",
      `validation failed: ${Array.from({ length: 40 }, (_, i) => `field_${i} must not be empty`).join("; ")}`,
      frames("submitForm", "longMessageFailure"),
      attrs(6),
    ),
  );
  add(
    error(
      "PaymentDeclinedError",
      "card declined for 1 JPY",
      checkoutFrames,
      attrs(7, { level: "fatal" }),
    ),
  );
  add(
    error(
      "UpstreamTimeoutError",
      "inventory service timed out after 3000 ms (sku sku-fatal)",
      inventoryFrames,
      attrs(8, { level: "fatal" }),
    ),
  );
  // Message events (no stack) at several levels.
  add({
    ...attrs(9),
    message: "Disk usage above 85% on worker-3",
    level: "warning",
  });
  add({
    ...attrs(10),
    message: "Nightly export finished with 3 skipped rows",
    level: "info",
  });
  add({
    ...attrs(11),
    message: "Feature flag cache refreshed",
    level: "debug",
  });
  for (let i = 0; i < 5; i++)
    add({
      ...attrs(i),
      message: "Rate limit reached for tenant acme",
      level: "warning",
    });
  // A payload above the 200 KB inline limit, so the event is stored as an overflow blob.
  add(
    error(
      "RangeError",
      "widget layout exceeded the grid",
      frames("layoutDashboard", "renderWidget", "renderWidget"),
      attrs(12, {
        extra: {
          snapshot: "x".repeat(260_000),
          note: "oversized on purpose (overflow payload)",
        },
        tags: { region: "us-east-1", oversized: "yes" },
      }),
    ),
  );
  // Generated families: 22 issues, so the list has more than one page.
  for (let n = 0; n < 22; n++)
    add(
      error(
        pick(kinds, n),
        `background job ${n} failed`,
        frames("runJobs", `job_${n}`),
        attrs(n),
      ),
    );
  return specs;
}

/** Events the seed posts, regression included. */
export const SEED_EVENT_COUNT = scenario().length + 1;

const DAY = 86_400_000;
/** The seed reaches back this far. */
const SPAN_MS = 5 * DAY;
/** The newest seeded event is this old. */
const NEWEST_MS = 20 * 60_000;

const NEW_ISSUE_CONDITION =
  "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition";
const NOTIFY_ACTION =
  "sentry.rules.actions.notify_event_service.NotifyEventServiceAction";

export async function seedScenario(host: SeedHost): Promise<void> {
  const specs = scenario();
  // Oldest first, so the issues' first and last seen times come out in order.
  const total = specs.length;
  for (const [index, spec] of specs.entries()) {
    const age = Math.round(
      NEWEST_MS + ((total - 1 - index) / total) * (SPAN_MS - NEWEST_MS),
    );
    host.setAge(age);
    await host.post(
      buildEnvelope(spec, new Date(Date.now() - age).toISOString(), host.dsn),
    );
    if (index % 10 === 9) await host.drain();
  }
  await host.drain();
  host.setAge(0);

  for (const [i, version] of SEED_RELEASES.entries())
    await host.api("POST", "/api/0/organizations/default/releases/", {
      version,
      projects: ["default"],
      // The newest release stays unreleased (no date), as a release in progress.
      ...(i < SEED_RELEASES.length - 1
        ? {
            dateReleased: new Date(
              Date.now() - (SEED_RELEASES.length - i) * DAY,
            ).toISOString(),
          }
        : {}),
    });

  const issues = await host.issues();
  const find = (text: string) =>
    issues
      .filter((issue) => issue.title.includes(text))
      .sort((a, b) => b.count - a.count)[0];
  const set = async (text: string, status: string) => {
    const issue = find(text);
    if (issue) await host.api("PUT", `/api/0/issues/${issue.id}/`, { status });
  };
  await set("background job 1 failed", "resolved");
  await set("background job 2 failed", "resolved");
  await set("could not load workspace settings", "resolved");
  await set("background job 3 failed", "ignored");
  await set("Feature flag cache refreshed", "ignored");
  // A regression: resolve, then the same error happens again on the newest release.
  await set("widget layout exceeded the grid", "resolved");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await host.post(
    buildEnvelope(
      error(
        "RangeError",
        "widget layout exceeded the grid",
        widgetFrames,
        attrs(20, {
          release: SEED_RELEASES[2],
          fingerprint: ["seed-widget-layout"],
        }),
      ),
      new Date().toISOString(),
      host.dsn,
    ),
  );
  await host.drain();
  // An alert rule for the in-memory log channel, created last so the seed itself fires nothing.
  const rules = "/api/0/projects/default/default/rules/";
  await host.api(
    "POST",
    rules,
    {
      name: "New issues",
      frequency: 5,
      actionMatch: "all",
      conditions: [{ id: NEW_ISSUE_CONDITION }],
      actions: [{ id: NOTIFY_ACTION, service: "log" }],
    },
    { "if-match": await host.etag(rules) },
  );
}
