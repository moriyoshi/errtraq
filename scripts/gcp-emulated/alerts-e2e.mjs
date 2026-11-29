import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  bootstrapDeployed,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
} from "@moriyoshi/errtraq-core";
import { create as createKv } from "@moriyoshi/errtraq-kv-firestore/runtime";
import { create as createStore } from "@moriyoshi/errtraq-store-firestore/runtime";
import * as Sentry from "@sentry/node";
import { freePort, PROJECT } from "./containers.mjs";
import { admin, startMetadata } from "./e2e.mjs";

const STACK = "gcp-alerts";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const CHANNEL_HOST = "hooks.example.test";
const SECRETS = {
  [`projects/${PROJECT}/secrets/errtraq-alerts-hook`]: `https://${CHANNEL_HOST}/hook`,
  [`projects/${PROJECT}/secrets/errtraq-alerts-hook-signing`]:
    "gcp-signing-secret",
};

/**
 * M7d: one alert from an ingested event to a local receiver on the Cloud Run platform. Both
 * services are the unmodified output of `errtraq build`: the `shared` service (ingest, API,
 * consumer) evaluates the rule and publishes to the `notifications` topic, the Pub/Sub emulator
 * pushes it to the `notifier` service, which reads its channel secrets through the Secret Manager
 * client and calls out. The rule is created through the rules API. The only test-only parts are
 * outside the product: a Node preload in the notifier process (`alerts-preload.mjs`) answers
 * Secret Manager and routes the https channel host to this process's receiver.
 */
export async function runAlertsE2e(emulators) {
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "m7d-gcp-alerts-"));
  const metadata = await startMetadata();
  const sharedPort = await freePort();
  const notifierPort = await freePort();
  const bucket = `errtraq-alerts-${Date.now().toString(36)}`;
  const topic = (physical) => `projects/${PROJECT}/topics/${STACK}-${physical}`;
  const subscription = (physical) =>
    `projects/${PROJECT}/subscriptions/${STACK}-${physical}`;
  const received = [];
  const receiver = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        path: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.writeHead(200).end();
    });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  const children = [];
  const logs = { shared: "", notifier: "" };
  try {
    const built = spawnSync(
      process.execPath,
      [
        "packages/cli/dist/bin.js",
        "build",
        "--stack",
        "scripts/gcp-emulated/alerts-stack.ts",
        "--out",
        join(directory, "build"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ERRTRAQ_GCP_EMULATOR_GCS_ENDPOINT: emulators.gcsOrigin,
        },
      },
    );
    assert.equal(built.status, 0, `build failed: ${built.stderr}`);
    // The resources Terraform creates: the bucket, a topic and a push subscription per topic.
    await admin(
      emulators.gcsOrigin,
      "POST",
      `/storage/v1/b?project=${PROJECT}`,
      { name: bucket },
    );
    const pubsub = `http://${emulators.env.PUBSUB_EMULATOR_HOST}`;
    const host = process.env.ERRTRAQ_PUBSUB_PUSH_HOST ?? "host.docker.internal";
    for (const [physical, port] of [
      ["ingest", sharedPort],
      ["notifications", notifierPort],
    ]) {
      await admin(pubsub, "PUT", `/v1/${topic(physical)}`, {});
      await admin(pubsub, "PUT", `/v1/${subscription(physical)}`, {
        topic: topic(physical),
        ackDeadlineSeconds: 60,
        pushConfig: {
          pushEndpoint: `http://${host}:${port}/_errtraq/push/${physical}`,
        },
      });
    }
    const environment = {
      FIRESTORE_EMULATOR_HOST: emulators.env.FIRESTORE_EMULATOR_HOST,
    };
    const bindings = {
      ERRTRAQ_STORE_DATABASE: "(default)",
      ERRTRAQ_KV_DATABASE: "(default)",
    };
    const store = createStore({
      config: { projectId: PROJECT, location: "europe-west1" },
      bindings,
      environment,
    });
    const kv = createKv({
      config: { projectId: PROJECT, location: "europe-west1" },
      bindings,
      environment,
    });
    let secret;
    await bootstrapDeployed({
      stackName: STACK,
      store,
      kv,
      vault: {
        async claim(_name, candidate) {
          secret ??= candidate;
          return { identifier: "memory", value: secret };
        },
      },
      secretName: "bootstrap",
      ingestUrl: "https://errtraq.example/",
      orgSlug: "default",
      projectSlug: "default",
    });
    const { dsn: deployedDsn } = JSON.parse(secret);
    const keys = await generateErrtraqKeyPair();
    const token = await mintErrtraqJwt({
      privateJwk: keys.privateJwk,
      issuer: `errtraq:${STACK}`,
      org: "default",
      scopes: ["event:read", "event:write", "alerts:read", "alerts:write"],
    });
    const key = new URL(deployedDsn).username;
    const projectId = new URL(deployedDsn).pathname.slice(1);
    const base = {
      ...process.env,
      GCE_METADATA_HOST: metadata.host,
      FIRESTORE_EMULATOR_HOST: emulators.env.FIRESTORE_EMULATOR_HOST,
      PUBSUB_EMULATOR_HOST: emulators.env.PUBSUB_EMULATOR_HOST,
      ERRTRAQ_STORE_DATABASE: "(default)",
      ERRTRAQ_OIDC_AUDIENCE: "errtraq-push",
    };
    const start = (name, port, env) => {
      const child = spawn(
        process.execPath,
        [join(directory, "build", name, "index.mjs")],
        {
          env: { ...base, PORT: String(port), ...env },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(child);
      for (const stream of [child.stdout, child.stderr])
        stream.setEncoding("utf8").on("data", (chunk) => {
          logs[name] = (logs[name] + chunk).slice(-6000);
        });
      return child;
    };
    const shared = start("shared", sharedPort, {
      ERRTRAQ_KV_DATABASE: "(default)",
      ERRTRAQ_BLOB_BUCKET: bucket,
      ERRTRAQ_QUEUE_INGEST_TOPIC: topic("ingest"),
      ERRTRAQ_QUEUE_NOTIFICATIONS_TOPIC: topic("notifications"),
      ERRTRAQ_QUEUE_SOURCE_INGEST: subscription("ingest"),
      ERRTRAQ_INGEST_RATE_LIMIT: "disabled",
      ERRTRAQ_AUTH_CONFIG: JSON.stringify({
        issuers: [
          {
            preset: "errtraq",
            issuer: `errtraq:${STACK}`,
            jwks: keys.publicJwks,
          },
        ],
      }),
    });
    const notifier = start("notifier", notifierPort, {
      ERRTRAQ_QUEUE_SOURCE_NOTIFICATIONS: subscription("notifications"),
      NODE_OPTIONS: `--import=${pathToFileURL(resolve("scripts/gcp-emulated/alerts-preload.mjs")).href}`,
      ALERTS_PRELOAD_SECRETS: JSON.stringify(SECRETS),
      ALERTS_PRELOAD_RECEIVER: `http://127.0.0.1:${receiver.address().port}`,
      ALERTS_PRELOAD_CHANNEL_HOST: CHANNEL_HOST,
      ERRTRAQ_PUBLIC_API_URL: "https://errtraq.example.com",
    });
    const waitFor = async (fn, label) => {
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        for (const [name, child] of [
          ["shared", shared],
          ["notifier", notifier],
        ])
          if (child.exitCode !== null)
            throw new Error(`${name} exited during ${label}:\n${logs[name]}`);
        const value = await Promise.resolve()
          .then(fn)
          .catch(() => undefined);
        if (value) return value;
        await delay(200);
      }
      throw new Error(
        `timed out: ${label}\nshared:\n${logs.shared}\nnotifier:\n${logs.notifier}`,
      );
    };
    for (const port of [sharedPort, notifierPort])
      await waitFor(
        async () =>
          (await fetch(`http://127.0.0.1:${port}/_errtraq/health`)).ok,
        `health of ${port}`,
      );
    // The rule goes in through the rules API of the shared service, which must know the channel.
    const origin = `http://127.0.0.1:${sharedPort}`;
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const rules = `${origin}/api/0/projects/default/default/rules/`;
    const listed = await fetch(rules, { headers });
    assert.equal(listed.status, 200, await listed.clone().text());
    const created = await fetch(rules, {
      method: "POST",
      headers: { ...headers, "if-match": listed.headers.get("etag") },
      body: JSON.stringify({
        name: "New issues",
        frequency: 1,
        conditions: [
          {
            id: "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition",
          },
        ],
        actions: [
          {
            id: "sentry.rules.actions.notify_event_service.NotifyEventServiceAction",
            service: "hook",
          },
        ],
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    Sentry.init({
      dsn: `http://${key}@127.0.0.1:${sharedPort}/${projectId}`,
      release: "m7d-release",
    });
    Sentry.captureException(new TypeError("gcp alert failure"));
    assert.equal(await Sentry.flush(15000), true);
    await waitFor(() => received.length >= 1, "the alert at the receiver");
    const first = received[0];
    assert.equal(first.path, "/hook");
    assert.match(
      String(first.headers["sentry-hook-signature"]),
      /^[0-9a-f]{64}$/,
    );
    assert.match(String(first.headers["x-errtraq-delivery"]), /^alert\/.+/);
    const body = JSON.parse(first.body);
    assert.equal(body.action, "triggered");
    assert.match(body.data.event.title, /gcp alert failure/);
    assert.match(
      body.data.event.issue_url,
      /^https:\/\/errtraq\.example\.com\//,
    );
    console.log(
      "PASS alerts: an event through ingest and Pub/Sub became one signed webhook at the receiver",
    );
  } finally {
    await Sentry.close(1000).catch(() => undefined);
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => child.once("exit", r)),
          delay(5000),
        ]);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
    receiver.close();
    metadata.close();
  }
}
