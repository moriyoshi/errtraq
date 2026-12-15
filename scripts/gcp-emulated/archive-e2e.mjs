import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { create as createArchive } from "@moriyoshi/errtraq-archive-iceberg/gcp";
import { gcsCatalogArchive } from "@moriyoshi/errtraq-archive-iceberg/stack";
import { create as createBlob } from "@moriyoshi/errtraq-blob-gcs/runtime";
import {
  bootstrapDeployed,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
} from "@moriyoshi/errtraq-core";
import { create as createKv } from "@moriyoshi/errtraq-kv-firestore/runtime";
import { createHandler } from "@moriyoshi/errtraq-platform-cloud-run/handler";
import { create as createQueue } from "@moriyoshi/errtraq-queue-pubsub/runtime";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { create as createStore } from "@moriyoshi/errtraq-store-firestore/runtime";
import * as Sentry from "@sentry/node";
import { startCatalog } from "./archive-catalog.mjs";
import { CATALOG_HOST, routeFetch } from "./archive-routing.mjs";
import { freePort, PROJECT } from "./containers.mjs";
import { admin, fakeIdToken, startMetadata } from "./e2e.mjs";

const STACK = "gcp-archive-emu";
const REGION = "europe-west1";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 24 * 3600 * 1000;

/**
 * The archive tier on the Cloud Run platform against the emulators. Three services, all the
 * unmodified output of `errtraq build` (`archive-stack.ts`): `shared` (ingest, Pub/Sub push
 * consumer), `archive` (the `archive.project` consumer, over the native Iceberg engine) and `api`
 * (federated reads). Nothing of the product is replaced. The harness supplies what no emulator
 * provides: an in-memory Iceberg REST catalog in place of the private Lakekeeper service (the
 * catalog host is routed to it by a Node preload, `archive-preload.mjs`), the metadata server's
 * ID tokens, and the Scheduler: the archive service's `archive-planner` job is ticked in this
 * process with the same adapters. The warehouse bucket is a bucket of the GCS emulator (the
 * `storage.googleapis.com` host is routed to it). Flow: events older than the project's
 * retention are seeded, one live event is sent through the Sentry SDK, the planner enqueues
 * `archive.project`, Pub/Sub pushes it to the archive service, which archives the old events
 * and removes them from Firestore, and the API pages every event across the watermark.
 */
export async function runArchiveE2e(emulators) {
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "g7-archive-e2e-"));
  const metadata = await startMetadata();
  const suffix = Date.now().toString(36);
  const bucket = `errtraq-e2e-${suffix}`;
  const warehouseBucket = `errtraq-wh-${suffix}`;
  const topic = (physical) => `projects/${PROJECT}/topics/${STACK}-${physical}`;
  const subscription = (physical) =>
    `projects/${PROJECT}/subscriptions/${STACK}-${physical}`;
  const children = [];
  const logs = new Map();
  let catalogServer;
  try {
    // 1. Build the three services of the archive stack.
    const built = spawnSync(
      process.execPath,
      [
        "packages/cli/dist/bin.js",
        "build",
        "--stack",
        "scripts/gcp-emulated/archive-stack.ts",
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
    // 2. Resources that Terraform creates in a deployment, and the catalog stand-in.
    for (const name of [bucket, warehouseBucket])
      await admin(
        emulators.gcsOrigin,
        "POST",
        `/storage/v1/b?project=${PROJECT}`,
        { name },
      );
    catalogServer = await startCatalog({ directory, bucket: warehouseBucket });
    const ports = {
      shared: await freePort(),
      archive: await freePort(),
      api: await freePort(),
    };
    const pubsub = `http://${emulators.env.PUBSUB_EMULATOR_HOST}`;
    const pushHost =
      process.env.ERRTRAQ_PUBSUB_PUSH_HOST ?? "host.docker.internal";
    for (const [physical, service] of [
      ["ingest", "shared"],
      ["archive_project", "archive"],
    ]) {
      await admin(pubsub, "PUT", `/v1/${topic(physical)}`, {});
      await admin(pubsub, "PUT", `/v1/${subscription(physical)}`, {
        topic: topic(physical),
        ackDeadlineSeconds: 60,
        pushConfig: {
          pushEndpoint: `http://${pushHost}:${ports[service]}/_errtraq/push/${physical}`,
        },
      });
    }
    // 3. Bootstrap the project and seed the events older than its retention.
    const environment = {
      FIRESTORE_EMULATOR_HOST: emulators.env.FIRESTORE_EMULATOR_HOST,
    };
    const bindings = {
      ERRTRAQ_STORE_DATABASE: "(default)",
      ERRTRAQ_KV_DATABASE: "(default)",
    };
    const store = createStore({
      config: { projectId: PROJECT, location: REGION },
      bindings,
      environment,
    });
    const kv = createKv({
      config: { projectId: PROJECT, location: REGION },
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
      retentionDays: 30,
    });
    const { dsn: deployedDsn } = JSON.parse(secret);
    const key = new URL(deployedDsn).username;
    const projectId = new URL(deployedDsn).pathname.slice(1);
    const keys = await generateErrtraqKeyPair();
    const token = await mintErrtraqJwt({
      privateJwk: keys.privateJwk,
      issuer: `errtraq:${STACK}`,
      org: "default",
    });
    const tag = Math.random().toString(16).slice(2, 10).padStart(8, "0");
    const issueId = `issue-${tag}`;
    const OLD = 12;
    const RECENT = 4;
    const expected = [];
    for (let n = 0; n < OLD + RECENT; n++) {
      const old = n < OLD;
      const base = old ? Date.now() - 400 * DAY : Date.now() - 60 * 1000;
      const receivedAt = new Date(
        base + Math.floor(n / 2) * 1000,
      ).toISOString();
      const eventId = `${tag}${String(n).padStart(24, "0")}`;
      expected.push({ eventId, receivedAt, old });
      const fields = {
        projectId,
        issueId,
        eventId,
        receivedAt,
        timestamp: receivedAt,
      };
      await store.recordEvent(
        {
          ...fields,
          fingerprint: "fp-archive-e2e",
          title: "archive e2e error",
          culprit: "e2e",
          type: "Error",
          metadata: {},
          level: "error",
        },
        {
          ...fields,
          level: "error",
          tags: {},
          payload: { message: `event ${n}` },
        },
      );
    }
    expected.sort(
      (a, b) =>
        b.receivedAt.localeCompare(a.receivedAt) ||
        b.eventId.localeCompare(a.eventId),
    );
    // 4. Run the three services like Cloud Run instances.
    const archiveBindings = {
      ERRTRAQ_ARCHIVE_CATALOG_URI: `https://${CATALOG_HOST}/catalog`,
      ERRTRAQ_ARCHIVE_WAREHOUSE: "errtraq",
      ERRTRAQ_ARCHIVE_BUCKET: warehouseBucket,
      ERRTRAQ_ARCHIVE_KEY_PREFIX: "warehouse",
    };
    const common = {
      ...process.env,
      GCE_METADATA_HOST: metadata.host,
      FIRESTORE_EMULATOR_HOST: emulators.env.FIRESTORE_EMULATOR_HOST,
      PUBSUB_EMULATOR_HOST: emulators.env.PUBSUB_EMULATOR_HOST,
      ERRTRAQ_STORE_DATABASE: "(default)",
      ERRTRAQ_BLOB_BUCKET: bucket,
      ERRTRAQ_INGEST_RATE_LIMIT: "disabled",
      ERRTRAQ_OIDC_AUDIENCE: "errtraq-push",
      ARCHIVE_PRELOAD_CATALOG: catalogServer.origin,
      ARCHIVE_PRELOAD_STORAGE: emulators.gcsOrigin,
      ERRTRAQ_AUTH_CONFIG: JSON.stringify({
        issuers: [
          {
            preset: "errtraq",
            issuer: `errtraq:${STACK}`,
            jwks: keys.publicJwks,
          },
        ],
      }),
    };
    const serviceEnv = {
      shared: {
        ERRTRAQ_KV_DATABASE: "(default)",
        ERRTRAQ_QUEUE_INGEST_TOPIC: topic("ingest"),
        ERRTRAQ_QUEUE_SOURCE_INGEST: subscription("ingest"),
      },
      archive: {
        ...archiveBindings,
        ERRTRAQ_QUEUE_ARCHIVE_PROJECT_TOPIC: topic("archive_project"),
        ERRTRAQ_QUEUE_SOURCE_ARCHIVE_PROJECT: subscription("archive_project"),
      },
      api: archiveBindings,
    };
    const preload = pathToFileURL(
      resolve("scripts/gcp-emulated/archive-preload.mjs"),
    ).href;
    for (const name of ["shared", "archive", "api"]) {
      const child = spawn(
        process.execPath,
        ["--import", preload, join(directory, "build", name, "index.mjs")],
        {
          env: { ...common, PORT: String(ports[name]), ...serviceEnv[name] },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      logs.set(name, "");
      for (const stream of [child.stdout, child.stderr])
        stream.setEncoding("utf8").on("data", (chunk) => {
          logs.set(name, (logs.get(name) + chunk).slice(-6000));
        });
      children.push({ name, child });
    }
    const allLogs = () =>
      [...logs].map(([name, text]) => `--- ${name}\n${text}`).join("\n");
    const waitFor = async (fn, label, ms = 60000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        for (const { name, child } of children)
          if (child.exitCode !== null)
            throw new Error(`${name} exited during ${label}:\n${allLogs()}`);
        const value = await fn().catch(() => undefined);
        if (value) return value;
        await delay(250);
      }
      throw new Error(`timed out: ${label}\n${allLogs()}`);
    };
    for (const name of Object.keys(ports))
      await waitFor(
        async () =>
          (await fetch(`http://127.0.0.1:${ports[name]}/_errtraq/health`)).ok,
        `${name} health`,
      );
    // 5. One live event through the SDK and the ingest push (it stays hot).
    Sentry.init({
      dsn: `http://${key}@127.0.0.1:${ports.shared}/${projectId}`,
    });
    Sentry.captureMessage("archive e2e live event");
    assert.equal(
      await Sentry.flush(15000),
      true,
      "the SDK delivered the event",
    );
    await waitFor(async () => {
      const rows = await fetch(
        `http://127.0.0.1:${ports.api}/api/0/projects/default/default/issues/`,
        { headers: { authorization: `Bearer ${token}` } },
      ).then((r) => r.json());
      return rows.some((row) => row.title.includes("archive e2e live event"));
    }, "the live event grouped through Pub/Sub push");
    // 6. The planner of the archive service, ticked here with the same adapters (no Scheduler).
    const tokens = {
      googleIdToken: async () => fakeIdToken(),
      googleAccessToken: async () => "owner",
    };
    const routedFetch = routeFetch(globalThis.fetch, {
      catalog: catalogServer.origin,
      storage: emulators.gcsOrigin,
    });
    const archiveSelection = gcsCatalogArchive({
      projectId: PROJECT,
      location: REGION,
      image: `registry.example/errtraq/catalog@sha256:${"b".repeat(64)}`,
    });
    const archive = createArchive({
      config: archiveSelection.config,
      environment: archiveBindings,
      bindings: { ...tokens, fetch: routedFetch },
      dependencies: {},
    });
    const queueSelection = pubsubQueue({
      projectId: PROJECT,
      region: REGION,
      mode: "per-topic",
      pushAuth: "none",
    });
    const queue = createQueue({
      config: queueSelection.config,
      bindings: {
        ERRTRAQ_QUEUE_ARCHIVE_PROJECT_TOPIC: topic("archive_project"),
      },
      topics: {
        "archive.project": {
          physical: "archive_project",
          producerBinding: "ERRTRAQ_QUEUE_ARCHIVE_PROJECT_TOPIC",
        },
      },
      environment: { PUBSUB_EMULATOR_HOST: emulators.env.PUBSUB_EMULATOR_HOST },
    });
    const blob = createBlob({
      config: {
        location: REGION,
        auth: { mode: "none" },
        endpoint: emulators.gcsOrigin,
      },
      bindings: { ERRTRAQ_BLOB_BUCKET: bucket },
      environment: {},
    });
    const planner = createHandler({
      roles: ["archive"],
      http: [],
      adapters: { store, blob, kv, queue, archive },
      stackArchive: true,
      verifyCron: async () => true,
      invocationTimeoutMs: 100000,
    });
    const tick = async () => {
      const response = await planner(
        new Request("http://archive.invalid/_errtraq/cron/archive-planner", {
          method: "POST",
        }),
      );
      assert.equal(response.status, 204, "the archive-planner job ran");
    };
    const stillHot = async () =>
      (
        await store.events.scanOlderThan(
          projectId,
          new Date(Date.now() - 30 * DAY).toISOString(),
          {
            limit: 100,
          },
        )
      ).items.length;
    assert.equal(await stillHot(), OLD, "the old events start in Firestore");
    const deadline = Date.now() + 90000;
    while ((await stillHot()) > 0) {
      if (Date.now() > deadline)
        throw new Error(`events were not archived in time\n${allLogs()}`);
      await tick();
      await delay(3000);
    }
    assert.equal(
      catalogServer.catalog.tables.size,
      1,
      "the archive service created the table through the catalog",
    );
    console.log(
      `PASS archive: ${OLD} events moved from Firestore to Iceberg (catalog commits: ${catalogServer.catalog.state.commits})`,
    );
    // 7. The API pages every event across the watermark, from the archive and Firestore.
    const headers = { authorization: `Bearer ${token}` };
    const origin = `http://127.0.0.1:${ports.api}`;
    const pageAll = async (limit) => {
      const ids = [];
      let cursor;
      for (let guard = 0; guard < 200; guard++) {
        const response = await fetch(
          `${origin}/api/0/issues/${issueId}/events/?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
          { headers },
        );
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        ids.push(...body.map((event) => event.eventID));
        cursor = /rel="next"; results="true"; cursor="([^"]+)"/.exec(
          response.headers.get("link") ?? "",
        )?.[1];
        if (!cursor) return ids;
      }
      throw new Error("paging did not terminate");
    };
    const want = expected.map((event) => event.eventId);
    for (const limit of [3, 100])
      assert.deepEqual(
        await pageAll(limit),
        want,
        `page sequence with limit ${limit}`,
      );
    const archivedId = expected.find((event) => event.old).eventId;
    const detail = await fetch(
      `${origin}/api/0/projects/default/default/events/${archivedId}/`,
      { headers },
    );
    assert.equal(detail.status, 200, "an archived event detail is served");
    console.log(
      `PASS archive read: ${want.length} events paged gapless and ordered through the API, an archived event served`,
    );
  } finally {
    await Sentry.close(1000).catch(() => undefined);
    for (const { child } of children) {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => child.once("exit", r)),
          delay(5000),
        ]);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
    catalogServer?.close();
    metadata.close();
  }
}
