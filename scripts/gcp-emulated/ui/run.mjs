import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  freePort,
  PROJECT,
  startEmulators,
  unavailable,
} from "../containers.mjs";
import { cloudRunEnvironment, mapUiMount } from "./environment.mjs";
import { createIapIdentity, createIapProxy } from "./iap.mjs";
import { startPubsubRelay } from "./pubsub-relay.mjs";

const args = process.argv.slice(2);
if (args.some((arg) => !["--iap", "--serve"].includes(arg)))
  throw new Error(`Unsupported argument: ${args.join(" ")}`);
const reason = unavailable({ pull: false });
if (reason) {
  console.log(`SKIP emulate:gcp-ui: ${reason}.`);
  process.exit(0);
}
const isIap = args.includes("--iap");
const root = resolve(".agents-workspace/tmp");
await mkdir(root, { recursive: true });
const temp = await mkdtemp(join(root, "ui-i-gcp-"));
const uiSource = join(temp, "ui-source");
const build = join(temp, "build");
const infra = join(temp, "infra");
const stack = "scripts/gcp-emulated/ui/stack.ts";
const stackName = "gcp-ui-emulated";
const projectNumber = "123456789012";
const children = [];
let emulators;
let metadata;
let proxy;
let relay;
let sentry;
let logs = "";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
function run(command, argv, env = process.env) {
  const result = spawnSync(command, argv, { env, encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`${command} failed: ${result.stdout} ${result.stderr}`);
}
async function listen(server, port) {
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", done);
  });
}
function service(id, port, environment) {
  const child = spawn(process.execPath, [join(build, id, "index.mjs")], {
    env: { ...environment, PORT: String(port), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk) => {
      logs = `${logs}[${id}] ${chunk}`.slice(-12000);
    });
  child.once("error", (error) => {
    logs = `${logs}[${id}] ${error.stack}`.slice(-12000);
  });
  return child;
}
async function until(label, check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (children.some((child) => child.exitCode !== null))
      throw new Error(`Service exited during ${label}:\n${logs}`);
    const result = await check().catch(() => undefined);
    if (result) return result;
    await wait(200);
  }
  throw new Error(`Timed out: ${label}\n${logs}`);
}
try {
  run("pnpm", ["build"]);
  // The prebuilt UI, as published: its settings come from the stack (ui-shell.tf, emulated below).
  run("pnpm", [
    "--filter",
    "@moriyoshi/errtraq-ui",
    "exec",
    "vite",
    "build",
    "--outDir",
    uiSource,
    "--emptyOutDir",
  ]);
  const {
    bootstrapDeployed,
    generateErrtraqKeyPair,
    mintErrtraqJwt,
    renderUiShell,
    resolveUiConfig,
  } = await import("@moriyoshi/errtraq-core");
  const { create: createStore } = await import(
    "@moriyoshi/errtraq-store-firestore/runtime"
  );
  const { create: createKv } = await import(
    "@moriyoshi/errtraq-kv-firestore/runtime"
  );
  const { admin, startMetadata } = await import("../e2e.mjs");
  const { seed } = await import(
    pathToFileURL(resolve("packages/ui/e2e/seed.mjs")).href
  );
  sentry = await import("@sentry/node");
  emulators = await startEmulators({
    prefix: `errtraq-ui-${randomUUID().replaceAll("-", "")}`,
    cleanupExisting: false,
  });
  metadata = await startMetadata();
  const ingestPort = await freePort();
  const apiPort = await freePort();
  const consumerPort = await freePort();
  const edgePort = isIap ? await freePort() : undefined;
  const ingestOrigin = `http://127.0.0.1:${ingestPort}`;
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const origin = edgePort ? `http://127.0.0.1:${edgePort}` : apiOrigin;
  const audience = `/projects/${projectNumber}/locations/europe-west1/services/${stackName}-api`;
  const identity = isIap ? createIapIdentity(audience) : undefined;
  const keys = await generateErrtraqKeyPair();
  const token = await mintErrtraqJwt({
    privateJwk: keys.privateJwk,
    issuer: `errtraq:${stackName}`,
    org: "default",
    subject: "errtraq-dev-cli",
  });
  const buildEnv = {
    ...process.env,
    ERRTRAQ_UI_GCP_JWKS: JSON.stringify(keys.publicJwks),
    ERRTRAQ_UI_GCP_DIRECTORY: uiSource,
    ERRTRAQ_UI_GCP_GCS: emulators.gcsOrigin,
    ERRTRAQ_UI_GCP_INGEST: ingestOrigin,
    ERRTRAQ_UI_GCP_IAP: isIap ? "1" : "0",
    ...(identity
      ? {
          ERRTRAQ_UI_GCP_IAP_JWKS: JSON.stringify(identity.jwks),
          ERRTRAQ_UI_GCP_PUBLIC_API: origin,
        }
      : {}),
  };
  if (!identity) {
    delete buildEnv.ERRTRAQ_UI_GCP_IAP_JWKS;
    delete buildEnv.ERRTRAQ_UI_GCP_PUBLIC_API;
  }
  run(
    process.execPath,
    ["packages/cli/dist/bin.js", "build", "--stack", stack, "--out", build],
    buildEnv,
  );
  run(
    process.execPath,
    [
      "packages/cli/dist/bin.js",
      "infra",
      "generate",
      "--stack",
      stack,
      "--build-dir",
      build,
      "--out",
      infra,
    ],
    buildEnv,
  );
  const platform = JSON.parse(
    await readFile(join(infra, "main.tf.json"), "utf8"),
  ).module.platform;
  const bucket = `errtraq-ui-${randomUUID().replaceAll("-", "")}`;
  const topic = `projects/${PROJECT}/topics/${stackName}-shared`;
  const subscription = `projects/${PROJECT}/subscriptions/${stackName}-shared`;
  await admin(emulators.gcsOrigin, "POST", `/storage/v1/b?project=${PROJECT}`, {
    name: bucket,
  });
  const pubsub = `http://${emulators.env.PUBSUB_EMULATOR_HOST}`;
  await admin(pubsub, "PUT", `/v1/${topic}`, {});
  relay = await startPubsubRelay(emulators.pubsubContainer, consumerPort);
  await admin(pubsub, "PUT", `/v1/${subscription}`, {
    topic,
    ackDeadlineSeconds: platform.queue_triggers.shared.ack_deadline_sec,
    pushConfig: {
      pushEndpoint: `http://127.0.0.1:${relay.port}${platform.queue_triggers.shared.push_path}`,
    },
  });
  const localEnv = {
    FIRESTORE_EMULATOR_HOST: emulators.env.FIRESTORE_EMULATOR_HOST,
    PUBSUB_EMULATOR_HOST: emulators.env.PUBSUB_EMULATOR_HOST,
    STORAGE_EMULATOR_HOST: emulators.gcsOrigin,
    GCE_METADATA_HOST: metadata.host,
  };
  const bindings = {
    ERRTRAQ_STORE_DATABASE: "(default)",
    ERRTRAQ_KV_DATABASE: "(default)",
  };
  const config = { projectId: PROJECT, location: "europe-west1" };
  const store = createStore({ config, bindings, environment: localEnv });
  const kv = createKv({ config, bindings, environment: localEnv });
  let secret;
  await bootstrapDeployed({
    stackName,
    store,
    kv,
    secretName: "bootstrap",
    ingestUrl: "https://example.test",
    orgSlug: "default",
    projectSlug: "default",
    vault: {
      async claim(_name, candidate) {
        secret ??= candidate;
        return { identifier: "local", value: secret };
      },
    },
  });
  const deployedDsn = new URL(JSON.parse(secret).dsn);
  const dsn = `${ingestOrigin.replace("http://", `http://${deployedDsn.username}@`)}/${deployedDsn.pathname.slice(1)}`;
  const outputs = {
    "${module.blob.bucket_name}": bucket,
    "${module.store.database_id}": "(default)",
    "${module.kv.database_id}": "(default)",
    '${module.queue.queues["shared"]["topic"]}': topic,
    '${module.queue.queues["shared"]["subscription"]}': subscription,
  };
  // What Terraform's ui-shell.tf renders into ERRTRAQ_UI_SHELL (the parity test pins the bytes).
  const uiShell = renderUiShell(
    await readFile(join(build, "ui/site/index.html"), "utf8"),
    resolveUiConfig(platform.ui_config),
  ).html;
  for (const [id, port] of [
    ["api", apiPort],
    ["ingest", ingestPort],
    ["consumer", consumerPort],
  ]) {
    const delivered = cloudRunEnvironment(
      platform,
      id,
      outputs,
      projectNumber,
      uiShell,
    );
    service(id, port, {
      ...localEnv,
      ...mapUiMount(delivered, join(build, "ui/site")),
      ERRTRAQ_HOST: "127.0.0.1",
    });
  }
  await Promise.all(
    [
      [apiOrigin, "api"],
      [ingestOrigin, "ingest"],
      [`http://127.0.0.1:${consumerPort}`, "consumer"],
    ].map(([url, label]) =>
      until(
        `${label} health`,
        async () => (await fetch(`${url}/_errtraq/health`)).ok,
      ),
    ),
  );
  if (identity && edgePort) {
    const forged = await fetch(`${apiOrigin}/api/0/`, {
      headers: { "x-goog-iap-jwt-assertion": "a.b.c" },
    });
    if (forged.status !== 401)
      throw new Error(`Forged IAP assertion was not refused: ${forged.status}`);
    const valid = await fetch(`${apiOrigin}/api/0/`, {
      headers: { "x-goog-iap-jwt-assertion": identity.assertion() },
    });
    if (!valid.ok)
      throw new Error(`Local IAP assertion was refused: ${valid.status}`);
    proxy = createIapProxy(apiOrigin, identity);
    await listen(proxy, edgePort);
  }
  if (args.includes("--serve")) {
    console.log(
      `UI: ${origin}\nIngest: ${ingestOrigin}\nJWT: ${token}\nDSN: ${dsn}\n${isIap ? "IAP proxy mode uses its local signed identity.\n" : ""}Press Ctrl-C to stop.`,
    );
    await new Promise((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  } else {
    await seed(dsn);
    await until(
      "seeded events through Pub/Sub push",
      async () => {
        const response = await fetch(
          `${origin}/api/0/projects/default/default/issues/`,
          { headers: isIap ? {} : { authorization: `Bearer ${token}` } },
        );
        const rows = response.ok ? await response.json() : [];
        return rows.length === 2 && rows.some((row) => row.count === "3");
      },
      60000,
    );
    const grep = isIap
      ? "proxy mode: no login page"
      : "rejects a bad JWT|lists issues|draws a sparkline|shows the histogram and the tags panel|shows the stack trace|resolves and unresolves an issue|a 401 returns to the login page";
    const browser = spawn(
      "pnpm",
      [
        "--filter",
        "@moriyoshi/errtraq-ui",
        "exec",
        "playwright",
        "test",
        "--config",
        "playwright.emulated.config.ts",
        "--grep",
        grep,
        ...(isIap
          ? []
          : ["--grep-invert", "signs in through the identity provider"]),
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          ERRTRAQ_UI_URL: origin,
          ERRTRAQ_TOKEN: token,
          ERRTRAQ_PROXY_UI_URL: origin,
          ERRTRAQ_PROXY_DIRECT_URL: apiOrigin,
        },
      },
    );
    const status = await new Promise((done, reject) => {
      browser.once("error", reject);
      browser.once("exit", done);
    });
    if (status !== 0) throw new Error(`Playwright failed (${status})`);
  }
} finally {
  await sentry?.close(1000).catch(() => undefined);
  if (proxy) await new Promise((done) => proxy.close(done));
  if (relay) await relay.close();
  for (const child of children)
    if (child.exitCode === null) child.kill("SIGTERM");
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null) return;
      await Promise.race([
        new Promise((done) => child.once("exit", done)),
        wait(5000),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }),
  );
  if (metadata) metadata.close();
  if (emulators) emulators.stop();
  await rm(temp, { recursive: true, force: true });
}
