// Opt-in lane (`pnpm test:k8s-emulated`): installs the errtraq Helm chart with its quick-start
// subcharts (Postgres, Valkey, NATS) and an S3-compatible store into a namespace of its own on a
// local Kubernetes cluster, then runs the real Sentry SDK end to end through `kubectl port-forward`.
// See `--help`. SKIPs, exit 0, when it is not configured or a tool is missing (preflight.mjs).
//
// Isolation, for every cluster: one namespace named errtraq-k8sd-<random>, created here and deleted
// in `finally` (also on failure); nothing cluster-scoped is created; every kubectl and helm call
// names the configured context; only the image tags this run built are removed.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  generateErrtraqKeyPair,
  mintErrtraqJwt,
  parseEnvelope,
} from "@moriyoshi/errtraq-core";
import { fetchErrtraqToken } from "@moriyoshi/errtraq-token-client";
import * as Sentry from "@sentry/node";
import { issueCertificate } from "../../packages/testing/dist/x509-fixture.js";
import {
  assertFixtureIssues,
  assertRegression,
  captureFixtureEvents,
  initSdk,
  replayGzip,
} from "../sdk-assertions.mjs";
import { preflight, USAGE } from "./preflight.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const run = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: "utf8", ...options });
/** A reason the cluster cannot start new pods, or null: no Ready node, or every node under pressure. */
function schedulingProblem(name) {
  const listed = run("kubectl", [
    "--context",
    name,
    "get",
    "nodes",
    "-o",
    "json",
    "--request-timeout=15s",
  ]);
  if (listed.status !== 0) return "the node list is unavailable";
  const nodes = JSON.parse(listed.stdout).items;
  const usable = (node) => {
    const conditions = Object.fromEntries(
      (node.status.conditions ?? []).map((c) => [c.type, c.status]),
    );
    return (
      conditions.Ready === "True" &&
      !node.spec.unschedulable &&
      !(node.spec.taints ?? []).some(
        (t) =>
          t.effect !== "PreferNoSchedule" &&
          /^node\.kubernetes\.io\/(disk-pressure|memory-pressure|pid-pressure|not-ready|unreachable)$/.test(
            t.key,
          ),
      )
    );
  };
  if (nodes.some(usable)) return null;
  const why = nodes.map(
    (node) =>
      `${node.metadata.name}: ${(node.spec.taints ?? []).map((t) => t.key).join(", ") || "not Ready"}`,
  );
  return `no node can take new pods (${why.join("; ")}); free resources on the cluster first`;
}
const decision = preflight({
  argv,
  env: process.env,
  probe: {
    tool: (name) =>
      run(name, name === "kubectl" ? ["version", "--client"] : ["version"], {
        stdio: "ignore",
      }).status === 0 ||
      (name === "docker" &&
        run("docker", ["info"], { stdio: "ignore" }).status === 0),
    nodes: schedulingProblem,
    context: (name) =>
      run(
        "kubectl",
        [
          "--context",
          name,
          "get",
          "namespaces",
          "-o",
          "name",
          "--request-timeout=15s",
        ],
        {
          stdio: "ignore",
        },
      ).status === 0,
  },
});
if (decision.status === "skip") {
  console.log(`SKIP: ${decision.reason}`);
  process.exit(0);
}
// Docker must answer (a client without a daemon cannot build).
if (run("docker", ["info"], { stdio: "ignore" }).status !== 0) {
  console.log("SKIP: Docker is unavailable (the daemon does not answer)");
  process.exit(0);
}
const { context, strategy, registry, kindCluster, k3dCluster } =
  decision.config;

// ---- from here on a run has started: failures fail the lane --------------------------------
const started = Date.now();
const id = randomBytes(4).toString("hex");
const namespace = `errtraq-k8sd-${id}`;
const RELEASE = "errtraq";
const STACK = "stacks/kubernetes-lane.ts";
const STACK_NAME = "errtraq-k8s-lane";
const localImage = `errtraq-k8sd/errtraq:${id}`;
const pushedImage = registry ? `${registry}/errtraq:${id}` : undefined;
const builtTags = [];
const scratchRoot = resolve(root, ".agents-workspace/tmp");
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(join(scratchRoot, "k8sd-"));
const log = (message) =>
  console.log(
    `[${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s] ${message}`,
  );
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const secret = () => randomBytes(18).toString("hex");

function must(result, what) {
  if (result.status !== 0)
    throw new Error(
      `${what} failed (${result.status}): ${(result.stderr || result.stdout || "").trim().slice(-2000)}`,
    );
  return result.stdout;
}
const kubectl = (args, options = {}) =>
  run("kubectl", ["--context", context, ...args], options);
const inNs = (args, options) => kubectl(["-n", namespace, ...args], options);
const json = (args) =>
  JSON.parse(must(inNs([...args, "-o", "json"]), `kubectl ${args.join(" ")}`));
const apply = (objects) =>
  must(
    inNs(["apply", "-f", "-"], {
      input: JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }),
    }),
    "kubectl apply",
  );
const helm = (args) =>
  run("helm", ["--kube-context", context, "--namespace", namespace, ...args]);
async function waitFor(fn, label, timeoutMs = 120000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(intervalMs);
  }
  throw new Error(`timed out: ${label}${last ? `: ${last.message}` : ""}`);
}
const namespaces = () =>
  must(kubectl(["get", "namespaces", "-o", "name"]), "list namespaces")
    .split("\n")
    .filter(Boolean)
    .sort();

const forwards = [];
/** `kubectl port-forward` to a Service on a free local port; resolves to the port. */
async function forward(service, port) {
  const child = spawn(
    "kubectl",
    [
      "--context",
      context,
      "-n",
      namespace,
      "port-forward",
      `svc/${service}`,
      `:${port}`,
      "--address",
      "127.0.0.1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  forwards.push(child);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  const local = await waitFor(
    () => output.match(/127\.0\.0\.1:(\d+) ->/)?.[1],
    `port-forward ${service}: ${output}`,
    30000,
    100,
  );
  return Number(local);
}

function diagnostics() {
  console.log(`---- diagnostics for ${namespace} ----`);
  for (const args of [
    ["get", "pods,jobs,deployments,statefulsets,svc", "-o", "wide"],
    ["get", "events", "--sort-by=.lastTimestamp"],
  ])
    console.log(inNs(args).stdout);
  const pods = inNs(["get", "pods", "-o", "name"])
    .stdout.split("\n")
    .filter(Boolean);
  for (const pod of pods) {
    const described = inNs(["describe", pod]).stdout;
    if (
      /Reason:\s+(Error|ErrImage|CrashLoop)|Back-off|Failed|ErrImageNeverPull/.test(
        described,
      )
    )
      console.log(
        `--- ${pod}\n${inNs(["logs", pod, "--all-containers", "--tail=40"]).stdout}${inNs(["logs", pod, "--all-containers", "--previous", "--tail=40"]).stdout}`,
      );
  }
}

const before = namespaces();
let installed = false;
let exitCode = 0;
let sdkProxy;
try {
  log(`context ${context}, image load ${strategy}, namespace ${namespace}`);
  // 0. Build everything from the current checkout.
  if (argv.includes("--no-build")) log("--no-build: using the existing dist");
  else {
    log("pnpm build");
    must(
      run("pnpm", ["build"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] }),
      "pnpm build",
    );
  }
  const keys = await generateErrtraqKeyPair();
  // The issuer step's client: its public half is in the stack (the issuer's client registry), its
  // private half never leaves this process.
  const clientKeys = await generateErrtraqKeyPair();
  // The issuer terminates TLS itself (design section 4.4.1): a throwaway CA, the issuer's server
  // certificate for its public host, and the certificates of the mTLS client and of a stranger
  // from another CA. The private keys never leave this process except the server's, which goes
  // into a Secret of the run's namespace that only the issuer pod mounts.
  const ISSUER_HOST = "issuer.errtraq-lane.invalid";
  const issuerCa = issueCertificate({
    subject: ["CN=errtraq lane CA"],
    ca: true,
  });
  const strangerCa = issueCertificate({
    subject: ["CN=errtraq lane stranger CA"],
    ca: true,
  });
  const issuerServerCert = issueCertificate({
    subject: [`CN=${ISSUER_HOST}`],
    issuer: issuerCa,
    san: { dns: [ISSUER_HOST] },
  });
  const mtlsSubject = ["CN=lane-mtls", "O=errtraq-lane"];
  const mtlsCert = issueCertificate({ subject: mtlsSubject, issuer: issuerCa });
  const strangerCert = issueCertificate({
    subject: mtlsSubject,
    issuer: strangerCa,
  });
  const buildDir = join(scratch, "build");
  const releaseDir = join(scratch, "release");
  const env = {
    ...process.env,
    ERRTRAQ_K8S_LANE_JWKS: JSON.stringify(keys.publicJwks),
    ERRTRAQ_K8S_LANE_CLIENT_JWKS: JSON.stringify(clientKeys.publicJwks),
  };
  const cli = join(root, "packages/cli/dist/bin.js");
  must(
    run(process.execPath, [cli, "build", "--stack", STACK, "--out", buildDir], {
      cwd: root,
      env,
    }),
    "errtraq build",
  );
  log("stack built; building the image");
  must(
    run("docker", ["build", "--quiet", "-t", localImage, buildDir]),
    "docker build",
  );
  builtTags.push(localImage);
  let imageValues;
  if (strategy === "docker-shared")
    imageValues = {
      repository: "errtraq-k8sd/errtraq",
      tag: id,
      pullPolicy: "Never",
    };
  else if (strategy === "kind") {
    must(
      run("kind", ["load", "docker-image", localImage, "--name", kindCluster]),
      "kind load",
    );
    imageValues = {
      repository: "errtraq-k8sd/errtraq",
      tag: id,
      pullPolicy: "Never",
    };
  } else if (strategy === "k3d") {
    must(
      run("k3d", ["image", "import", localImage, "-c", k3dCluster]),
      "k3d image import",
    );
    imageValues = {
      repository: "errtraq-k8sd/errtraq",
      tag: id,
      pullPolicy: "Never",
    };
  } else {
    must(run("docker", ["tag", localImage, pushedImage]), "docker tag");
    builtTags.push(pushedImage);
    must(run("docker", ["push", pushedImage]), "docker push");
    const digest = must(
      run("docker", [
        "inspect",
        "--format",
        "{{index .RepoDigests 0}}",
        pushedImage,
      ]),
      "docker inspect",
    )
      .trim()
      .split("@")[1];
    assert.match(digest ?? "", /^sha256:[0-9a-f]{64}$/);
    imageValues = {
      repository: `${registry}/errtraq`,
      digest,
      pullPolicy: "IfNotPresent",
    };
  }
  must(
    run(
      process.execPath,
      [cli, "infra", "generate", "--stack", STACK, "--out", releaseDir],
      { cwd: root, env },
    ),
    "errtraq infra generate",
  );

  // 1. The namespace, the Secrets and the S3-compatible store.
  must(kubectl(["create", "namespace", namespace]), "create namespace");
  const pg = secret(),
    pgIngest = secret(),
    pgConsumer = secret(),
    pgApi = secret(),
    pgCron = secret(),
    pgRecord = secret(),
    vk = secret(),
    nats = secret(),
    s3Key = `AK${secret().slice(0, 16)}`,
    s3Secret = secret();
  const secretObject = (name, data) => ({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name },
    type: "Opaque",
    stringData: data,
  });
  apply([
    secretObject("lane-postgresql", { password: pg }),
    secretObject("lane-valkey", { password: vk }),
    secretObject("lane-nats", { token: nats }),
    {
      ...secretObject("lane-issuer-tls", {
        "tls.crt": issuerServerCert.pem,
        "tls.key": issuerServerCert.keyPem,
      }),
      type: "kubernetes.io/tls",
    },
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "lane-issuer-client-ca" },
      data: { "ca.crt": issuerCa.pem },
    },
    secretObject(`${STACK_NAME}-secrets`, {
      ERRTRAQ_DATABASE_URL: `postgres://errtraq:${pg}@${RELEASE}-postgresql:5432/errtraq`,
      // Per-role database users: the bootstrap Job creates them with these passwords.
      ERRTRAQ_DATABASE_URL_INGEST: `postgres://errtraq_ingest:${pgIngest}@${RELEASE}-postgresql:5432/errtraq`,
      ERRTRAQ_DATABASE_URL_CONSUMER: `postgres://errtraq_consumer:${pgConsumer}@${RELEASE}-postgresql:5432/errtraq`,
      ERRTRAQ_DATABASE_URL_API: `postgres://errtraq_api:${pgApi}@${RELEASE}-postgresql:5432/errtraq`,
      ERRTRAQ_DATABASE_URL_CRON: `postgres://errtraq_cron:${pgCron}@${RELEASE}-postgresql:5432/errtraq`,
      ERRTRAQ_DATABASE_URL_RECORD: `postgres://errtraq_record:${pgRecord}@${RELEASE}-postgresql:5432/errtraq`,
      ERRTRAQ_REDIS_URL: `redis://:${vk}@${RELEASE}-valkey:6379`,
      ERRTRAQ_NATS_CREDENTIALS: nats,
      ERRTRAQ_S3_ACCESS_KEY_ID: s3Key,
      ERRTRAQ_S3_SECRET_ACCESS_KEY: s3Secret,
      // The issuer's signing key: the same key the lane mints API tokens with, listed in the API's jwks.
      ERRTRAQ_ISSUER_SIGNING_KEY: JSON.stringify(keys.privateJwk),
    }),
  ]);
  const s3Labels = { "app.kubernetes.io/name": "s3" };
  const fromSecret = (name) => ({
    name,
    valueFrom: { secretKeyRef: { name: `${STACK_NAME}-secrets`, key: name } },
  });
  apply([
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: `${RELEASE}-s3` },
      spec: {
        selector: s3Labels,
        ports: [{ name: "s3", port: 7070, targetPort: 7070 }],
      },
    },
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: `${RELEASE}-s3` },
      spec: {
        replicas: 1,
        selector: { matchLabels: s3Labels },
        template: {
          metadata: { labels: s3Labels },
          spec: {
            automountServiceAccountToken: false,
            containers: [
              {
                name: "s3",
                // An S3-compatible gateway over a scratch directory (pinned by digest); the host's
                // winterbaume binary does not run in a Linux container, and MinIO is not used.
                image:
                  "versity/versitygw@sha256:8319a530d08d537426e2f855bae5280709795dc73a3f0c347973ef915d6343c5",
                command: [
                  "sh",
                  "-c",
                  'mkdir -p /data/errtraq-events && exec /usr/local/bin/versitygw --access "$ERRTRAQ_S3_ACCESS_KEY_ID" --secret "$ERRTRAQ_S3_SECRET_ACCESS_KEY" --port :7070 posix --nometa /data',
                ],
                env: [
                  fromSecret("ERRTRAQ_S3_ACCESS_KEY_ID"),
                  fromSecret("ERRTRAQ_S3_SECRET_ACCESS_KEY"),
                ],
                ports: [{ containerPort: 7070 }],
                readinessProbe: { tcpSocket: { port: 7070 }, periodSeconds: 2 },
                volumeMounts: [{ name: "data", mountPath: "/data" }],
              },
            ],
            volumes: [{ name: "data", emptyDir: {} }],
          },
        },
      },
    },
  ]);

  // 2. The release: the quick-start subcharts, the bootstrap Job as a release resource (a pre-install
  //    hook would run before the subcharts exist), the image the strategy loaded.
  const laneValues = join(scratch, "lane.values.yaml");
  writeFileSync(
    laneValues,
    JSON.stringify({
      global: { environment: "development" },
      image: imageValues,
      networkPolicy: { enabled: false },
      // The issuer's TLS material (the stack says the issuer terminates TLS; the names are the operator's).
      issuer: {
        tls: {
          secretName: "lane-issuer-tls",
          clientCa: { configMapName: "lane-issuer-client-ca" },
        },
      },
      topologySpread: { enabled: false },
      bootstrap: { hook: false },
      postgresql: {
        enabled: true,
        auth: { existingSecret: "lane-postgresql" },
      },
      valkey: { enabled: true, auth: { existingSecret: "lane-valkey" } },
      nats: { enabled: true, auth: { existingSecret: "lane-nats" } },
    }),
  );
  const chart = join(root, "infra/helm/errtraq");
  const values = [
    "-f",
    join(releaseDir, "values.generated.yaml"),
    "-f",
    laneValues,
  ];
  log("helm install (bootstrap as a release Job)");
  installed = true;
  must(
    helm([
      "upgrade",
      "--install",
      RELEASE,
      chart,
      ...values,
      "--wait",
      "--wait-for-jobs",
      "--timeout",
      "8m",
    ]),
    "helm install",
  );

  // 3. Rollout and bootstrap.
  const deployments = json(["get", "deployments"]).items;
  for (const role of ["ingest", "api", "consumer", "record", "issuer"])
    assert.ok(
      deployments.some((d) => d.metadata.name === `${RELEASE}-${role}`),
      `deployment ${role}`,
    );
  for (const d of deployments)
    assert.ok(
      (d.status.availableReplicas ?? 0) >= 1 &&
        d.status.availableReplicas === d.status.replicas,
      `${d.metadata.name} is not ready`,
    );
  log(
    `deployments ready: ${deployments.map((d) => d.metadata.name).join(", ")}`,
  );
  const bootstrapJobs = json([
    "get",
    "jobs",
    "-l",
    "app.kubernetes.io/component=bootstrap",
  ]).items;
  assert.equal(bootstrapJobs.length, 1, "one bootstrap Job");
  assert.ok(
    (bootstrapJobs[0].status.succeeded ?? 0) >= 1,
    "bootstrap Job succeeded",
  );
  log(`bootstrap Job ${bootstrapJobs[0].metadata.name} succeeded`);
  const statefulSets = json(["get", "statefulsets"]).items;
  assert.equal(statefulSets.length, 3, "postgresql, valkey and nats");

  // The issuer is a Deployment of its own with its own Service, holds its signing key and settings
  // and nothing of the backing services, and no other pod holds the key or the settings.
  const podsOf = (component) =>
    json(["get", "pods", "-l", `app.kubernetes.io/component=${component}`])
      .items;
  const envOfPod = (pod) =>
    pod.spec.containers.flatMap((c) => c.env ?? []).map((e) => e.name);
  const [issuerPod] = podsOf("issuer");
  assert.ok(issuerPod, "an issuer pod");
  const issuerEnv = envOfPod(issuerPod);
  assert.ok(issuerEnv.includes("ERRTRAQ_ISSUER_CONFIG"), "issuer settings");
  assert.ok(
    issuerPod.spec.containers
      .flatMap((c) => c.env ?? [])
      .some(
        (e) =>
          e.name === "ERRTRAQ_ISSUER_SIGNING_KEY" &&
          e.valueFrom?.secretKeyRef?.key === "ERRTRAQ_ISSUER_SIGNING_KEY",
      ),
    "the signing key comes from a Secret key",
  );
  assert.deepEqual(
    issuerEnv.filter((name) =>
      /POSTGRES|REDIS|NATS|BLOB|S3|DATABASE|QUEUE|KV/.test(name),
    ),
    [],
    "the issuer pod has no store, queue, blob or KV setting",
  );
  assert.equal(issuerPod.spec.automountServiceAccountToken, false);
  // The TLS material is mounted into the issuer pod and no other; the probe port stays plain HTTP.
  const volumesOf = (pod) => pod.spec.volumes.map((v) => v.name);
  assert.ok(
    volumesOf(issuerPod).includes("errtraq-issuer-tls") &&
      volumesOf(issuerPod).includes("errtraq-issuer-client-ca"),
    "the issuer pod mounts its server certificate and the client CA",
  );
  assert.ok(issuerEnv.includes("ERRTRAQ_ISSUER_TLS"), "issuer TLS settings");
  for (const component of ["ingest", "api", "consumer"])
    for (const pod of podsOf(component))
      assert.ok(
        !volumesOf(pod).some((name) => /issuer/.test(name)) &&
          !envOfPod(pod).includes("ERRTRAQ_ISSUER_TLS"),
        `${component} mounts nothing of the issuer's TLS`,
      );
  assert.deepEqual(
    json(["get", "service", `${RELEASE}-issuer`]).spec.ports.map((p) => [
      p.name,
      p.port,
    ]),
    [["https", 443]],
    "the issuer Service passes the TLS port through",
  );
  for (const component of ["ingest", "api", "consumer"])
    for (const pod of podsOf(component)) {
      const names = envOfPod(pod);
      assert.ok(
        !names.includes("ERRTRAQ_ISSUER_SIGNING_KEY") &&
          !names.includes("ERRTRAQ_ISSUER_CONFIG") &&
          !names.includes("ERRTRAQ_SIGNER_JWK"),
        `${component} holds nothing of the issuer`,
      );
    }
  // Per-role database users: the ingest pod holds its own credential and neither the shared one
  // (the schema owner's) nor anything else of the database; the database refuses that user
  // anything beyond reading the project keys.
  for (const pod of podsOf("ingest")) {
    const names = envOfPod(pod);
    assert.ok(names.includes("ERRTRAQ_DATABASE_URL_INGEST"), "ingest own user");
    assert.ok(
      !names.includes("ERRTRAQ_DATABASE_URL") &&
        !names.includes("ERRTRAQ_POSTGRES_SECRET") &&
        !names.includes("ERRTRAQ_DATABASE_URL_CONSUMER"),
      `the ingest pod holds a shared or foreign database credential: ${names.join(",")}`,
    );
  }
  // Every other database-facing workload holds its own user alone, never the shared one.
  for (const [component, own] of [
    ["api", "ERRTRAQ_DATABASE_URL_API"],
    ["consumer", "ERRTRAQ_DATABASE_URL_CONSUMER"],
    ["cron", "ERRTRAQ_DATABASE_URL_CRON"],
    ["record", "ERRTRAQ_DATABASE_URL_RECORD"],
  ])
    for (const pod of podsOf(component)) {
      const names = envOfPod(pod);
      assert.ok(names.includes(own), `${component} own user`);
      assert.ok(
        !names.includes("ERRTRAQ_DATABASE_URL") &&
          !names.includes("ERRTRAQ_POSTGRES_SECRET") &&
          names.filter((name) => /^ERRTRAQ_DATABASE_URL_/.test(name)).length ===
            1,
        `the ${component} pod holds the shared or a foreign database credential: ${names.join(",")}`,
      );
    }
  const psql = (user, password, sql) =>
    inNs([
      "exec",
      `${RELEASE}-postgresql-0`,
      "--",
      "env",
      `PGPASSWORD=${password}`,
      "psql",
      "-h",
      "127.0.0.1",
      "-U",
      user,
      "-d",
      "errtraq",
      "-tAc",
      sql,
    ]);
  assert.equal(
    psql("errtraq_ingest", pgIngest, "select count(*) from keys").status,
    0,
    "the ingest user reads keys",
  );
  for (const sql of [
    "select 1 from events",
    "select 1 from projects",
    "delete from keys",
    "insert into keys (pk, data) values ('x', '{}')",
    "create table intruder (x int)",
  ]) {
    const refused = psql("errtraq_ingest", pgIngest, sql);
    assert.notEqual(
      refused.status,
      0,
      `the ingest user must be refused: ${sql}`,
    );
    assert.match(refused.stderr, /permission denied/, sql);
  }
  assert.notEqual(
    psql("errtraq_consumer", pgConsumer, "select 1 from keys").status,
    0,
    "the consumer user must not read keys",
  );
  // The api and cron users read what their code reads and are refused the rest.
  for (const [user, password, sql] of [
    ["errtraq_api", pgApi, "delete from events"],
    ["errtraq_api", pgApi, "delete from projects"],
    ["errtraq_api", pgApi, "insert into keys (pk, data) values ('x', '{}')"],
    ["errtraq_cron", pgCron, "select 1 from keys"],
    ["errtraq_cron", pgCron, "delete from projects"],
    ["errtraq_cron", pgCron, "create table intruder (x int)"],
  ]) {
    const refused = psql(user, password, sql);
    assert.notEqual(refused.status, 0, `${user} must be refused: ${sql}`);
    assert.match(refused.stderr, /permission denied/, `${user}: ${sql}`);
  }
  for (const [user, password, sql] of [
    ["errtraq_api", pgApi, "select count(*) from projects"],
    ["errtraq_cron", pgCron, "select count(*) from projects"],
  ])
    assert.equal(psql(user, password, sql).status, 0, `${user}: ${sql}`);
  log(
    "database users: ingest, api, consumer and cron have their own; each is refused beyond its privileges",
  );
  json(["get", "service", `${RELEASE}-issuer`]);
  log(
    "issuer: its own Deployment and Service; signing key and settings in that pod only",
  );

  // 4. The real SDK through port-forwards.
  const ingestPort = await forward(`${RELEASE}-ingest`, 8080);
  const apiPort = await forward(`${RELEASE}-api`, 8080);
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const token = () =>
    mintErrtraqJwt({
      privateJwk: keys.privateJwk,
      issuer: "errtraq:errtraq-k8s-lane",
      org: "default",
      scopes: ["event:read", "event:write"],
    });
  let bearer = await token();
  const rawApi = (path, init = {}) =>
    fetch(`${apiOrigin}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${bearer}`, ...init.headers },
    });
  const api = async (path, init) => {
    const response = await rawApi(path, init);
    assert.equal(
      response.status,
      200,
      `API ${path}: ${await response.clone().text()}`,
    );
    return response.json();
  };
  const base = "/api/0/projects/default/default";
  const [key] = await api(`${base}/keys/`);
  assert.ok(key?.public, `a project key: ${JSON.stringify(key)}`);
  const dsn = new URL(key.dsn?.public ?? key.dsn);
  assert.equal(dsn.username, key.public);
  const projectPath = dsn.pathname;
  let replay;
  let sessionSeen = false;
  let proxyError;
  sdkProxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const decoded =
        req.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes;
      const envelope = parseEnvelope(decoded);
      if (envelope.items.some((item) => item.headers.type === "session"))
        sessionSeen = true;
      if (
        !replay &&
        envelope.items.some((item) => item.headers.type === "event")
      )
        replay = {
          bytes,
          encoding: req.headers["content-encoding"],
          url: req.url,
        };
      const outgoing = httpRequest(
        {
          host: "127.0.0.1",
          port: ingestPort,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${ingestPort}` },
        },
        (response) => {
          res.writeHead(response.statusCode ?? 500, response.headers);
          response.pipe(res);
        },
      );
      outgoing.on("error", (error) => {
        proxyError = error;
        res.statusCode = 502;
        res.end();
      });
      outgoing.end(bytes);
    } catch (error) {
      proxyError = error;
      res.statusCode = 500;
      res.end();
    }
  });
  await new Promise((resolveListen, reject) => {
    sdkProxy.once("error", reject);
    sdkProxy.listen(0, "127.0.0.1", resolveListen);
  });
  const proxyPort = sdkProxy.address().port;
  initSdk(
    Sentry,
    `http://${dsn.username}@127.0.0.1:${proxyPort}${projectPath}`,
  );
  await captureFixtureEvents(Sentry);
  if (proxyError) throw proxyError;
  const { issues, first } = await assertFixtureIssues({
    base,
    api,
    rawApi,
    waitFor: (fn, label) => waitFor(fn, label, 90000, 250),
    unauthenticated: async (path) =>
      (await fetch(`${apiOrigin}${path}`)).status,
  });
  assert.ok(sessionSeen, "the SDK sent a session");
  const counts = issues.map((x) => [x.id, x.count]).sort();
  await replayGzip(replay, (url, init) =>
    fetch(`http://127.0.0.1:${ingestPort}${url}`, init),
  );
  await delay(3000);
  assert.deepEqual(
    (await api(`${base}/issues/`)).map((x) => [x.id, x.count]).sort(),
    counts,
    "the replayed envelope is idempotent",
  );
  await assertRegression(
    { api, waitFor: (fn, label) => waitFor(fn, label, 90000, 250) },
    Sentry,
    first,
  );
  await Sentry.close(2000);
  await new Promise((r) => sdkProxy.close(r));
  sdkProxy = undefined;
  log("real SDK: grouping, counts, paging, auth, replay and regression passed");

  // 4b. The token issuer: a client with private_key_jwt gets a token through a port-forward, and
  //     the API accepts it (its errtraq issuer entry lists the issuer's key).
  //     The issuer terminates TLS in its pod: the requests are real TLS handshakes through the
  //     port-forward (to the Service's TLS port), trusting the lane's CA only.
  const issuerPort = await forward(`${RELEASE}-issuer`, 443);
  const ISSUER_ORIGIN = `https://${ISSUER_HOST}`;
  // The client signs the assertion for the issuer's public origin (its audience); the request goes
  // to the port-forward, with the issuer's host as the TLS server name. `client` presents a certificate.
  const viaForwardAs =
    (client) =>
    (input, init = {}) =>
      new Promise((done, fail) => {
        const url = new URL(String(input));
        const body = init.body === undefined ? undefined : String(init.body);
        const req = httpsRequest(
          {
            host: "127.0.0.1",
            port: issuerPort,
            path: url.pathname + url.search,
            method: init.method ?? "GET",
            servername: ISSUER_HOST,
            ca: issuerCa.pem,
            ...(client ? { cert: client.pem, key: client.keyPem } : {}),
            headers: Object.fromEntries(
              new Headers(init.headers ?? {}).entries(),
            ),
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () =>
              done(
                new Response(Buffer.concat(chunks), {
                  status: res.statusCode,
                  headers: Object.fromEntries(
                    Object.entries(res.headers).filter(
                      ([, v]) => typeof v === "string",
                    ),
                  ),
                }),
              ),
            );
          },
        );
        req.once("error", fail);
        req.end(body);
      });
  const viaForward = viaForwardAs();
  const jwksDocument = await (
    await viaForward(`${ISSUER_ORIGIN}/.well-known/jwks.json`)
  ).json();
  assert.deepEqual(
    jwksDocument.keys.map((k) => k.kid),
    keys.publicJwks.keys.map((k) => k.kid),
    "the issuer publishes the key the API trusts",
  );
  const issued = await fetchErrtraqToken({
    tokenUrl: `${ISSUER_ORIGIN}/token`,
    clientId: "lane-client",
    privateJwk: clientKeys.privateJwk,
    scope: ["event:read"],
    fetch: viaForward,
  });
  assert.deepEqual(issued.scope, ["event:read"]);
  const withIssued = await fetch(`${apiOrigin}${base}/issues/`, {
    headers: { authorization: `Bearer ${issued.accessToken}` },
  });
  assert.equal(
    withIssued.status,
    200,
    `the API accepts an issued token: ${await withIssued.clone().text()}`,
  );
  assert.deepEqual(
    (await withIssued.json()).map((x) => x.id).sort(),
    (await api(`${base}/issues/`)).map((x) => x.id).sort(),
    "the issued token reads the same issues as the run's own token",
  );
  // The ceiling is the client's: a scope outside it is refused, and so is a key that is not registered.
  await assert.rejects(
    fetchErrtraqToken({
      tokenUrl: `${ISSUER_ORIGIN}/token`,
      clientId: "lane-client",
      privateJwk: clientKeys.privateJwk,
      scope: ["event:write"],
      fetch: viaForward,
    }),
    (error) => error.status === 400 && error.code === "invalid_scope",
  );
  await assert.rejects(
    fetchErrtraqToken({
      tokenUrl: `${ISSUER_ORIGIN}/token`,
      clientId: "lane-client",
      privateJwk: keys.privateJwk,
      fetch: viaForward,
    }),
    (error) => error.status === 401,
  );
  // mTLS (design section 4.4.1): the pod verifies the client certificate against the mounted CA.
  const mtlsToken = (client, clientId = "lane-mtls") =>
    viaForwardAs(client)(`${ISSUER_ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        scope: "event:read",
      }).toString(),
    });
  const mtlsIssued = await mtlsToken(mtlsCert);
  assert.equal(mtlsIssued.status, 200, await mtlsIssued.clone().text());
  const mtlsBody = await mtlsIssued.json();
  assert.equal(mtlsBody.scope, "event:read");
  assert.equal(
    (
      await fetch(`${apiOrigin}${base}/issues/`, {
        headers: { authorization: `Bearer ${mtlsBody.access_token}` },
      })
    ).status,
    200,
    "the API accepts a token issued to an mTLS client",
  );
  assert.equal((await mtlsToken(undefined)).status, 401, "no certificate");
  assert.equal(
    (await mtlsToken(strangerCert)).status,
    401,
    "a certificate with the right name from another CA",
  );
  assert.equal(
    (await mtlsToken(mtlsCert, "lane-client")).status,
    401,
    "a certificate is not the credential of a private_key_jwt client",
  );
  // The issued token carries read only: a write (a bulk issue update) is refused by the API.
  assert.equal(
    (
      await fetch(`${apiOrigin}${base}/issues/`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${issued.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "resolved" }),
      })
    ).status,
    403,
    "a read token cannot update issues",
  );
  log(
    "issuer (TLS in the pod): a private_key_jwt client and an mTLS client got tokens through port-forward; the API accepted them and enforced the scope; no certificate, another CA and a mismatched client were refused",
  );

  // 5. The restart test: kill the consumer and the record pod (grouped recording on queue-nats) mid-run;
  // no event is lost or double counted.
  const burstUrl = `http://127.0.0.1:${ingestPort}/api/${projectPath.slice(1)}/envelope/?sentry_key=${dsn.username}`;
  const send = (n) =>
    Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const eventId = (0xc0de0000 + n * 100 + i)
          .toString(16)
          .padStart(32, "0");
        return fetch(burstUrl, {
          method: "POST",
          body: `{"event_id":"${eventId}"}\n{"type":"event"}\n{"event_id":"${eventId}","message":"consumer restart burst"}\n`,
        });
      }),
    );
  const queuePods = (component) =>
    json(["get", "pods", "-l", `app.kubernetes.io/component=${component}`])
      .items;
  const victims = ["consumer", "record"].map((component) => {
    const [victim] = queuePods(component);
    assert.ok(victim, `a ${component} pod`);
    return [component, victim];
  });
  // Grouped recording: the record workload consumes the record stream; the consumer produces to it.
  assert.ok(
    envOfPod(victims[1][1]).includes("ERRTRAQ_QUEUE_RECORD_NATS_STREAM"),
    "the record pod is bound to the record stream",
  );
  assert.ok(
    envOfPod(victims[0][1]).includes("ERRTRAQ_QUEUE_RECORD_NATS_STREAM"),
    "the consumer pod is bound to the record stream it produces to",
  );
  assert.ok((await send(1)).every((r) => r.status === 200));
  for (const [component, victim] of victims)
    must(
      inNs([
        "delete",
        "pod",
        victim.metadata.name,
        "--grace-period=0",
        "--force",
        "--wait=false",
      ]),
      `delete ${component} pod`,
    );
  assert.ok(
    (await send(2)).every((r) => r.status === 200),
    "ingest keeps accepting while the consumer and the record role are down",
  );
  for (const [component, victim] of victims)
    await waitFor(
      () => {
        const pods = queuePods(component);
        return (
          pods.length === 1 &&
          pods[0].metadata.name !== victim.metadata.name &&
          pods[0].status.containerStatuses?.every((c) => c.ready)
        );
      },
      `the replacement ${component} pod to become ready`,
      180000,
      1000,
    );
  bearer = await token();
  await waitFor(
    async () =>
      (await api(`${base}/issues/`)).find(
        (x) => x.title === "consumer restart burst",
      )?.count === "40",
    "all 40 events of the restart test counted exactly once",
    120000,
    1000,
  );
  log(
    "consumer and record pods killed mid-run (grouped recording on NATS): 40 of 40 events delivered, none duplicated",
  );

  // 6. Every CronJob once, by a Job created from it.
  const cronItems = json(["get", "cronjobs"]).items;
  const cronJobs = cronItems.map((c) => c.metadata.name);
  assert.equal(cronJobs.length, 3, `three CronJobs: ${cronJobs}`);
  // A CronJob has no standing pod, so its user is checked on the template: its own, never the shared.
  for (const item of cronItems) {
    const names = item.spec.jobTemplate.spec.template.spec.containers
      .flatMap((c) => c.env ?? [])
      .map((e) => e.name);
    assert.ok(
      names.includes("ERRTRAQ_DATABASE_URL_CRON") &&
        !names.includes("ERRTRAQ_DATABASE_URL") &&
        !names.includes("ERRTRAQ_POSTGRES_SECRET"),
      `${item.metadata.name} runs as the cron database user alone: ${names.join(",")}`,
    );
  }
  for (const name of cronJobs) {
    const job = `lane-${name.replace(`${RELEASE}-cron-`, "")}`;
    must(
      inNs(["create", "job", job, `--from=cronjob/${name}`]),
      `create job from ${name}`,
    );
    await waitFor(
      () => {
        const status = json(["get", "job", job]).status;
        if (status.failed) throw new Error(`job ${job} failed`);
        return status.succeeded;
      },
      `job ${job} to complete`,
      180000,
      1000,
    );
  }
  log(`cron jobs ran once each: ${cronJobs.join(", ")}`);

  // 7. The hook path: an upgrade runs the bootstrap Job as a pre-upgrade hook (idempotent), and
  //    the DSN key and the stored issues survive it.
  const keyBefore = key.public;
  must(
    helm([
      "upgrade",
      RELEASE,
      chart,
      ...values,
      "--set",
      "bootstrap.hook=true",
      "--wait",
      "--timeout",
      "8m",
    ]),
    "helm upgrade with the bootstrap hook",
  );
  const remaining = json([
    "get",
    "jobs",
    "-l",
    "app.kubernetes.io/component=bootstrap",
  ]).items;
  assert.equal(
    remaining.length,
    0,
    "the hook Job is deleted on success and the release Job was replaced",
  );
  bearer = await token();
  assert.equal(
    (await api(`${base}/keys/`))[0].public,
    keyBefore,
    "bootstrap is idempotent",
  );
  assert.equal(
    (await api(`${base}/issues/`)).length,
    5,
    "issues survive the upgrade",
  );
  for (const d of json(["get", "deployments"]).items)
    assert.equal(
      d.status.availableReplicas,
      d.status.replicas,
      `${d.metadata.name} ready after upgrade`,
    );
  log("helm upgrade with the pre-upgrade hook succeeded");

  // 8. The archive role (K-D6). A local cluster has no workload identity (no IAM, no OIDC
  //    federation, no S3 Tables), and no static key may stand in for one, so the archive workloads
  //    are not started here. What a local cluster can prove is that its API server accepts the
  //    archive release and what it would run: a server-side dry-run of the rendered chart in this
  //    namespace (nothing is created), checked on the objects as the server returns them.
  const archiveRelease = join(scratch, "archive-release");
  const digestA = `sha256:${"a".repeat(64)}`;
  const digestB = `sha256:${"b".repeat(64)}`;
  must(
    run(
      process.execPath,
      [
        cli,
        "infra",
        "generate",
        "--stack",
        "stacks/kubernetes-archive.ts",
        "--out",
        archiveRelease,
        "--image-digest",
        digestA,
        "--archive-image-digest",
        digestB,
      ],
      { cwd: root, env },
    ),
    "errtraq infra generate (archive)",
  );
  const archiveOverlay = join(scratch, "archive.values.yaml");
  writeFileSync(
    archiveOverlay,
    JSON.stringify({
      workloadIdentity: {
        archive: {
          mode: "web-identity",
          roleArn: "arn:aws:iam::000000000000:role/example-errtraq-archive",
          region: "us-east-1",
          gcpServiceAccount:
            "errtraq-archive@example-project.iam.gserviceaccount.com",
        },
        api: { mode: "pod-identity", region: "us-east-1" },
      },
      networkPolicy: {
        enabled: true,
        ingressFrom: [
          { namespaceSelector: { matchLabels: { team: "ingress" } } },
        ],
        egress: { enabled: true, to: [{ ipBlock: { cidr: "10.20.0.0/16" } }] },
        archiveEgress: { to: [{ ipBlock: { cidr: "10.30.1.0/24" } }] },
      },
    }),
  );
  const manifests = must(
    run("helm", [
      "template",
      "errtraq-arch",
      join(root, "infra/helm/errtraq"),
      "--namespace",
      namespace,
      "-f",
      join(archiveRelease, "values.generated.yaml"),
      "-f",
      archiveOverlay,
    ]),
    "helm template (archive)",
  );
  const dryRun = JSON.parse(
    must(
      inNs(["apply", "--dry-run=server", "-o", "json", "-f", "-"], {
        input: manifests,
      }),
      "kubectl apply --dry-run=server (archive release)",
    ),
  );
  const objects = dryRun.kind === "List" ? dryRun.items : [dryRun];
  const named = (kind, name) =>
    objects.find((o) => o.kind === kind && o.metadata.name === name);
  const staticKey =
    /(^|_)(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|HMAC)(_|$)|^AWS_(ACCESS|SECRET|SESSION)/;
  const archiveDeployment = named("Deployment", "errtraq-arch-archive");
  assert.ok(archiveDeployment, "the archive Deployment is accepted");
  const archivePods = [
    archiveDeployment.spec.template,
    ...objects
      .filter(
        (o) =>
          o.kind === "CronJob" &&
          o.spec.jobTemplate.spec.template.metadata.labels[
            "app.kubernetes.io/component"
          ] === "archive",
      )
      .map((o) => o.spec.jobTemplate.spec.template),
  ];
  assert.deepEqual(
    objects
      .filter((o) => o.kind === "CronJob")
      .map((o) => o.metadata.name)
      .sort(),
    [
      "errtraq-arch-cron-archive-planner",
      "errtraq-arch-cron-bundle-cleanup",
      "errtraq-arch-cron-retention",
      "errtraq-arch-cron-staged-recovery",
    ],
    "the archive jobs and the cron jobs are accepted",
  );
  for (const pod of archivePods) {
    const container = pod.spec.containers[0];
    assert.match(
      container.image,
      /errtraq-archive@sha256:b{64}$/,
      "the archive pods run the archive image",
    );
    assert.equal(pod.spec.serviceAccountName, "errtraq-arch-archive");
    assert.equal(pod.spec.automountServiceAccountToken, false);
    const token = pod.spec.volumes.find((v) => v.name === "errtraq-aws-token");
    assert.equal(
      token?.projected.sources[0].serviceAccountToken.audience,
      "sts.amazonaws.com",
      "the audience-bound token is projected",
    );
    const env = Object.fromEntries(
      container.env.map((e) => [e.name, e.value ?? e.valueFrom]),
    );
    assert.equal(
      env.AWS_WEB_IDENTITY_TOKEN_FILE,
      "/var/run/secrets/errtraq/aws/token",
    );
    for (const entry of container.env) {
      assert.ok(!staticKey.test(entry.name), `${entry.name} in an archive pod`);
      const key = entry.valueFrom?.secretKeyRef?.key ?? "";
      assert.ok(!staticKey.test(key), `Secret key ${key} in an archive pod`);
    }
  }
  const archiveAccount = named("ServiceAccount", "errtraq-arch-archive");
  assert.equal(
    archiveAccount.metadata.annotations["iam.gke.io/gcp-service-account"],
    "errtraq-archive@example-project.iam.gserviceaccount.com",
  );
  // The API reads the archive through an EKS Pod Identity association: no token volume at all.
  const apiPod = named("Deployment", "errtraq-arch-api").spec.template;
  assert.ok(
    !(apiPod.spec.volumes ?? []).some((v) => v.projected),
    "no token projected into the API pod",
  );
  assert.match(apiPod.spec.containers[0].image, /errtraq-archive@/);
  // Only the archive and the API are on the archive image, and only those two have an identity.
  for (const o of objects.filter((o) => o.kind === "Deployment")) {
    const image = o.spec.template.spec.containers[0].image;
    assert.equal(
      /errtraq-archive@/.test(image),
      ["errtraq-arch-archive", "errtraq-arch-api"].includes(o.metadata.name),
      `${o.metadata.name} image ${image}`,
    );
  }
  assert.ok(
    named("NetworkPolicy", "errtraq-arch-archive-egress"),
    "the archive egress policy is accepted",
  );
  log(
    "archive release: accepted by the API server (server-side dry-run), archive image, identity annotation and audience-bound token present, no static key; the workloads themselves need a real workload identity and are not started here",
  );
  console.log(
    `PASS: k8s-emulated (${context}, ${strategy}) in ${((Date.now() - started) / 1000).toFixed(0)}s`,
  );
} catch (error) {
  exitCode = 1;
  console.error(`FAIL: ${error.stack ?? error}`);
  try {
    diagnostics();
  } catch {}
} finally {
  await Sentry.close(1000).catch(() => {});
  if (sdkProxy) await new Promise((r) => sdkProxy.close(r));
  for (const child of forwards) child.kill();
  if (installed) {
    const result = helm(["uninstall", RELEASE, "--wait", "--timeout", "3m"]);
    log(`helm uninstall: ${result.status === 0 ? "ok" : result.stderr.trim()}`);
  }
  const deleted = kubectl([
    "delete",
    "namespace",
    namespace,
    "--ignore-not-found",
    "--wait=true",
    "--timeout=180s",
  ]);
  log(
    `namespace ${namespace}: ${deleted.status === 0 ? "deleted" : deleted.stderr.trim()}`,
  );
  for (const tag of builtTags) {
    // The kubelet removes the exited containers of the deleted pods a moment after the namespace
    // is gone, and Docker refuses to remove an image they still reference: retry briefly.
    let removed = run("docker", ["rmi", tag]);
    for (let attempt = 0; attempt < 12 && removed.status !== 0; attempt += 1) {
      await delay(5000);
      removed = run("docker", ["rmi", tag]);
    }
    log(
      `image ${tag}: ${removed.status === 0 ? "removed" : removed.stderr.trim()}`,
    );
  }
  rmSync(scratch, { recursive: true, force: true });
  const after = namespaces();
  const same = JSON.stringify(after) === JSON.stringify(before);
  log(
    `namespaces ${same ? "back to what they were" : `DIFFER: before ${before} after ${after}`}`,
  );
  if (!same) exitCode = 1;
}
process.exit(exitCode);
