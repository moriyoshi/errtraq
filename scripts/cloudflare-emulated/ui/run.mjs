import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Miniflare } from "miniflare";
import { createAccessIdentity, createEdge } from "./access.mjs";
import { checkAssetRouting } from "./asset-checks.mjs";
import { miniflareWorkers } from "./environment.mjs";

// `pnpm emulate:cf-ui [--access] [--serve]`: the web UI as Workers static assets of the API Worker
// on Miniflare, with the real bundles, D1, R2 and Queues simulation, a Cloudflare Access stand-in
// with --access, and the browser subset of the UI end-to-end suite.
const args = process.argv.slice(2);
if (args.some((arg) => !["--access", "--serve"].includes(arg)))
  throw new Error(`Unsupported argument: ${args.join(" ")}`);
const isAccess = args.includes("--access");

function unavailable() {
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { Miniflare } from "miniflare";
const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('ok'); } }", compatibilityDate: "2026-01-01", cf: false });
try { const r = await mf.dispatchFetch("http://localhost/"); if (!r.ok) process.exit(3); } finally { await mf.dispose(); }`,
    ],
    { encoding: "utf8" },
  );
  if (probe.status !== 0) return "Miniflare could not start the local runtime";
  try {
    const require = createRequire(resolve("packages/ui/package.json"));
    const { chromium } = require("@playwright/test");
    if (!existsSync(chromium.executablePath()))
      return "the Playwright browser is not installed (pnpm --filter @moriyoshi/errtraq-ui exec playwright install chromium)";
  } catch {
    return "Playwright is not available";
  }
  return undefined;
}
const reason = unavailable();
if (reason) {
  console.log(`SKIP emulate:cf-ui: ${reason}.`);
  process.exit(0);
}

const root = resolve(".agents-workspace/tmp");
await mkdir(root, { recursive: true });
const temp = await mkdtemp(join(root, "ui-cf-"));
const uiSource = join(temp, "ui-source");
const build = join(temp, "build");
const infra = join(temp, "infra");
const stack = "scripts/cloudflare-emulated/ui/stack.ts";
const servers = [];
let mf;
let sentry;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
function run(command, argv, env = process.env) {
  const result = spawnSync(command, argv, { env, encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`${command} failed: ${result.stdout} ${result.stderr}`);
}
async function freePort() {
  return new Promise((done, reject) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
    probe.once("error", reject);
  });
}
async function listen(server, port) {
  servers.push(server);
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", done);
  });
}
async function until(label, check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check().catch(() => undefined);
    if (result) return result;
    await wait(200);
  }
  throw new Error(`Timed out: ${label}`);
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
    generateErrtraqKeyPair,
    mintErrtraqJwt,
    renderUiShell,
    resolveUiConfig,
  } = await import("@moriyoshi/errtraq-core");
  const { seed } = await import(
    pathToFileURL(resolve("packages/ui/e2e/seed.mjs")).href
  );
  sentry = await import("@sentry/node");
  const edgePort = await freePort();
  const directPort = await freePort();
  const ingestPort = await freePort();
  const origin = `http://127.0.0.1:${edgePort}`;
  const directOrigin = `http://127.0.0.1:${directPort}`;
  const ingestOrigin = `http://127.0.0.1:${ingestPort}`;
  const audience = "e".repeat(64);
  const identity = isAccess
    ? createAccessIdentity("emulated", audience)
    : undefined;
  const keys = await generateErrtraqKeyPair();
  const token = await mintErrtraqJwt({
    privateJwk: keys.privateJwk,
    issuer: "errtraq:cf-ui-emulated",
    org: "default",
    subject: "errtraq-dev-cli",
  });
  const buildEnv = {
    ...process.env,
    ERRTRAQ_UI_CF_JWKS: JSON.stringify(keys.publicJwks),
    ERRTRAQ_UI_CF_DIRECTORY: uiSource,
    ERRTRAQ_UI_CF_ACCESS: isAccess ? "1" : "0",
  };
  if (identity) {
    buildEnv.ERRTRAQ_UI_CF_ACCESS_JWKS = JSON.stringify(identity.jwks);
    buildEnv.ERRTRAQ_UI_CF_ACCESS_AUDIENCE = audience;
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
  const outputs = {
    "${module.store.database_id}": "e2e-store",
    "${module.kv.database_id}": "e2e-kv",
    "${module.blob.bucket_name}": "e2e-blob",
    '${module.queue.queues["shared"]["name"]}': "e2e-shared",
    '${module.queue.queues["shared"]["dlq_name"]}': "e2e-shared-dlq",
  };
  const scripts = Object.fromEntries(
    Object.entries(platform.functions).map(([id]) => [
      id,
      join(build, id, "index.mjs"),
    ]),
  );
  const bootstrapToken = "e2e-bootstrap-token-0123456789abcdef0123456789";
  // What Terraform's ui-shell.tf renders into ERRTRAQ_UI_SHELL (the parity test pins the bytes).
  const uiShell = renderUiShell(
    await readFile(join(build, "ui/site/index.html"), "utf8"),
    resolveUiConfig(platform.ui_config),
  ).html;
  const workers = miniflareWorkers(
    platform,
    outputs,
    scripts,
    join(build, "ui/workers"),
    join(temp, "assets"),
    uiShell,
  );
  for (const worker of workers) {
    worker.bindings.ERRTRAQ_LOG_LEVEL = "warn";
    if (worker.name === "bootstrap")
      worker.bindings.ERRTRAQ_BOOTSTRAP_TOKEN = bootstrapToken;
  }
  mf = new Miniflare({ workers, cf: false });
  await mf.ready;
  const call = async (name, path, init = {}) =>
    (await mf.getWorker(name)).fetch(`http://${name}.test${path}`, init);
  const auth = { authorization: `Bearer ${bootstrapToken}` };
  const migrate = await call("bootstrap", "/_errtraq/migrate", {
    method: "POST",
    headers: auth,
  });
  if (migrate.status !== 200) throw new Error(`migrate: ${migrate.status}`);
  const boot = await (
    await call("bootstrap", "/_errtraq/bootstrap", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        orgSlug: "default",
        projectSlug: "default",
        ingestUrl: "https://example.test",
      }),
    })
  ).json();
  if (!boot.ok) throw new Error("bootstrap failed");
  const deployedDsn = new URL(boot.dsn);
  const dsn = `${ingestOrigin.replace("http://", `http://${deployedDsn.username}@`)}/${deployedDsn.pathname.slice(1)}`;
  // The API Worker (with the assets) is Miniflare's entry; the ingest Worker answers on its own port.
  const entry = (url, init) => mf.dispatchFetch(url, init);
  await listen(createEdge(entry, identity), edgePort);
  await listen(createEdge(entry, undefined), directPort);
  await listen(
    createEdge(
      async (url, init) => (await mf.getWorker("ingest")).fetch(url, init),
      undefined,
    ),
    ingestPort,
  );
  await until(
    "API health",
    async () => (await fetch(`${origin}/_errtraq/health`)).ok,
  );
  // The routing contract, first-hand: the real Worker bundle behind the real assets.
  const hashed = await readdir(join(build, "ui/workers/assets")).then(
    (names) => `/assets/${names.find((name) => name.endsWith(".js"))}`,
  );
  await checkAssetRouting(origin, hashed);
  if (identity) {
    const forged = await fetch(`${directOrigin}/api/0/`, {
      headers: { "cf-access-jwt-assertion": "a.b.c" },
    });
    if (forged.status !== 401)
      throw new Error(`Forged assertion was not refused: ${forged.status}`);
    const wrongAudience = createAccessIdentity("emulated", "f".repeat(64));
    for (const assertion of [
      wrongAudience.assertion(),
      identity.assertion({ aud: ["f".repeat(64)] }),
      identity.assertion({ iss: "https://other.cloudflareaccess.com" }),
    ]) {
      const response = await fetch(`${directOrigin}/api/0/`, {
        headers: { "cf-access-jwt-assertion": assertion },
      });
      if (response.status !== 401)
        throw new Error(`Bad assertion was not refused: ${response.status}`);
    }
    const valid = await fetch(`${directOrigin}/api/0/`, {
      headers: { "cf-access-jwt-assertion": identity.assertion() },
    });
    if (!valid.ok)
      throw new Error(`Local assertion was refused: ${valid.status}`);
    // A genuine assertion replayed to a host the Access application does not cover (the stand-in
    // for workers.dev: the emulated Access hostname is 127.0.0.1, see environment.mjs) is ignored.
    const replayStatus = await new Promise((done, fail) => {
      const probe = httpRequest(
        `${directOrigin}/api/0/`,
        {
          headers: {
            host: "errtraq.workers.example.test",
            "cf-access-jwt-assertion": identity.assertion(),
          },
        },
        (response) => {
          response.resume();
          done(response.statusCode);
        },
      );
      probe.on("error", fail);
      probe.end();
    });
    if (replayStatus !== 401)
      throw new Error(
        `Assertion replayed to an uncovered host was not refused: ${replayStatus}`,
      );
  }
  if (args.includes("--serve")) {
    console.log(
      `UI: ${origin}\nIngest: ${ingestOrigin}\nJWT: ${token}\nDSN: ${dsn}\n${isAccess ? "Access mode: the stand-in signs every request with its local identity.\n" : ""}Press Ctrl-C to stop.`,
    );
    await new Promise((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  } else {
    await seed(dsn);
    await until(
      "seeded events through the queue",
      async () => {
        const response = await fetch(
          `${origin}/api/0/projects/default/default/issues/`,
          { headers: isAccess ? {} : { authorization: `Bearer ${token}` } },
        );
        const rows = response.ok ? await response.json() : [];
        return rows.length === 2 && rows.some((row) => row.count === "3");
      },
      60000,
    );
    const grep = isAccess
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
        ...(isAccess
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
          ERRTRAQ_PROXY_DIRECT_URL: directOrigin,
        },
      },
    );
    const status = await new Promise((done, reject) => {
      browser.once("error", reject);
      browser.once("exit", done);
    });
    if (status !== 0) throw new Error(`Playwright failed (${status})`);
  }
  console.log(`PASS emulate:cf-ui${isAccess ? " --access" : ""}`);
} finally {
  await sentry?.close(1000).catch(() => undefined);
  for (const server of servers) await new Promise((done) => server.close(done));
  await mf?.dispose();
  await rm(temp, { recursive: true, force: true });
}
