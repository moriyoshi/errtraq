import { fork, spawn, spawnSync } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createAwsTestNamespace } from "../../../packages/testing/src/aws-emulator.ts";
import { client } from "../client.mjs";
import { defaultBinary } from "../emulator-binary.mjs";
import { moduleShapes } from "../shapes.mjs";
import { createEdgeRouter } from "./edge.mjs";
import { functionEnvironment } from "./environment.mjs";
import { functionUrlServer } from "./function-url.mjs";

const args = process.argv.slice(2);
if (args.some((arg) => !["--serve", "--cdn"].includes(arg)))
  throw new Error(`Unsupported argument: ${args.join(" ")}`);
const binary = defaultBinary();
try {
  await access(binary);
} catch {
  console.log(
    "SKIP emulate:aws-ui: winterbaume is absent; run pnpm aws-emulator:install first.",
  );
  process.exit(0);
}
const root = resolve(".agents-workspace/tmp");
await mkdir(root, { recursive: true });
const temp = await mkdtemp(join(root, "ui-i-aws-"));
const stack = "scripts/aws-emulated/ui/stack.ts";
const build = join(temp, "build");
const infra = join(temp, "infra");
const processes = [];
const servers = [];
let namespace;
let stopping = false;
let pump;
let pumpFailure;
let emulator;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function port() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const result = server.address().port;
  await new Promise((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  return result;
}
function run(command, argv, env = process.env) {
  const result = spawnSync(command, argv, { env, encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`${command} failed: ${result.stdout} ${result.stderr}`);
}
function startWorker(bundle, env) {
  const child = fork(resolve("scripts/aws-emulated/ui/worker.mjs"), [bundle], {
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  processes.push(child);
  let sequence = 0;
  const pending = new Map();
  let ready;
  const started = new Promise((done, reject) => {
    ready = done;
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`worker exited: ${code}`)));
  });
  child.on("exit", (code) => {
    for (const call of pending.values())
      call.reject(new Error(`worker exited: ${code}`));
    pending.clear();
  });
  child.on("message", (message) => {
    if (message.ready) {
      ready();
      return;
    }
    const call = pending.get(message.id);
    if (call) {
      pending.delete(message.id);
      message.error
        ? call.reject(new Error(message.error))
        : call.resolve(message.result);
    }
  });
  return {
    started,
    invoke: (event) =>
      new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        child.send({ id, event });
      }),
  };
}
async function listen(server, number) {
  servers.push(server);
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(number, "127.0.0.1", done);
  });
}
try {
  // Build before importing workspace runtime packages: their published entries live in dist.
  // The absent-emulator check above stays usable in an unbuilt checkout.
  run("pnpm", ["build"]);
  run("pnpm", ["--filter", "@moriyoshi/errtraq-ui", "build"]);
  const {
    bootstrapDeployed,
    generateErrtraqKeyPair,
    mintErrtraqJwt,
    renderUiShell,
    resolveUiConfig,
  } = await import("@moriyoshi/errtraq-core");
  const { DynamoKV } = await import("@moriyoshi/errtraq-kv-dynamodb/runtime");
  const { DynamoStore } = await import(
    "@moriyoshi/errtraq-store-dynamodb/runtime"
  );
  const emulatorPort = await port();
  const endpoint = `http://127.0.0.1:${emulatorPort}`;
  emulator = spawn(
    binary,
    ["--host", "127.0.0.1", "--port", String(emulatorPort)],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  for (let i = 0; ; i++) {
    if (emulator.exitCode !== null) throw new Error("winterbaume exited");
    try {
      await fetch(endpoint, { signal: AbortSignal.timeout(500) });
      break;
    } catch {
      if (i === 300) throw new Error("winterbaume did not start");
      await wait(100);
    }
  }
  const api = client(endpoint);
  const shape = await moduleShapes();
  namespace = await createAwsTestNamespace(
    api,
    shape.table,
    shape.queue,
    undefined,
    shape.kv,
    shape.ttl,
    shape.kvTtl,
    shape.metadata,
  );
  const attributes = await api.sqs("GetQueueAttributes", {
    QueueUrl: namespace.queueUrl,
    AttributeNames: ["QueueArn"],
  });
  const arn = attributes.Attributes.QueueArn;
  const ingestPort = await port();
  const apiPort = await port();
  const edgePort = args.includes("--cdn") ? await port() : undefined;
  const ingestOrigin = `http://127.0.0.1:${ingestPort}`;
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const origin = edgePort ? `http://127.0.0.1:${edgePort}` : apiOrigin;
  const keys = await generateErrtraqKeyPair();
  const token = await mintErrtraqJwt({
    privateJwk: keys.privateJwk,
    issuer: "errtraq:ui-emulated",
    org: "default",
  });
  const buildEnv = {
    ...process.env,
    ERRTRAQ_UI_EMULATOR_JWKS: JSON.stringify(keys.publicJwks),
    ERRTRAQ_UI_EMULATOR_INGEST_URL: ingestOrigin,
    ERRTRAQ_UI_EMULATOR_CDN: edgePort ? "1" : "0",
    ...(edgePort ? { ERRTRAQ_UI_EMULATOR_API_URL: origin } : {}),
  };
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
    "${module.blob.bucket_name}": namespace.bucket,
    "${module.store.table_name}": namespace.table,
    "${module.kv.table_name}": namespace.kvTable,
    '${module.queue.queues["shared"]["url"]}': namespace.queueUrl,
    '${module.queue.queues["shared"]["arn"]}': arn,
  };
  const environment = {
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "emulator",
    AWS_SECRET_ACCESS_KEY: "emulator",
    AWS_ENDPOINT_URL_DYNAMODB: endpoint,
    AWS_ENDPOINT_URL_S3: endpoint,
    AWS_ENDPOINT_URL_SQS: endpoint,
  };
  const store = new DynamoStore({
    table: namespace.table,
    region: "us-east-1",
    environment,
    endpoint,
  });
  const kv = new DynamoKV({
    table: namespace.kvTable,
    region: "us-east-1",
    environment,
    endpoint,
  });
  let secret;
  await bootstrapDeployed({
    stackName: "ui-emulated",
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
  if (!edgePort)
    await cp(join(build, "ui/site"), join(build, "api/ui"), {
      recursive: true,
    });
  // What Terraform's ui-shell.tf renders (the parity test pins the bytes): the API function's
  // ERRTRAQ_UI_SHELL, or the index.html object behind CloudFront.
  const uiShell = renderUiShell(
    await readFile(join(build, "ui/site/index.html"), "utf8"),
    resolveUiConfig(platform.ui_config),
  ).html;
  const workers = {};
  for (const id of ["api", "ingest", "consumer"]) {
    workers[id] = startWorker(join(build, id, "index.mjs"), {
      ...environment,
      ...functionEnvironment(platform, id, outputs, uiShell),
      LAMBDA_TASK_ROOT: join(build, id),
      NODE_ENV: "production",
    });
    await workers[id].started;
  }
  await listen(functionUrlServer(workers.ingest.invoke), ingestPort);
  await listen(functionUrlServer(workers.api.invoke), apiPort);
  if (edgePort)
    await listen(await createEdgeRouter(build, apiOrigin, uiShell), edgePort);
  if (!edgePort) {
    const manifest = JSON.parse(
      await readFile(join(build, "ui/manifest.json"), "utf8"),
    );
    const asset = manifest.assets.find((item) => item.encodings?.br);
    if (!asset) throw new Error("The UI build has no Brotli asset to check");
    const expected = await readFile(join(build, "ui/site", `${asset.path}.br`));
    await new Promise((done, reject) => {
      get(
        `${apiOrigin}/${asset.path}`,
        { headers: { "accept-encoding": "br" } },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            if (
              response.statusCode !== 200 ||
              response.headers["content-encoding"] !== "br" ||
              !Buffer.concat(chunks).equals(expected)
            )
              return reject(
                new Error(
                  "The Lambda UI Brotli response does not match the built variant",
                ),
              );
            console.log(
              `UI Brotli response: ${asset.path}, ${expected.length} bytes, verified`,
            );
            done();
          });
          response.on("error", reject);
        },
      ).on("error", reject);
    });
  }
  // Lambda/SQS acknowledges successful message IDs; failed IDs remain visible for retry.
  pump = (async () => {
    while (!stopping) {
      const messages =
        (
          await api.sqs("ReceiveMessage", {
            QueueUrl: namespace.queueUrl,
            MaxNumberOfMessages: 10,
            AttributeNames: ["All"],
          })
        ).Messages ?? [];
      if (!messages.length) {
        await wait(200);
        continue;
      }
      const result = await workers.consumer.invoke({
        Records: messages.map((m) => ({
          messageId: m.MessageId,
          receiptHandle: m.ReceiptHandle,
          body: m.Body,
          attributes: m.Attributes,
          eventSourceARN: arn,
        })),
      });
      const failed = new Set(
        (result.batchItemFailures ?? []).map((item) => item.itemIdentifier),
      );
      for (const message of messages)
        if (!failed.has(message.MessageId))
          await api.sqs("DeleteMessage", {
            QueueUrl: namespace.queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          });
    }
  })().catch((error) => {
    pumpFailure = error;
    stopping = true;
  });
  if (args.includes("--serve")) {
    console.log(
      `UI: ${origin}\nIngest: ${ingestOrigin}\nJWT: ${token}\nDSN: ${dsn}\nPress Ctrl-C to stop.`,
    );
    await new Promise((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  } else {
    const { seed } = await import(
      pathToFileURL(resolve("packages/ui/e2e/seed.mjs")).href
    );
    await seed(dsn);
    const issueUrl = `${origin}/api/0/projects/default/default/issues/`;
    for (let i = 0; ; i++) {
      const response = await fetch(issueUrl, {
        headers: { authorization: `Bearer ${token}` },
      });
      const issues = response.ok ? await response.json() : [];
      if (issues.length === 2 && issues.some((issue) => issue.count === "3"))
        break;
      if (pumpFailure) throw pumpFailure;
      if (i === 300) throw new Error("Timed out waiting for seeded events");
      await wait(100);
    }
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
        "rejects a bad JWT|lists issues|draws a sparkline|shows the histogram|shows the stack trace",
        "--grep-invert",
        "signs in through the identity provider",
      ],
      {
        stdio: "inherit",
        env: { ...process.env, ERRTRAQ_UI_URL: origin, ERRTRAQ_TOKEN: token },
      },
    );
    const status = await new Promise((done, reject) => {
      browser.once("error", reject);
      browser.once("exit", done);
    });
    if (status !== 0) throw new Error(`Playwright failed (${status})`);
  }
  stopping = true;
  await pump;
  if (pumpFailure) throw pumpFailure;
} finally {
  stopping = true;
  if (pump) await pump;
  for (const server of servers) await new Promise((done) => server.close(done));
  for (const child of processes) child.kill("SIGTERM");
  if (namespace) await namespace.close();
  emulator?.kill("SIGTERM");
  await rm(temp, { recursive: true, force: true });
}
