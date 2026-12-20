import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { IcebergRestCatalog } from "@moriyoshi/errtraq-archive-iceberg/catalog";
import {
  ensureArchiveTable,
  NativeArchiveStore,
  s3LocationMapper,
} from "@moriyoshi/errtraq-archive-iceberg/native";
import { parseFlags } from "../gcp-verify/lib.mjs";

export { parseFlags };

/**
 * The owner-run probe of M7g1 (`M7_PLAN.md` section 3.6): what the BigLake (Lakehouse for Apache
 * Iceberg) REST catalog really accepts from errtraq's native Iceberg engine, on a throwaway GCP
 * project. The owner runs it once, see `.agents-docs/LTM/M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md`. Agents
 * never run it against a real project: they test the guards, the location mapping and (against
 * the in-memory fake catalog) the step logic offline, through `--stand-in`.
 *
 * Safety model, in the order the code applies it:
 *   1. every refusal happens before any network call (`loadProbeConfig`): the opt-in environment
 *      variable `ERRTRAQ_GCP_ARCHIVE_PROBE=1`, `--project`, `--disposable`, a typed
 *      `--confirm <project>/<catalog>`, and catalog and bucket names that start with
 *      `errtraq-probe-`; a stand-in run refuses Google hosts and a real run refuses everything
 *      else, so neither can reach the other's target by a typo;
 *   2. the bucket must be empty when a run starts;
 *   3. everything the probe creates is a uniquely named namespace (`probe_<run id>`), its tables,
 *      and the objects it wrote; all are recorded in a ledger (the state file), and the probe
 *      deletes exactly those at the end of the run (or `cleanup` does, after a crash), never a
 *      listing and never anything the ledger does not name. The catalog and the bucket are made
 *      and deleted by hand (the runbook).
 */

export const OPT_IN_VARIABLE = "ERRTRAQ_GCP_ARCHIVE_PROBE";
export const DEFAULT_CATALOG_URI =
  "https://biglake.googleapis.com/iceberg/v1/restcatalog";
export const CLOUD_PLATFORM = "https://www.googleapis.com/auth/cloud-platform";
export const DEVSTORAGE_READ_WRITE =
  "https://www.googleapis.com/auth/devstorage.read_write";
export const PHASES = ["run", "cleanup"];

const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const PROBE_NAME = /^errtraq-probe-[a-z0-9][a-z0-9-]{0,40}$/;
const googleHost = (hostname) =>
  hostname === "googleapis.com" ||
  hostname.endsWith(".googleapis.com") ||
  hostname === "google.com" ||
  hostname.endsWith(".google.com");
const RUN_ID = /^[a-z0-9]{4,16}$/;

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

// ------------------------------------------------------------ gs:// locations

/**
 * A `LocationMapper` for `gs://<bucket>/<key>` locations, the form a BigLake catalog hands out
 * (a table location nests under the namespace path and ends in a random suffix the catalog
 * chose). It accepts any key under the bucket, because the catalog, not errtraq, chose it, and
 * rejects a location in another bucket, so a catalog that hands out a foreign location can never
 * make the writer put an object outside the probe bucket. The shipped `s3LocationMapper` rejects
 * every `gs://` location; M7g2 moves this (or an equivalent) into `archive-iceberg/native` if the
 * probe says to go native. Same `{ toKey, toLocation }` shape as `LocationMapper`.
 */
export function gsLocationMapper(options) {
  const { bucket } = options;
  return {
    toKey(location) {
      const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(location);
      if (!match) throw new Error(`Not a gs location: ${location}`);
      if (match[1] !== bucket)
        throw new Error(
          `Location ${location} is outside the warehouse bucket ${bucket}`,
        );
      return match[2];
    },
    toLocation: (key) => `gs://${bucket}/${key}`,
  };
}

/**
 * Question 2, offline half: what the location mapping does with `location`, a table location the
 * catalog chose (or a fixture). Pure; no network.
 */
export function describeLocation(location, bucket) {
  const out = {
    location,
    scheme: /^([a-z0-9+.-]+):\/\//.exec(location)?.[1] ?? null,
    bucket: /^[a-z0-9+.-]+:\/\/([^/]+)/.exec(location)?.[1] ?? null,
  };
  const key = (mapper) => {
    try {
      return { key: mapper.toKey(`${location.replace(/\/+$/, "")}/data/x`) };
    } catch (error) {
      return { rejected: String(error.message) };
    }
  };
  out.gsMapper = key(gsLocationMapper({ bucket }));
  out.s3MapperRejects = "rejected" in key(s3LocationMapper({ bucket }));
  if (out.gsMapper.key) {
    const mapper = gsLocationMapper({ bucket });
    out.roundTrips =
      mapper.toLocation(out.gsMapper.key) ===
      `${location.replace(/\/+$/, "")}/data/x`;
    // The segments the catalog added after the namespace path: informational (the suffix form).
    out.tableSegment = out.gsMapper.key.split("/").slice(-3, -2)[0] ?? null;
  }
  return out;
}

// ------------------------------------------------------------------- config

/**
 * The run configuration; throws `Refusing: ...` when anything is missing, malformed or ambiguous.
 * Nothing here touches the network or the filesystem.
 */
export function loadProbeConfig(flags, env = {}, phase = "run") {
  const refuse = (message) => {
    throw new Error(`Refusing: ${message}`);
  };
  if (!PHASES.includes(phase)) refuse(`unknown phase ${phase}`);
  if (env[OPT_IN_VARIABLE] !== "1")
    refuse(
      `set ${OPT_IN_VARIABLE}=1 in the environment to opt in (the probe spends real money on a real project)`,
    );
  if (flags.disposable !== true)
    refuse("pass --disposable to confirm the project is a throwaway");
  const project = flagValue(flags, "project");
  if (!project || !PROJECT.test(project))
    refuse("--project must be the id of the throwaway GCP project");
  const catalog = flagValue(flags, "catalog");
  if (!catalog || !PROBE_NAME.test(catalog))
    refuse("--catalog must be a BigLake catalog named errtraq-probe-<suffix>");
  const bucket = flagValue(flags, "bucket");
  if (!bucket || !PROBE_NAME.test(bucket))
    refuse("--bucket must be a throwaway bucket named errtraq-probe-<suffix>");
  if (flags.confirm !== `${project}/${catalog}`)
    refuse(`--confirm must be exactly ${project}/${catalog}`);
  const standIn = flags["stand-in"] === true;
  const catalogUri = flagValue(flags, "catalog-uri") ?? DEFAULT_CATALOG_URI;
  let catalogUrl;
  try {
    catalogUrl = new URL(catalogUri);
  } catch {
    refuse("--catalog-uri is not a URL");
  }
  const google = googleHost(catalogUrl.hostname);
  let storageEndpoint;
  if (standIn) {
    if (google) refuse("--stand-in must not point at a Google host");
    storageEndpoint = flagValue(flags, "storage-endpoint");
    if (!storageEndpoint) refuse("--stand-in needs --storage-endpoint");
    if (googleHost(new URL(storageEndpoint).hostname))
      refuse("--stand-in must not point at a Google host");
  } else {
    if (catalogUrl.protocol !== "https:" || !google)
      refuse(
        "--catalog-uri must be an https Google URL (use --stand-in for a local stack)",
      );
    if (flags["storage-endpoint"] !== undefined)
      refuse("--storage-endpoint exists for --stand-in only");
  }
  const auth = flagValue(flags, "auth") ?? "adc";
  if (!["adc", "metadata"].includes(auth))
    refuse("--auth must be adc (gcloud application-default) or metadata");
  const storage = flagValue(flags, "storage") ?? "adc";
  if (!["adc", "vended"].includes(storage))
    refuse("--storage must be adc or vended");
  const runId = flagValue(flags, "run-id") ?? randomBytes(3).toString("hex");
  if (!RUN_ID.test(runId))
    refuse("--run-id must be 4 to 16 lowercase letters or digits");
  if (phase !== "run" && !flagValue(flags, "run-id"))
    refuse(`--phase ${phase} needs the --run-id of the run it follows`);
  return {
    phase,
    project,
    catalog,
    bucket,
    standIn,
    catalogUri: catalogUrl.toString().replace(/\/+$/, ""),
    warehouse:
      flagValue(flags, "warehouse") ??
      `bl://projects/${project}/catalogs/${catalog}`,
    userProject: flagValue(flags, "user-project") ?? project,
    storageEndpoint,
    auth,
    storage,
    bigquery: flags.bigquery === true,
    keep: flags.keep === true,
    runId,
    namespace: `probe_${runId}`,
    commits: integer(flags, "commits", 6, 1, 100),
    events: integer(flags, "events", 6, 2, 50),
    stateDir: resolve(
      flagValue(flags, "state-dir") ??
        ".agents-workspace/tmp/gcp-archive-probe",
    ),
    dryRun: flags["dry-run"] === true,
  };
}

const STEP_PLAN = {
  run: [
    "preflight: the bucket is empty",
    "config: GET /v1/config (endpoints, uri, prefix, defaults) with the token and the user project (Q3)",
    "auth-scope: which OAuth scopes the token carries and whether a narrower scope is accepted (Q3)",
    "create-v3: create a v3 events table, v2 as the fallback probe (Q1)",
    "load: table location form, the gs:// location mapping, vended credentials offered (Q2, Q4)",
    "vended: read, write and list with the vended token, and a write outside the table prefix (Q4)",
    "append: native append, files written through blob-gcs, committed through the catalog (Q1)",
    "stale-requirement: assert-ref-snapshot-id and assert-table-uuid enforcement (Q1)",
    "deletion-vector: deleteWhere commits a Puffin deletion vector (Q1)",
    "hard-erase: rewrite the masked files, replace snapshot (Q1)",
    "bigquery: optional, a BigQuery query over the v3 table (Q5)",
    "expire: remove-snapshots through the API and object removal",
    "commit-burst: sequential appends, latency, 409 and 429 counts, metadata.json size against the 1 MB cap",
    "cleanup: drop the tables (purge), the namespace and the ledger's objects",
  ],
  cleanup: [
    "DROP the tables this run created (purge), drop the namespace",
    "delete the ledger's objects that still exist, and nothing else",
  ],
};

/** What a run would do, for `--dry-run` and the top of every report. No secret appears in it. */
export function describePlan(config) {
  return {
    phase: config.phase,
    runId: config.runId,
    target: config.standIn ? "stand-in (local stack)" : "real GCP project",
    project: config.project,
    catalog: config.catalog,
    bucket: config.bucket,
    catalogUri: config.catalogUri,
    warehouse: config.warehouse,
    userProject: config.userProject,
    auth: config.auth,
    storage: config.storage,
    namespace: config.namespace,
    commits: config.commits,
    events: config.events,
    bigquery: config.bigquery,
    keep: config.keep,
    steps: STEP_PLAN[config.phase],
  };
}

// ------------------------------------------------------------------ plumbing

/** A scrubber for secrets and any Google access token shape; `add` registers a token as found. */
export function createScrubber(secrets = []) {
  const values = new Set(
    secrets.filter((s) => typeof s === "string" && s.length >= 6),
  );
  const scrub = (text) => {
    let out = String(text);
    for (const value of values) out = out.split(value).join("***");
    return out.replace(/\bya29\.[A-Za-z0-9._-]+/g, "***");
  };
  scrub.add = (value) => {
    if (typeof value === "string" && value.length >= 6) values.add(value);
  };
  return scrub;
}

const run = (command, args) =>
  new Promise((done, fail) => {
    execFile(command, args, { timeout: 30_000 }, (error, stdout) =>
      error
        ? fail(new Error(`\`${command} ${args.join(" ")}\` failed`))
        : done(String(stdout)),
    );
  });

/**
 * The token source. `adc`: `gcloud auth application-default print-access-token` (whatever ADC the
 * owner set up: a user, an impersonated service account, or a key), cached 40 minutes.
 * `metadata`: the metadata server through `@moriyoshi/errtraq-gcp-auth`, which is what a Cloud
 * Run job or service gets, and which accepts a `scopes` argument. Tokens stay in memory.
 */
export function createTokenSource(config, deps = {}) {
  if (deps.tokens) return deps.tokens;
  if (config.auth === "metadata") {
    let source;
    return {
      kind: "metadata",
      async get(scopes) {
        if (!source) {
          const { MetadataTokenSource } = await import(
            "@moriyoshi/errtraq-gcp-auth"
          );
          source = new MetadataTokenSource({});
        }
        return source.getAccessToken(scopes);
      },
    };
  }
  let cached;
  return {
    kind: "adc",
    async get(scopes) {
      if (scopes?.length)
        throw new Error(
          "scope selection needs --auth metadata (gcloud application-default tokens carry the scopes ADC was created with)",
        );
      if (!cached || Date.now() - cached.at > 40 * 60_000) {
        const value = (
          await (deps.run ?? run)("gcloud", [
            "auth",
            "application-default",
            "print-access-token",
          ])
        ).trim();
        if (!value) throw new Error("gcloud printed no token");
        cached = { at: Date.now(), value };
      }
      return cached.value;
    },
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
        path: url.pathname,
        status: 0,
        ms: Date.now() - started,
        error: scrub(error instanceof Error ? error.message : String(error)),
      });
      throw error;
    }
    const entry = {
      method: init?.method ?? "GET",
      path: url.pathname,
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

/** Adds the bearer token and the billing project to every catalog request. */
function authorizedFetch(inner, tokens, config, scrub) {
  return async (input, init = {}) => {
    const token = await tokens.get();
    scrub.add(token);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("x-goog-user-project", config.userProject);
    return inner(input, { ...init, headers });
  };
}

/** A `BlobStore` that records every key it writes (the ledger) and every key it deletes itself. */
function ledgerBlobs(inner, keys, deleted) {
  const record = { put: keys, delete: deleted };
  return new Proxy(
    {},
    {
      get(_target, property) {
        const target = inner();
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
    },
  );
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
const suffixOf = (key) => key.slice(key.lastIndexOf("."));

async function tableUrl(catalog, config, namespace, table) {
  const properties = await catalog.properties();
  const base = (properties.uri ?? config.catalogUri).replace(/\/+$/, "");
  const prefix = await catalog.prefix();
  return `${base}/v1${prefix ? `/${prefix}` : ""}/namespaces/${encodeURIComponent(namespace)}${table ? `/tables/${encodeURIComponent(table)}` : ""}`;
}

async function gcsStore(config, tokenFor, fetchImpl) {
  const { GcsBlobStore } = await import("@moriyoshi/errtraq-blob-gcs/runtime");
  return new GcsBlobStore({
    bucket: config.bucket,
    ...(config.storageEndpoint ? { endpoint: config.storageEndpoint } : {}),
    tokens: {
      getAccessToken: () => tokenFor(),
      getIdToken: () => Promise.reject(new Error("unsupported")),
    },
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
  if (
    state.project !== config.project ||
    state.catalog !== config.catalog ||
    state.bucket !== config.bucket
  )
    throw new Error(
      "Refusing: the state file belongs to another project, catalog or bucket",
    );
  return state;
}

// -------------------------------------------------------------------- events

const SUBJECT = "probe-subject@example.org";
const OTHER = "probe-bystander@example.org";
const PROJECT_ID = "1";

function probeEvents(runId, count, offset = 0) {
  return Array.from({ length: count }, (_, i) => {
    const n = offset + i;
    const at = `2024-03-01T00:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
    return {
      projectId: PROJECT_ID,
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

/** The first token-looking value among the config maps a load response carries. */
export function findVendedToken(loaded) {
  const maps = [
    loaded.config,
    ...(Array.isArray(loaded["storage-credentials"])
      ? loaded["storage-credentials"].map((c) => c?.config)
      : []),
  ];
  for (const map of maps)
    for (const [key, value] of Object.entries(map ?? {}))
      if (/token/i.test(key) && !/expires|expiry/i.test(key) && value)
        return { key, value: String(value) };
  return undefined;
}

// ------------------------------------------------------------------- the run

/**
 * Run one phase. `deps` is for tests: `fetchImpl` stands in for the network (catalog, storage,
 * BigQuery), `tokens` for the token source, `blobs` for the bucket, `write` for the state files.
 * Returns the report; writes the state and report files unless `deps.write === false`.
 */
export async function runProbe(config, deps = {}) {
  const scrub = createScrubber([]);
  const report = {
    kind: "gcp-archive-probe",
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
  const baseFetch = deps.fetchImpl ?? ((i, n) => fetch(i, n));
  const tokens = createTokenSource(config, deps);
  const rfetch = recordingFetch(
    authorizedFetch(baseFetch, tokens, config, scrub),
    wire,
    scrub,
  );
  // Storage and BigQuery calls go through blob-gcs with its own token; record them too.
  const adcToken = async () => {
    const token = await tokens.get();
    scrub.add(token);
    return token;
  };
  const rawAdcBlobs =
    deps.blobs ??
    (await gcsStore(
      config,
      adcToken,
      deps.fetchImpl ? recordingFetch(baseFetch, wire, scrub) : undefined,
    ));
  let activeBlobs = rawAdcBlobs;
  const catalog = new IcebergRestCatalog({
    uri: config.catalogUri,
    warehouse: config.warehouse,
    auth: { type: "none" },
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
      project: config.project,
      catalog: config.catalog,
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
  const blobs = ledgerBlobs(() => activeBlobs, ledger, removedByUs);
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

  try {
    if (config.phase === "run") await runPhase();
    else await cleanupPhase();
  } finally {
    // A run always tidies up what it made, unless --keep (then `cleanup` does it later).
    if (
      config.phase === "run" &&
      !config.keep &&
      state.tables.length + ledger.size > 0
    )
      await cleanupPhase();
  }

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
    const existing = await rawAdcBlobs.list("", undefined, 1);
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

    // Q3: the endpoint, the token, the billing project.
    const cfg = await step("config", "Q3", "GET /v1/config", async () => {
      const value = await catalog.getConfig();
      const properties = await catalog.properties();
      return {
        catalogUri: config.catalogUri,
        warehouse: config.warehouse,
        tokenSource: tokens.kind ?? "injected",
        effectiveUri: properties.uri ?? null,
        prefix: (await catalog.prefix()) ?? null,
        defaultKeys: namesOf(value.defaults),
        overrideKeys: namesOf(value.overrides),
        endpoints: value.endpoints ?? null,
      };
    });
    if (!cfg) return;

    await step(
      "auth-scope",
      "Q3",
      "the token's scopes, and whether a narrower scope is accepted",
      async () => {
        const out = { tokenSource: tokens.kind ?? "injected" };
        const full = await tokens.get();
        scrub.add(full);
        if (!config.standIn) {
          // tokeninfo takes the token in a POST body, so it never lands in a URL or the wire log.
          const response = await baseFetch(
            "https://oauth2.googleapis.com/tokeninfo",
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ access_token: full }),
            },
          );
          if (response.ok) {
            const info = await response.json();
            out.scopes = String(info.scope ?? "")
              .split(" ")
              .filter(Boolean)
              .sort();
            out.expiresInSec = Number(info.expires_in) || null;
            out.isServiceAccount = String(info.email ?? "").endsWith(
              ".gserviceaccount.com",
            );
          } else out.tokeninfoStatus = response.status;
        }
        const probeScopes = async (name, scopes) => {
          try {
            const token = await tokens.get(scopes);
            scrub.add(token);
            const response = await baseFetch(
              `${config.catalogUri}/v1/config?warehouse=${encodeURIComponent(config.warehouse)}`,
              {
                headers: {
                  authorization: `Bearer ${token}`,
                  "x-goog-user-project": config.userProject,
                },
              },
            );
            out[name] = {
              status: response.status,
              body:
                response.status >= 400
                  ? scrub((await response.text()).slice(0, 300))
                  : undefined,
            };
          } catch (error) {
            out[name] = { unavailable: describeError(error, scrub).message };
          }
        };
        if (tokens.kind === "metadata" || deps.tokens) {
          await probeScopes("cloudPlatformScope", [CLOUD_PLATFORM]);
          await probeScopes("devstorageOnlyScope", [DEVSTORAGE_READ_WRITE]);
        } else
          out.note =
            "run with --auth metadata (a Cloud Run job) to try other scopes; gcloud ADC tokens carry the scopes ADC was created with";
        const accepted = out.cloudPlatformScope?.status === 200;
        return {
          ...out,
          status:
            tokens.kind === "metadata" || deps.tokens
              ? accepted
                ? "ok"
                : "differs"
              : "ok",
        };
      },
    );

    // Q1: v3 creation; the location is the catalog's choice.
    const table = "events";
    const created = await step(
      "create-v3",
      "Q1",
      "create a v3 table (catalog-chosen location)",
      async () => {
        const result = await ensureArchiveTable(catalog, namespace, {
          formatVersion: 3,
          table,
        });
        state.namespace = config.namespace;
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
        "Q1",
        "create a v2 table (what the fallback would be)",
        async () => {
          const v2 = "events_v2";
          const result = await ensureArchiveTable(catalog, namespace, {
            formatVersion: 2,
            table: v2,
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

    // Q2 and Q4: the location form, the mapping, vended credentials.
    let store;
    let vended;
    let tablePrefix;
    const locations = gsLocationMapper({ bucket: config.bucket });
    await step(
      "load",
      "Q2/Q4",
      "load the table: location form, gs:// mapping, vended credentials",
      async () => {
        const plain = await catalog.loadTable(namespace, table, {
          snapshots: "all",
        });
        const location = plain.metadata.location ?? "";
        const mapping = describeLocation(location, config.bucket);
        const detail = {
          ...mapping,
          configKeys: namesOf(plain.config),
        };
        let delegated;
        try {
          delegated = await catalog.loadTable(namespace, table, {
            accessDelegation: "vended-credentials",
            snapshots: "all",
          });
          const token = findVendedToken(delegated);
          vended = token ? { token, delegated } : undefined;
          detail.vended = {
            configKeys: namesOf(delegated.config),
            storageCredentials: Array.isArray(delegated["storage-credentials"])
              ? delegated["storage-credentials"].map((c) => ({
                  prefix: c?.prefix,
                  configKeys: namesOf(c?.config),
                }))
              : null,
            tokenKey: token?.key ?? null,
          };
        } catch (error) {
          detail.vended = { error: describeError(error, scrub) };
        }
        if (vended) scrub.add(vended.token.value);
        const usable = mapping.gsMapper.key !== undefined;
        if (usable) {
          tablePrefix = location
            .replace(/^gs:\/\/[^/]+\//, "")
            .replace(/\/+$/, "");
        }
        if (usable && config.storage === "vended" && vended) {
          activeBlobs = await gcsStore(
            config,
            async () => vended.token.value,
            deps.fetchImpl ? recordingFetch(baseFetch, wire, scrub) : undefined,
          );
        }
        if (usable && (config.storage === "adc" || vended)) {
          store = new NativeArchiveStore({
            catalog,
            namespace,
            table,
            blobs,
            locations,
            formatVersion: 3,
            orphanGraceMs: 1000,
          });
          return detail;
        }
        return {
          ...detail,
          status: "differs",
          note: usable
            ? "--storage vended needs a catalog in vended-credentials mode and a token in the load response; none was found"
            : "the table location is not gs://<this bucket>/...; a LocationMapper for this form must be written before the data steps can run",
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

    // Q4: vended credentials with blob-gcs, apart from the native engine.
    await step(
      "vended",
      "Q4",
      "blob-gcs with the vended token: inside the table prefix, and outside it",
      async () => {
        if (!vended || tablePrefix === undefined)
          return {
            status: "skipped",
            note: "the catalog offered no vended token (an end-user credential mode catalog, or the load response has no token key)",
          };
        const gcs = await gcsStore(
          config,
          async () => vended.token.value,
          deps.fetchImpl ? recordingFetch(baseFetch, wire, scrub) : undefined,
        );
        const attempt = async (fn) => {
          try {
            return { ok: true, value: await fn() };
          } catch (error) {
            return { ok: false, error: describeError(error, scrub) };
          }
        };
        const inside = `${tablePrefix}/data/vended-probe-${config.runId}.bin`;
        const outside = `errtraq-probe-outside/${config.runId}.bin`;
        const bytes = new TextEncoder().encode("vended probe");
        const result = {};
        result.putInside = await attempt(async () => {
          await gcs.put(inside, bytes, { size: bytes.byteLength });
          ledger.add(inside);
        });
        result.getInside = await attempt(async () => {
          const body = await gcs.get(inside);
          return body
            ? (await new Response(body).arrayBuffer()).byteLength
            : null;
        });
        result.headInside = await attempt(async () =>
          Boolean(await gcs.head(inside)),
        );
        result.listInside = await attempt(async () => {
          const page = await gcs.list(`${tablePrefix}/`, undefined, 10);
          return page.items.length;
        });
        result.putOutside = await attempt(async () => {
          await gcs.put(outside, bytes, { size: bytes.byteLength });
          ledger.add(outside);
        });
        result.deleteInside = await attempt(() => gcs.delete(inside));
        if (result.putOutside.ok)
          await attempt(() => rawAdcBlobs.delete(outside));
        const works =
          result.putInside.ok && result.getInside.ok && result.deleteInside.ok;
        return {
          status: works ? "ok" : "differs",
          tokenKey: vended.token.key,
          ...Object.fromEntries(
            Object.entries(result).map(([k, v]) => [k, v.ok ? "ok" : v.error]),
          ),
          scopedToTablePrefix: works && !result.putOutside.ok,
          note: works
            ? result.putOutside.ok
              ? "the vended token also wrote OUTSIDE the table prefix: it is bucket-wide, not downscoped"
              : "the vended token is limited to the table prefix"
            : "the vended token could not drive blob-gcs: record the errors",
        };
      },
    );

    if (!store) {
      for (const [id, q, t] of [
        ["append", "Q1", "native append"],
        ["stale-requirement", "Q1", "requirement enforcement"],
        ["deletion-vector", "Q1", "deletion vector"],
        ["hard-erase", "Q1", "hard erase"],
        ["bigquery", "Q5", "BigQuery read"],
        ["expire", "", "expiry"],
        ["commit-burst", "", "commit burst"],
      ])
        skip(id, q, t);
      return;
    }

    const events = probeEvents(config.runId, config.events);
    await step(
      "append",
      "Q1",
      "native append of blob-gcs-written files, read back",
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
        const page = await store.query({ projectId: PROJECT_ID, limit: 100 });
        const one = await store.getEvent(PROJECT_ID, events[0].eventId);
        const kept =
          snapshot?.summary?.["errtraq.batch-id"] === `probe-${config.runId}-1`;
        const objects = await allKeys(rawAdcBlobs);
        return {
          status:
            kept && page.items.length === events.length && one
              ? "ok"
              : "differs",
          snapshotId: String(result.snapshotId),
          rowCount: result.rowCount,
          customSummaryPreserved: kept,
          summaryKeys: namesOf(snapshot?.summary),
          rowsReadBack: page.items.length,
          currentSnapshotIsOurs:
            String(loaded["current-snapshot-id"]) === String(result.snapshotId),
          nextRowId: loaded["next-row-id"] ?? null,
          objectsInBucket: objects.length,
          objectSuffixes: [...new Set(objects.map(suffixOf))].sort(),
          objectsWrittenByCatalog: objects.filter((k) => !ledger.has(k)).length,
        };
      },
    );

    await step(
      "stale-requirement",
      "Q1",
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

    const subject = events
      .filter((e) => e.user.email === SUBJECT)
      .map((e) => e.eventId);
    let masked;
    await step(
      "deletion-vector",
      "Q1",
      "deleteWhere commits a Puffin deletion vector",
      async () => {
        masked = await store.deleteWhere({
          erasureId: `probe-${config.runId}-e1`,
          projectId: PROJECT_ID,
          selector: { kind: "eventIds", eventIds: subject },
          before: "2024-03-02T00:00:00.000Z",
        });
        const after = await store.query({ projectId: PROJECT_ID, limit: 100 });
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
          puffinInBucket: (await allKeys(rawAdcBlobs)).filter((k) =>
            k.endsWith(".puffin"),
          ).length,
          snapshotsNow: (loaded.snapshots ?? []).length,
        };
      },
    );

    await step(
      "hard-erase",
      "Q1",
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

    // Q5, optional: BigQuery over the v3 table, after the deletion vector and the rewrite.
    await step(
      "bigquery",
      "Q5",
      "BigQuery counts the rows of the v3 table (deletion vector applied?)",
      async () => {
        if (!config.bigquery)
          return { status: "skipped", note: "not requested (--bigquery)" };
        const expected = (
          await store.query({ projectId: PROJECT_ID, limit: 1000 })
        ).items.length;
        const sql = `SELECT COUNT(*) AS n FROM \`${config.project}.${config.catalog}.${config.namespace}.${table}\``;
        const token = await tokens.get();
        scrub.add(token);
        const response = await rfetchBigQuery(token, sql);
        const body = await response.json().catch(() => ({}));
        if (!response.ok)
          return {
            status: "differs",
            httpStatus: response.status,
            sql,
            error: scrub(JSON.stringify(body?.error ?? body)).slice(0, 600),
            note: "the table name form `project.catalog.namespace.table` is UNVERIFIED; try the console's `Query` button on the table and note its form",
          };
        const counted = Number(body?.rows?.[0]?.f?.[0]?.v);
        return {
          status: counted === expected ? "ok" : "differs",
          sql,
          bigqueryCount: counted,
          nativeReaderCount: expected,
          note:
            counted === expected
              ? "BigQuery reads the v3 table and agrees with the native reader (the deletion vector is applied)"
              : "BigQuery and the native reader disagree: record both counts",
        };
      },
    );

    await step(
      "expire",
      "",
      "remove-snapshots through the API, then object removal",
      async () => {
        const before = await allKeys(rawAdcBlobs);
        const metaBefore = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        await store.expireSnapshots(new Date(Date.now() + 5_000).toISOString());
        const metaAfter = (
          await catalog.loadTable(namespace, table, { snapshots: "all" })
        ).metadata;
        const after = await allKeys(rawAdcBlobs);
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
          removedSuffixes: [...new Set(gone.map(suffixOf))].sort(),
          hitsAfterExpiry: hits.length,
        };
      },
    );

    await step(
      "commit-burst",
      "",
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
            (w) => w.method === "POST" && /\/tables\/[^/]+$/.test(w.path),
          );
        const loadStarted = Date.now();
        const loaded = await catalog.loadTable(namespace, table, {
          snapshots: "all",
        });
        const bytes = JSON.stringify(loaded.metadata).length;
        const throttled = wire
          .slice(before)
          .filter(
            (w) => w.status === 429 || /RESOURCE_EXHAUSTED/.test(w.body ?? ""),
          );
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
          metadataJsonBytesApprox: bytes,
          note: "metadata.json is capped at 1 MB by the catalog (the page's limit); extrapolate bytes per snapshot",
        };
      },
    );
  }

  function rfetchBigQuery(token, sql) {
    return recordingFetch(
      baseFetch,
      wire,
      scrub,
    )(
      `${config.standIn ? config.storageEndpoint : "https://bigquery.googleapis.com"}/bigquery/v2/projects/${encodeURIComponent(config.project)}/queries`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: sql, useLegacySql: false }),
      },
    );
  }

  // ------------------------------------------------------------- cleanup

  async function cleanupPhase() {
    // Only what the ledger names: the tables and namespace this run created, and its objects.
    // Storage is always cleaned with the ADC identity, whichever the run wrote with.
    activeBlobs = rawAdcBlobs;
    for (const table of [...state.tables].reverse())
      await step(
        `drop-${table}`,
        "",
        `drop table ${table} (purge)`,
        async () => {
          const url = `${await tableUrl(catalog, config, state.namespace, table)}?purgeRequested=true`;
          const response = await rfetch(url, { method: "DELETE" });
          return {
            status:
              response.status < 300 || response.status === 404
                ? "ok"
                : "differs",
            httpStatus: response.status,
          };
        },
      );
    state.tables = [];
    let removed = 0;
    await step(
      "delete-ledger-objects",
      "",
      "delete the objects this run wrote, if they still exist",
      async () => {
        for (const key of state.keys)
          if (await rawAdcBlobs.head(key)) {
            await rawAdcBlobs.delete(key);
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
          { method: "DELETE" },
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
        const left = await allKeys(rawAdcBlobs);
        return {
          objects: left.length,
          sample: left.slice(0, 10),
          note: "delete the bucket and the catalog yourself once you have read the report (runbook, teardown)",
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
    `GCP archive probe ${report.plan.runId} (${report.plan.phase}, ${report.plan.target})`,
    "",
    "| step | question | status | what | details |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `summary: ${JSON.stringify(report.summary ?? {})}`,
  ].join("\n");
}
