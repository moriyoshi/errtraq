import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { IcebergRestCatalog } from "@moriyoshi/errtraq-archive-iceberg/catalog";
import {
  ensureArchiveTable,
  NativeArchiveStore,
  s3LocationMapper,
} from "@moriyoshi/errtraq-archive-iceberg/native";
import { S3BlobStore } from "@moriyoshi/errtraq-blob-s3/runtime";
import { parseFlags } from "../gcp-verify/lib.mjs";

export { parseFlags };

/**
 * The owner-run probe of M6k0 (`.agents-docs/LTM/M6J_WORKERS_ARCHIVE.md` sections 1.5 and 7.5): what R2 Data Catalog
 * (Basin Catalog) really accepts from the native Workers committer. It is meant to be run by the
 * owner, once, against a throwaway bucket of a real Cloudflare account, with a scoped API token;
 * see `.agents-docs/LTM/M6K0_PROBE_RUNBOOK.md`. Agents never run it against a real account: they test
 * it against the in-memory fake catalog (`probe.test.mjs`) and the local Lakekeeper stack
 * (`standin.opt-in.test.mjs`), through `--stand-in`.
 *
 * Safety model, in the order the code applies it:
 *   1. every refusal happens before any network call (`loadProbeConfig`): the account, the bucket
 *      (a name that starts with `errtraq-probe-`), `--disposable` and a typed `--confirm
 *      <account>/<bucket>` are all required, secrets come from the environment only, and a real run
 *      and a stand-in run exclude each other (a stand-in refuses Cloudflare hosts, a real run
 *      refuses everything else), so neither can reach the other's target by a typo;
 *   2. the bucket must be empty when a run starts;
 *   3. everything the probe writes is recorded in a ledger (the state file); cleanup deletes
 *      exactly the ledger's objects and the tables and namespace it created, never a listing.
 */

const ACCOUNT = /^[0-9a-f]{32}$/;
const BUCKET = /^errtraq-probe-[a-z0-9][a-z0-9-]{0,40}$/;
const CLOUDFLARE_HOST = /(^|\.)(cloudflarestorage|cloudflare)\.com$/;
const RUN_ID = /^[a-z0-9]{4,16}$/;
export const PHASES = ["run", "observe", "cleanup"];

const flagValue = (flags, name) =>
  flags[name] === true ? undefined : flags[name];

function integer(flags, name, fallback, min, max) {
  const value = Number(flagValue(flags, name) ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new RangeError(
      `Refusing: --${name} must be an integer ${min}..${max}`,
    );
  return value;
}

/**
 * The run configuration; throws `Refusing: ...` when anything is missing, malformed or ambiguous.
 * Nothing here touches the network or the filesystem.
 */
export function loadProbeConfig(flags, env = {}, phase = "run") {
  const refuse = (message) => {
    throw new Error(`Refusing: ${message}`);
  };
  if (!PHASES.includes(phase)) refuse(`unknown phase ${phase}`);
  if (flags.disposable !== true)
    refuse("pass --disposable to confirm the bucket and account are throwaway");
  const account = flagValue(flags, "account");
  if (!account || !ACCOUNT.test(account))
    refuse("--account must be the 32-hex Cloudflare account id");
  const bucket = flagValue(flags, "bucket");
  if (!bucket || !BUCKET.test(bucket))
    refuse("--bucket must be a throwaway bucket named errtraq-probe-<suffix>");
  if (flags.confirm !== `${account}/${bucket}`)
    refuse(`--confirm must be exactly ${account}/${bucket}`);
  const catalogUri = flagValue(flags, "catalog-uri");
  const warehouse = flagValue(flags, "warehouse");
  if (!catalogUri || !warehouse)
    refuse(
      "--catalog-uri and --warehouse are required (the values the catalog enable step printed)",
    );
  let catalogUrl;
  try {
    catalogUrl = new URL(catalogUri);
  } catch {
    refuse("--catalog-uri is not a URL");
  }
  const standIn = flags["stand-in"] === true;
  const cloudflare = CLOUDFLARE_HOST.test(catalogUrl.hostname);
  let s3Endpoint;
  let s3Region;
  if (standIn) {
    if (cloudflare) refuse("--stand-in must not point at a Cloudflare host");
    s3Endpoint = flagValue(flags, "s3-endpoint");
    if (!s3Endpoint) refuse("--stand-in needs --s3-endpoint");
    if (CLOUDFLARE_HOST.test(new URL(s3Endpoint).hostname))
      refuse("--stand-in must not point at a Cloudflare host");
    s3Region = flagValue(flags, "s3-region") ?? "us-east-1";
  } else {
    if (catalogUrl.protocol !== "https:" || !cloudflare)
      refuse(
        "--catalog-uri must be an https Cloudflare URL (use --stand-in for a local stack)",
      );
    if (flags["s3-endpoint"] !== undefined || flags["s3-region"] !== undefined)
      refuse("--s3-endpoint and --s3-region exist for --stand-in only");
    s3Endpoint = `https://${account}.r2.cloudflarestorage.com`;
    s3Region = "auto";
  }
  const token = env.CLOUDFLARE_API_TOKEN;
  const accessKeyId = env.R2_ACCESS_KEY_ID ?? (standIn ? "test" : undefined);
  const secretAccessKey =
    env.R2_SECRET_ACCESS_KEY ?? (standIn ? "test" : undefined);
  if (!standIn && !token)
    refuse(
      "set CLOUDFLARE_API_TOKEN (the scoped catalog token) in the environment",
    );
  if (!accessKeyId || !secretAccessKey)
    refuse(
      "set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY (an R2 S3 API token scoped to the bucket) in the environment",
    );
  const runId = flagValue(flags, "run-id") ?? randomBytes(3).toString("hex");
  if (!RUN_ID.test(runId))
    refuse("--run-id must be 4 to 16 lowercase letters or digits");
  if (phase !== "run" && !flagValue(flags, "run-id"))
    refuse(`--phase ${phase} needs the --run-id of the run it follows`);
  return {
    phase,
    account,
    bucket,
    standIn,
    catalogUri: catalogUrl.toString().replace(/\/+$/, ""),
    warehouse,
    s3Endpoint,
    s3Region,
    token,
    accessKeyId,
    secretAccessKey,
    runId,
    namespace: `probe_${runId}`,
    commits: integer(flags, "commits", 12, 1, 100),
    events: integer(flags, "events", 6, 2, 50),
    appendMore: integer(flags, "append-more", 0, 0, 50),
    stateDir: resolve(
      flagValue(flags, "state-dir") ?? ".agents-workspace/tmp/r2-probe",
    ),
    dryRun: flags["dry-run"] === true,
  };
}

/** What a run would do, for `--dry-run` and the top of every report. No secret appears in it. */
export function describePlan(config) {
  return {
    phase: config.phase,
    runId: config.runId,
    target: config.standIn
      ? "stand-in (local stack)"
      : "real Cloudflare account",
    account: config.account,
    bucket: config.bucket,
    catalogUri: config.catalogUri,
    warehouse: config.warehouse,
    s3Endpoint: config.s3Endpoint,
    namespace: config.namespace,
    commits: config.commits,
    events: config.events,
    steps: STEP_PLAN[config.phase],
  };
}

const STEP_PLAN = {
  run: [
    "preflight: the bucket is empty",
    "config: GET /v1/config (endpoints, uri, prefix)",
    "create-v3: create a v3 events table (Q2), v2 as the fallback probe",
    "load: location form and vended credentials (Q1, Q9)",
    "append: native append, files written through the S3 API (Q3)",
    "stale-requirement: assert-ref-snapshot-id and assert-table-uuid enforcement (Q5)",
    "commit-validation: a snapshot naming a manifest list that does not exist, on a scratch table (Q3)",
    "deletion-vector: deleteWhere writes a Puffin DV (Q4)",
    "hard-erase: rewrite the masked files, replace snapshot",
    "expire: remove-snapshots through the API and object removal (Q7)",
    "commit-burst: sequential appends, latency, 409 and 429 counts, large snapshot list (Q8)",
    "maintenance-state: the table as compaction and expiry will find it",
  ],
  observe: [
    "load the table of the run, list the bucket, diff against the ledger",
    "read back through the native reader: are masked rows still masked after compaction (Q6)",
    "which objects the catalog removed or wrote itself (Q7)",
  ],
  cleanup: [
    "DROP the tables this run created (purge), drop the namespace",
    "delete the ledger's objects that still exist, and nothing else",
  ],
};

// ------------------------------------------------------------------ plumbing

export function createScrubber(secrets) {
  const values = secrets.filter((s) => typeof s === "string" && s.length >= 6);
  return (text) => {
    let out = String(text);
    for (const value of values) out = out.split(value).join("***");
    return out;
  };
}

/** A `fetch` that records method, path, status, timing and rate-limit headers of every call. */
export function recordingFetch(inner, wire, scrub) {
  return async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const started = Date.now();
    let response;
    try {
      response = await inner(input, init);
    } catch (error) {
      wire.push({
        method: init?.method ?? "GET",
        path: url.pathname + url.search,
        status: 0,
        ms: Date.now() - started,
        error: scrub(error instanceof Error ? error.message : String(error)),
      });
      throw error;
    }
    const entry = {
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      status: response.status,
      ms: Date.now() - started,
    };
    for (const name of ["retry-after", "x-ratelimit-remaining", "ratelimit"])
      if (response.headers.get(name)) entry[name] = response.headers.get(name);
    if (response.status >= 400)
      entry.body = scrub((await response.clone().text()).slice(0, 600));
    wire.push(entry);
    return response;
  };
}

/** A `BlobStore` that records every key it writes (the ledger) and every key it deletes itself. */
function ledgerBlobs(inner, keys, deleted) {
  const record = { put: keys, delete: deleted };
  return new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const set = record[property];
      if (!set) return value.bind(target);
      return async (key, ...rest) => {
        if (property === "put") set.add(key);
        const result = await value.call(target, key, ...rest);
        if (property === "delete") set.add(key);
        return result;
      };
    },
  });
}

function describeError(error, scrub) {
  const out = {
    name: error?.name ?? "Error",
    message: scrub(String(error?.message ?? error)).slice(0, 500),
  };
  if (typeof error?.status === "number") out.status = error.status;
  if (error?.body) out.body = error.body;
  else if (error?.rawBody) out.rawBody = scrub(error.rawBody).slice(0, 400);
  return out;
}

const namesOf = (object) => Object.keys(object ?? {}).sort();
const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** The REST URL of a table, from the catalog's own effective config (for the calls the client lacks). */
async function tableUrl(catalog, config, namespace, table) {
  const properties = await catalog.properties();
  const base = (properties.uri ?? config.catalogUri).replace(/\/+$/, "");
  const prefix = await catalog.prefix();
  return `${base}/v1${prefix ? `/${prefix}` : ""}/namespaces/${encodeURIComponent(namespace)}${table ? `/tables/${encodeURIComponent(table)}` : ""}`;
}

function s3Store(config, fetchImpl) {
  return new S3BlobStore({
    bucket: config.bucket,
    region: config.s3Region,
    endpoint: config.s3Endpoint,
    forcePathStyle: true,
    credentials: async () => ({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    }),
    allowedPrefixes: [""],
    requestTimeoutMs: 60_000,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

async function allKeys(blobs, prefix = "") {
  const keys = [];
  let cursor;
  do {
    const page = await blobs.list(prefix, cursor, 1000);
    keys.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return keys;
}

const statePath = (config) =>
  resolve(config.stateDir, `${config.runId}.state.json`);
const reportPath = (config, phase) =>
  resolve(config.stateDir, `${config.runId}.${phase}.report.json`);

async function loadState(config) {
  let state;
  try {
    state = JSON.parse(await readFile(statePath(config), "utf8"));
  } catch {
    throw new Error(
      `Refusing: no state file for run ${config.runId} in ${config.stateDir} (the run phase writes it)`,
    );
  }
  if (state.account !== config.account || state.bucket !== config.bucket)
    throw new Error(
      "Refusing: the state file belongs to another account or bucket",
    );
  return state;
}

// -------------------------------------------------------------------- events

const SUBJECT = "probe-subject@example.org";
const OTHER = "probe-bystander@example.org";
const PROJECT = "1";

function probeEvents(runId, count, offset = 0) {
  return Array.from({ length: count }, (_, i) => {
    const n = offset + i;
    const at = `2024-03-01T00:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
    return {
      projectId: PROJECT,
      eventId: `probe-${runId}-${n}`,
      issueId: "probe-issue",
      timestamp: at,
      receivedAt: at,
      level: "error",
      tags: { probe: runId },
      payload: { n, message: `synthetic event ${n}` },
      user: { email: offset === 0 && n % 2 === 0 ? SUBJECT : OTHER },
    };
  });
}
const batchOf = (id, events) => ({
  batchId: id,
  dayRange: ["2024-03-01", "2024-03-01"],
  rows: events,
});

// ------------------------------------------------------------------- the run

/**
 * Run one phase. `deps` is for tests: `fetchImpl` stands in for the network (catalog and S3),
 * `blobs` for the bucket, `now` for the clock. Returns the report; writes the state and report
 * files unless `deps.write === false`.
 */
export async function runProbe(config, deps = {}) {
  const scrub = createScrubber([
    config.token,
    config.accessKeyId,
    config.secretAccessKey,
  ]);
  const report = {
    kind: "r2-catalog-probe",
    plan: describePlan(config),
    startedAt: new Date().toISOString(),
    steps: [],
    wire: [],
  };
  if (config.dryRun) {
    report.dryRun = true;
    return report;
  }
  const wire = report.wire;
  const rfetch = recordingFetch(
    deps.fetchImpl ?? ((i, n) => fetch(i, n)),
    wire,
    scrub,
  );
  const rawBlobs =
    deps.blobs ?? s3Store(config, deps.fetchImpl ? rfetch : undefined);
  const catalog = new IcebergRestCatalog({
    uri: config.catalogUri,
    warehouse: config.warehouse,
    auth: config.token
      ? { type: "bearer", token: config.token }
      : { type: "none" },
    fetch: rfetch,
    requestTimeoutMs: 120_000,
  });
  const namespace = [config.namespace];
  const write = deps.write !== false;
  if (write) await mkdir(config.stateDir, { recursive: true });

  let state;
  if (config.phase === "run") {
    state = {
      runId: config.runId,
      account: config.account,
      bucket: config.bucket,
      catalogUri: config.catalogUri,
      warehouse: config.warehouse,
      namespace: config.namespace,
      tables: [],
      keys: [],
      deleted: [],
      startedAt: report.startedAt,
    };
  } else state = await loadState(config);
  const ledger = new Set(state.keys);
  const removedByUs = new Set(state.deleted ?? []);
  const blobs = ledgerBlobs(rawBlobs, ledger, removedByUs);
  const save = async () => {
    state.keys = [...ledger].sort();
    state.deleted = [...removedByUs].sort();
    if (write)
      await writeFile(statePath(config), JSON.stringify(state, null, 2));
  };

  const step = async (id, question, title, fn) => {
    const started = Date.now();
    try {
      const out = (await fn()) ?? {};
      const { status = "ok", ...details } = out;
      report.steps.push({
        id,
        question,
        title,
        status,
        ms: Date.now() - started,
        ...details,
      });
      return out;
    } catch (error) {
      report.steps.push({
        id,
        question,
        title,
        status: "error",
        ms: Date.now() - started,
        error: describeError(error, scrub),
      });
      return undefined;
    } finally {
      await save();
    }
  };

  if (config.phase === "run") await runPhase();
  else if (config.phase === "observe") await observePhase();
  else await cleanupPhase();

  report.finishedAt = new Date().toISOString();
  report.summary = Object.fromEntries(
    ["ok", "differs", "error", "skipped"].map((status) => [
      status,
      report.steps.filter((s) => s.status === status).length,
    ]),
  );
  if (write)
    await writeFile(
      reportPath(config, config.phase),
      JSON.stringify(report, null, 2),
    );
  return report;

  // ---------------------------------------------------------------- run

  async function runPhase() {
    // 1. Nothing pre-existing can be touched: the bucket starts empty.
    const existing = await rawBlobs.list("", undefined, 1);
    if (existing.items.length > 0)
      throw new Error(
        `Refusing: bucket ${config.bucket} is not empty (first key ${existing.items[0]}); the probe needs a fresh throwaway bucket`,
      );
    report.steps.push({
      id: "preflight",
      title: "the bucket is empty",
      status: "ok",
      ms: 0,
    });
    await save();

    const cfg = await step("config", "Q1", "GET /v1/config", async () => {
      const value = await catalog.getConfig();
      const properties = await catalog.properties();
      return {
        catalogUri: config.catalogUri,
        effectiveUri: properties.uri ?? null,
        prefix: (await catalog.prefix()) ?? null,
        defaultKeys: namesOf(value.defaults),
        overrideKeys: namesOf(value.overrides),
        endpoints: value.endpoints ?? null,
        status: value.endpoints ? "ok" : "differs",
        note: value.endpoints
          ? "the catalog lists its endpoints"
          : "no `endpoints` field: the supported routes are unknown beyond what the calls below show",
      };
    });
    if (!cfg) return;

    // 2. Table creation: v3 first, v2 only to learn whether the fallback exists.
    const table = "events";
    const created = await step(
      "create-v3",
      "Q2",
      "create a v3 table",
      async () => {
        state.namespace = config.namespace;
        const result = await ensureArchiveTable(catalog, namespace, {
          formatVersion: 3,
          table,
          // R2 Data Catalog refuses write.metadata.metrics.* (as the R2 archive does).
          metricsProperties: false,
        });
        state.tables.push(table);
        const metadata = result.metadata;
        return {
          status: metadata["format-version"] === 3 ? "ok" : "differs",
          formatVersion: metadata["format-version"],
          location: metadata.location,
          metadataLocation: result["metadata-location"] ?? null,
          propertyKeys: namesOf(metadata.properties),
          nextRowId: metadata["next-row-id"] ?? null,
        };
      },
    );
    if (created?.formatVersion !== 3) {
      await step(
        "create-v2-fallback",
        "Q2",
        "create a v2 table (what the fallback would be)",
        async () => {
          const v2 = "events_v2";
          const result = await ensureArchiveTable(catalog, namespace, {
            formatVersion: 2,
            table: v2,
            // R2 Data Catalog refuses write.metadata.metrics.* (as the R2 archive does).
            metricsProperties: false,
          });
          state.tables.push(v2);
          return {
            formatVersion: result.metadata["format-version"],
            location: result.metadata.location,
          };
        },
      );
      if (!created) return;
    }

    // 3. Location form and vended credentials.
    let store;
    await step(
      "load",
      "Q1/Q9",
      "load the table, with and without vended credentials",
      async () => {
        const plain = await catalog.loadTable(namespace, table, {
          snapshots: "all",
        });
        const location = plain.metadata.location ?? "";
        const match = /^s3a?:\/\/([^/]+)\/(.*)$/.exec(location);
        const detail = {
          location,
          locationScheme: location.split(":")[0],
          locationBucket: match?.[1] ?? null,
          configKeys: namesOf(plain.config),
        };
        let vended;
        try {
          const delegated = await catalog.loadTable(namespace, table, {
            accessDelegation: "vended-credentials",
            snapshots: "all",
          });
          vended = {
            configKeys: namesOf(delegated.config),
            storageCredentials: Array.isArray(delegated["storage-credentials"])
              ? delegated["storage-credentials"].length
              : null,
          };
        } catch (error) {
          vended = { error: describeError(error, scrub) };
        }
        if (match && match[1] === config.bucket) {
          store = new NativeArchiveStore({
            catalog,
            namespace,
            table,
            blobs,
            locations: s3LocationMapper({ bucket: config.bucket }),
            formatVersion: 3,
            orphanGraceMs: 1000,
          });
          return { ...detail, vended };
        }
        return {
          ...detail,
          vended,
          status: "differs",
          note: "the table location is not s3://<this bucket>/...; a LocationMapper for this form must be written before the data steps can run",
        };
      },
    );
    const skip = (id, question, title) =>
      report.steps.push({
        id,
        question,
        title,
        status: "skipped",
        ms: 0,
        note: "no usable table location",
      });
    if (!store) {
      for (const [id, q, t] of [
        ["append", "Q3", "native append"],
        ["stale-requirement", "Q5", "requirement enforcement"],
        ["deletion-vector", "Q4", "deletion vector"],
        ["hard-erase", "", "hard erase"],
        ["expire", "Q7", "expiry"],
        ["commit-burst", "Q8", "commit burst"],
      ])
        skip(id, q, t);
      return;
    }

    // 4. Append: files written through the S3 API, committed through the REST catalog.
    const events = probeEvents(config.runId, config.events);
    await step(
      "append",
      "Q3",
      "native append of S3-written files, read back",
      async () => {
        const result = await store.append(
          batchOf(`probe-${config.runId}-1`, events),
        );
        const loaded = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        const snapshot = (loaded.snapshots ?? []).find(
          (s) => String(s["snapshot-id"]) === String(result.snapshotId),
        );
        const page = await store.query({ projectId: PROJECT, limit: 100 });
        const one = await store.getEvent(PROJECT, events[0].eventId);
        const kept =
          snapshot?.summary?.["errtraq.batch-id"] === `probe-${config.runId}-1`;
        const objects = await allKeys(rawBlobs);
        return {
          status:
            kept && page.items.length === events.length && one
              ? "ok"
              : "differs",
          snapshotId: String(result.snapshotId),
          rowCount: result.rowCount,
          customSummaryPreserved: kept,
          summaryKeys: namesOf(snapshot?.summary),
          hasBatch: await store.hasBatch(`probe-${config.runId}-1`, [
            "2024-03-01",
            "2024-03-01",
          ]),
          rowsReadBack: page.items.length,
          currentSnapshotIsOurs:
            String(loaded["current-snapshot-id"]) === String(result.snapshotId),
          nextRowId: loaded["next-row-id"] ?? null,
          objectsInBucket: objects.length,
          objectSuffixes: [
            ...new Set(objects.map((k) => k.slice(k.lastIndexOf(".")))),
          ].sort(),
          objectsWrittenByCatalog: objects.filter((k) => !ledger.has(k)).length,
        };
      },
    );

    // 5. Requirements: does a stale assertion get a 409?
    await step(
      "stale-requirement",
      "Q5",
      "assert-ref-snapshot-id and assert-table-uuid are enforced",
      async () => {
        const before = (
          await catalog.loadTable(namespace, table, { snapshots: "refs" })
        ).metadata;
        const stale = before["current-snapshot-id"];
        await store.append(
          batchOf(
            `probe-${config.runId}-2`,
            probeEvents(config.runId, 2, 1000),
          ),
        );
        const outcome = {};
        const attempt = async (name, requirement) => {
          try {
            await catalog.commit(namespace, table, {
              requirements: [requirement],
              updates: [
                {
                  action: "set-properties",
                  updates: { "errtraq.probe": name },
                },
              ],
            });
            outcome[name] = { accepted: true };
          } catch (error) {
            outcome[name] = { accepted: false, ...describeError(error, scrub) };
          }
        };
        await attempt("stale-ref", {
          type: "assert-ref-snapshot-id",
          ref: "main",
          "snapshot-id": stale,
        });
        await attempt("wrong-uuid", {
          type: "assert-table-uuid",
          uuid: "00000000-0000-4000-8000-000000000000",
        });
        const enforced =
          outcome["stale-ref"].accepted === false &&
          outcome["wrong-uuid"].accepted === false;
        return {
          status: enforced ? "ok" : "differs",
          outcome,
          staleRefStatus: outcome["stale-ref"].status ?? null,
          note: enforced
            ? "both stale requirements were rejected"
            : "a stale requirement was ACCEPTED: the 409 retry and the stale-holder fencing do not hold on this catalog",
        };
      },
    );

    // 6. Does the catalog verify what a commit names? (on a scratch table, which this poisons)
    await step(
      "commit-validation",
      "Q3",
      "a snapshot naming a manifest list that does not exist",
      async () => {
        const scratch = "events_scratch";
        await ensureArchiveTable(catalog, namespace, {
          formatVersion: 3,
          table: scratch,
          // R2 Data Catalog refuses write.metadata.metrics.* (as the R2 archive does).
          metricsProperties: false,
        });
        state.tables.push(scratch);
        const meta = (
          await catalog.loadTable(namespace, scratch, { snapshots: "refs" })
        ).metadata;
        const id = BigInt(`0x${randomBytes(7).toString("hex")}`);
        try {
          await catalog.commit(namespace, scratch, {
            requirements: [
              {
                type: "assert-ref-snapshot-id",
                ref: "main",
                "snapshot-id": null,
              },
            ],
            updates: [
              {
                action: "add-snapshot",
                snapshot: {
                  "snapshot-id": id,
                  "sequence-number": 1,
                  "timestamp-ms": Date.now(),
                  "manifest-list": `s3://${config.bucket}/${config.namespace}/does-not-exist.avro`,
                  summary: { operation: "append" },
                  "first-row-id": Number(meta["next-row-id"] ?? 0),
                  "added-rows": 0,
                },
              },
              {
                action: "set-snapshot-ref",
                "ref-name": "main",
                type: "branch",
                "snapshot-id": id,
              },
            ],
          });
          return {
            status: "differs",
            accepted: true,
            note: "the catalog accepted a snapshot whose manifest list does not exist: it does not validate file existence",
          };
        } catch (error) {
          return {
            accepted: false,
            error: describeError(error, scrub),
            note: "the catalog rejected it: it validates what a commit names",
          };
        }
      },
    );

    // 7. A deletion vector.
    const subject = events
      .filter((e) => e.user.email === SUBJECT)
      .map((e) => e.eventId);
    let masked;
    await step(
      "deletion-vector",
      "Q4",
      "deleteWhere commits a Puffin deletion vector",
      async () => {
        masked = await store.deleteWhere({
          erasureId: `probe-${config.runId}-e1`,
          projectId: PROJECT,
          selector: { kind: "eventIds", eventIds: subject },
          before: "2024-03-02T00:00:00.000Z",
        });
        const after = await store.query({ projectId: PROJECT, limit: 100 });
        const hidden = subject.every(
          (id) => !after.items.some((e) => e.eventId === id),
        );
        const loaded = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        return {
          status:
            hidden && masked.rowsDeleted === subject.length ? "ok" : "differs",
          snapshotId: masked.snapshotId,
          rowsDeleted: masked.rowsDeleted,
          files: masked.files.length,
          subjectHiddenByNativeReader: hidden,
          puffinInBucket: (await allKeys(rawBlobs)).filter((k) =>
            k.endsWith(".puffin"),
          ).length,
          snapshotsNow: (loaded.snapshots ?? []).length,
        };
      },
    );

    // 8. Hard erase, and what is left to find before expiry.
    await step(
      "hard-erase",
      "Q3/Q4",
      "hardErase rewrites the masked files (replace snapshot)",
      async () => {
        if (!masked?.files?.length)
          return {
            status: "skipped",
            note: "no masked files (the deletion vector step failed)",
          };
        const result = await store.hardErase({
          erasureId: `probe-${config.runId}-e1`,
          files: masked.files,
        });
        return {
          snapshotId: result.snapshotId,
          hitsBeforeExpiry: (await store.scanForSubject(SUBJECT)).length,
        };
      },
    );

    // 9. Expiry through remove-snapshots, and what happens to the objects.
    await step(
      "expire",
      "Q7",
      "remove-snapshots through the API, then object removal",
      async () => {
        const before = await allKeys(rawBlobs);
        const metaBefore = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        await store.expireSnapshots(new Date(Date.now() + 5_000).toISOString());
        const metaAfter = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        const after = await allKeys(rawBlobs);
        const hits = await store.scanForSubject(SUBJECT);
        const gone = before.filter((k) => !after.includes(k));
        return {
          status: hits.length === 0 ? "ok" : "differs",
          snapshotsBefore: (metaBefore.snapshots ?? []).length,
          snapshotsAfter: (metaAfter.snapshots ?? []).length,
          removeSnapshotsAccepted:
            (metaAfter.snapshots ?? []).length <
            (metaBefore.snapshots ?? []).length,
          objectsRemoved: gone.length,
          removedSuffixes: [
            ...new Set(gone.map((k) => k.slice(k.lastIndexOf(".")))),
          ].sort(),
          hitsAfterExpiry: hits.length,
          note: "the minimum age the catalog's own expiry accepts is an operator step (see the runbook)",
        };
      },
    );

    // 10. Commit rate, 409 and 429 behaviour, and a long snapshot list.
    await step(
      "commit-burst",
      "Q8",
      `${config.commits} sequential appends and a snapshots=all load`,
      async () => {
        const times = [];
        let failures = 0;
        const before = wire.length;
        for (let i = 0; i < config.commits; i++) {
          const started = Date.now();
          try {
            await store.append(
              batchOf(
                `probe-${config.runId}-b${i}`,
                probeEvents(config.runId, 2, 2000 + i * 2),
              ),
            );
          } catch (error) {
            failures++;
            if (failures === 1)
              report.firstBurstError = describeError(error, scrub);
          }
          times.push(Date.now() - started);
        }
        const commitCalls = wire
          .slice(before)
          .filter(
            (w) =>
              w.method === "POST" &&
              /\/tables\/[^/]+$/.test(w.path.split("?")[0]),
          );
        const loadStarted = Date.now();
        const loaded = await catalog.loadTable(namespace, table, {
          snapshots: "all",
        });
        const bytes = JSON.stringify(loaded.metadata).length;
        const throttled = wire
          .slice(before)
          .filter((w) => w.status === 429 || /42901/.test(w.body ?? ""));
        return {
          status: failures === 0 ? "ok" : "differs",
          appends: config.commits,
          failures,
          appendMsMedian: median(times),
          appendMsMax: Math.max(...times),
          commitStatuses: Object.fromEntries(
            [...new Set(commitCalls.map((c) => c.status))].map((s) => [
              s,
              commitCalls.filter((c) => c.status === s).length,
            ]),
          ),
          throttledResponses: throttled.length,
          snapshotsInMetadata: (loaded.metadata.snapshots ?? []).length,
          loadAllMs: Date.now() - loadStarted,
          metadataJsonBytes: bytes,
        };
      },
    );

    await step(
      "maintenance-state",
      "Q6/Q7",
      "the table as the catalog's maintenance will find it",
      async () => {
        const loaded = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        const keys = await allKeys(rawBlobs);
        return {
          snapshots: (loaded.snapshots ?? []).length,
          currentSnapshotId: String(loaded["current-snapshot-id"]),
          dataFiles: keys.filter((k) => k.endsWith(".parquet")).length,
          puffinFiles: keys.filter((k) => k.endsWith(".puffin")).length,
          note: `enable compaction and snapshot expiration on the table now (runbook), wait, then run: observe --run-id ${config.runId}`,
        };
      },
    );
  }

  // ------------------------------------------------------------- observe

  async function observePhase() {
    const table = state.tables[0] ?? "events";
    const store = new NativeArchiveStore({
      catalog,
      namespace,
      table,
      blobs,
      locations: s3LocationMapper({ bucket: config.bucket }),
      formatVersion: 3,
      orphanGraceMs: 1000,
    });
    if (config.appendMore > 0)
      await step(
        "append-more",
        "Q6",
        `${config.appendMore} more small appends, to give compaction something to merge`,
        async () => {
          for (let i = 0; i < config.appendMore; i++)
            await store.append(
              batchOf(
                `probe-${config.runId}-m${Date.now()}-${i}`,
                probeEvents(config.runId, 2, 5000 + i * 2),
              ),
            );
          return { appended: config.appendMore };
        },
      );
    await step(
      "observe",
      "Q6/Q7",
      "the table, the bucket against the ledger, and the native read",
      async () => {
        const loaded = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        const keys = await allKeys(rawBlobs);
        const known = new Set(state.keys);
        const missing = [...known].filter(
          (k) => !keys.includes(k) && !removedByUs.has(k),
        );
        const added = keys.filter((k) => !known.has(k));
        const operations = {};
        for (const s of loaded.snapshots ?? [])
          operations[s.summary?.operation ?? "?"] =
            (operations[s.summary?.operation ?? "?"] ?? 0) + 1;
        const page = await store.query({ projectId: PROJECT, limit: 1000 });
        const resurrected = page.items.filter(
          (e) =>
            e.user?.email === SUBJECT &&
            e.eventId.startsWith(`probe-${config.runId}-`) &&
            Number(e.eventId.split("-").at(-1)) < 1000,
        );
        return {
          status: resurrected.length === 0 ? "ok" : "differs",
          snapshots: (loaded.snapshots ?? []).length,
          snapshotOperations: operations,
          propertyKeys: namesOf(loaded.properties),
          compactedFiles: keys.filter((k) => k.includes("compacted-")),
          ledgerObjectsRemovedByTheCatalog: missing.length,
          removedSuffixes: [
            ...new Set(missing.map((k) => k.slice(k.lastIndexOf(".")))),
          ].sort(),
          objectsTheCatalogWrote: added.length,
          writtenSuffixes: [
            ...new Set(added.map((k) => k.slice(k.lastIndexOf(".")))),
          ].sort(),
          rowsReadBack: page.items.length,
          maskedRowsResurrected: resurrected.length,
          note: resurrected.length
            ? "masked rows came back: the catalog's compaction does not apply the deletion vectors"
            : "no masked row came back",
        };
      },
    );
  }

  // ------------------------------------------------------------- cleanup

  async function cleanupPhase() {
    // Only what the ledger names: the tables and namespace this run created, and its objects.
    for (const table of [...state.tables].reverse())
      await step(
        `drop-${table}`,
        "",
        `drop table ${table} (purge)`,
        async () => {
          const url = `${await tableUrl(catalog, config, state.namespace, table)}?purgeRequested=true`;
          const response = await rfetch(url, {
            method: "DELETE",
            headers: config.token
              ? { authorization: `Bearer ${config.token}` }
              : {},
          });
          return {
            status:
              response.status < 300 || response.status === 404
                ? "ok"
                : "differs",
            httpStatus: response.status,
          };
        },
      );
    let removed = 0;
    await step(
      "delete-ledger-objects",
      "",
      "delete the objects this run wrote, if they still exist",
      async () => {
        for (const key of state.keys)
          if (await rawBlobs.head(key)) {
            await rawBlobs.delete(key);
            removed++;
          }
        return { ledgerObjects: state.keys.length, deleted: removed };
      },
    );
    await step(
      "drop-namespace",
      "",
      `drop namespace ${state.namespace}`,
      async () => {
        const response = await rfetch(
          await tableUrl(catalog, config, state.namespace),
          {
            method: "DELETE",
            headers: config.token
              ? { authorization: `Bearer ${config.token}` }
              : {},
          },
        );
        return {
          status:
            response.status < 300 || response.status === 404 ? "ok" : "differs",
          httpStatus: response.status,
        };
      },
    );
    await step(
      "remaining",
      "",
      "what is left in the bucket (not deleted: not this run's)",
      async () => {
        const left = await allKeys(rawBlobs);
        return {
          objects: left.length,
          sample: left.slice(0, 10),
          note: "delete the bucket yourself once you have read the report",
        };
      },
    );
  }
}

/** The report as markdown, to paste into JOURNAL. */
export function renderMarkdown(report) {
  const rows = report.steps.map((s) => {
    const { id, question, title, status, ms, error, ...rest } = s;
    const detail = error ? JSON.stringify(error) : JSON.stringify(rest);
    return `| ${id} | ${question ?? ""} | ${status} | ${title} | ${detail.replaceAll("|", "\\|")} |`;
  });
  return [
    `R2 catalog probe ${report.plan.runId} (${report.plan.phase}, ${report.plan.target})`,
    "",
    "| step | question | status | what | details |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `summary: ${JSON.stringify(report.summary ?? {})}`,
  ].join("\n");
}
