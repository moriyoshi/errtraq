// End to end: real @sentry/node events against `errtraq dev` produce a new-issue alert and a
// regression alert at a local loopback receiver (M7b). The stack defines one signed webhook
// channel; the destination URL and the signing secret reach the server as environment secrets,
// and the test-only loopback switch is set in this script's child environment only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import * as Sentry from "@sentry/node";

const root = resolve(".agents-workspace/tmp");
await mkdir(root, { recursive: true });
const directory = await mkdtemp(join(root, "m7b-e2e-"));
const SECRET = "e2e-signing-secret";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
let output = "";
let errors = "";
let receiver;
const received = [];

async function waitFor(fn, label, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null))
      throw new Error(`server exited during ${label}: ${errors}`);
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`timed out: ${label}: ${errors}`);
}

try {
  // The loopback receiver: records every delivery with the headers the policy promises.
  receiver = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        path: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200).end("ok");
    });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  const receiverUrl = `http://127.0.0.1:${receiver.address().port}/hook`;

  const stackFile = join(directory, "stack.ts");
  await writeFile(
    stackFile,
    `import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { defineStack, env } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { sqlite } from "@moriyoshi/errtraq-store-sql/stack";

export default defineStack({
  name: "alerts-e2e",
  providers: {},
  platform: standalone({
    host: "127.0.0.1",
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    http: ["ingest", "api"],
  }),
  store: sqlite({
    path: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq", suffix: "/events.sqlite" }),
  }),
  queue: memoryQueue(),
  blob: fsBlob({
    root: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq", suffix: "/blobs" }),
  }),
  kv: memoryKv(),
  alerts: {
    channels: {
      hook: { type: "webhook", urlRef: "ALERT_E2E_URL", signingSecretRef: "ALERT_E2E_SECRET" },
    },
  },
});
`,
  );

  child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "packages/cli/dist/bin.js",
      "dev",
      "--stack",
      stackFile,
    ],
    {
      env: {
        ...process.env,
        ERRTRAQ_DATA_DIR: directory,
        ERRTRAQ_PORT: "0",
        ERRTRAQ_DEV_JWT: "1",
        ALERT_E2E_URL: receiverUrl,
        ALERT_E2E_SECRET: SECRET,
        // Test-only: lets the sender reach the loopback receiver over plain http.
        ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.setEncoding("utf8").on("data", (c) => {
    output += c;
  });
  child.stderr.setEncoding("utf8").on("data", (c) => {
    errors += c;
  });
  await waitFor(
    () => output.includes("Listening:") && output.includes("JWT:"),
    "startup",
  );
  const dsn = output.match(/^DSN: (.+)$/m)?.[1];
  const token = output.match(/^JWT: (.+)$/m)?.[1];
  const origin = output.match(/^Listening: (.+)$/m)?.[1];
  assert.ok(dsn && token && origin);

  // The rules go in through the rules API (M7c): the dev JWT carries the alerts scopes because
  // the stack defines channels. Each write sends the version tag of the last response.
  const headers = { authorization: `Bearer ${token}` };
  const api = async (path, init = {}, status = 200) => {
    const response = await fetch(`${origin}${path}`, {
      ...init,
      headers: { ...headers, ...init.headers },
    });
    if (response.status !== status)
      assert.fail(`${path}: ${response.status} ${await response.text()}`);
    return response;
  };
  const rulesPath = "/api/0/projects/default/default/rules/";
  const condition = {
    "new-issue":
      "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition",
    regression:
      "sentry.rules.conditions.regression_event.RegressionEventCondition",
  };
  const ruleBody = (trigger) =>
    JSON.stringify({
      name: `e2e ${trigger}`,
      frequency: 1,
      conditions: [{ id: condition[trigger] }],
      actions: [
        {
          id: "sentry.rules.actions.notify_event_service.NotifyEventServiceAction",
          service: "hook",
        },
      ],
    });
  let etag = (await api(rulesPath)).headers.get("etag");
  for (const trigger of ["new-issue", "regression"]) {
    const created = await api(
      rulesPath,
      {
        method: "POST",
        headers: { "content-type": "application/json", "if-match": etag },
        body: ruleBody(trigger),
      },
      201,
    );
    etag = created.headers.get("etag");
  }
  // A write with a stale version is refused.
  await api(
    rulesPath,
    {
      method: "POST",
      headers: { "content-type": "application/json", "if-match": '"0"' },
      body: ruleBody("regression"),
    },
    409,
  );
  const listed = await (await api(rulesPath)).json();
  assert.deepEqual(
    listed.map((r) => r.name),
    ["e2e new-issue", "e2e regression"],
  );
  const apiJson = async (path, init) => (await api(path, init)).json();

  Sentry.init({ dsn, release: "alerts-e2e@1.0.0", environment: "e2e" });
  const boom = () => new TypeError("alert e2e failure");
  Sentry.captureException(boom());
  assert.equal(await Sentry.flush(15000), true);

  // 1. A new-issue alert, signed, with the delivery key and a Sentry-shaped body.
  await waitFor(() => received.length >= 1, "new-issue alert");
  const first = received[0];
  assert.equal(first.path, "/hook");
  assert.equal(first.headers["content-type"], "application/json");
  assert.equal(first.headers["sentry-hook-resource"], "event_alert");
  assert.equal(
    first.headers["sentry-hook-signature"],
    createHmac("sha256", SECRET).update(first.body).digest("hex"),
    "signature over the raw body",
  );
  const firstBody = JSON.parse(first.body);
  assert.equal(firstBody.action, "triggered");
  assert.equal(firstBody.data.event.title, "TypeError: alert e2e failure");
  assert.equal(firstBody.data.event.environment, "e2e");
  assert.equal(firstBody.data.triggered_rule, "e2e new-issue");
  assert.equal(firstBody.errtraq.trigger, "new-issue");
  assert.equal(
    first.headers["x-errtraq-delivery"],
    firstBody.errtraq.deliveryId,
  );
  assert.match(
    first.headers["x-errtraq-delivery"],
    /^alert\/[0-9a-f-]{36}\/[^/]+\/new-issue\/[0-9a-f]{32}$/,
  );
  const issueId = firstBody.data.event.issue_id;

  // 2. Another event of the same issue is neither new nor a regression: nothing more arrives.
  Sentry.captureException(boom());
  assert.equal(await Sentry.flush(15000), true);
  await waitFor(async () => {
    const issue = await apiJson(`/api/0/issues/${issueId}/`);
    return issue.count === "2";
  }, "second event");
  await delay(500);
  assert.equal(received.length, 1, "no alert for an ordinary event");

  // 3. Resolve the issue; the next event regresses it and fires the regression rule.
  await api(`/api/0/issues/${issueId}/`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "resolved" }),
  });
  await delay(1100);
  Sentry.captureException(boom());
  assert.equal(await Sentry.flush(15000), true);
  await waitFor(() => received.length >= 2, "regression alert");
  const second = received[1];
  const secondBody = JSON.parse(second.body);
  assert.equal(secondBody.errtraq.trigger, "regression");
  assert.equal(secondBody.data.triggered_rule, "e2e regression");
  assert.equal(secondBody.data.event.issue_id, issueId);
  assert.equal(
    second.headers["sentry-hook-signature"],
    createHmac("sha256", SECRET).update(second.body).digest("hex"),
  );
  await delay(500);
  assert.equal(received.length, 2, "exactly one alert per transition");

  // The server never logged the destination or the secret.
  assert.ok(!(output + errors).includes(receiverUrl), "URL not logged");
  assert.ok(!(output + errors).includes(SECRET), "secret not logged");
  await Sentry.close(2000);
  console.log("e2e-alerts: ok (new-issue and regression alerts delivered)");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await Promise.race([exit, delay(8000)]);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
  await new Promise((r) => (receiver ? receiver.close(r) : r()));
  await rm(directory, { recursive: true, force: true });
}
