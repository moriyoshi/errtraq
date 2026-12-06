import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { main, ok, parseFlags, sha256hex } from "./lib.mjs";

/**
 * The archive probes of the first real GCP archive run (`GCP_ARCHIVE_RUN_PLAN.md`, section 1).
 * One file, five subcommands: `archive.mjs <seed|state|read|catalog|files> [flags]`.
 *
 *   seed     events with backdated `receivedAt` written through the real Firestore store adapter
 *            (and the GCS blob adapter for the overflow payload) from the operator machine, by the
 *            same core path the consumer uses (`normalizeEvent`, an overflow put, `recordEvents`)
 *   state    each project's archive state and lease, the archive table's snapshots from the catalog
 *   read     the API with a minted JWT: issue list, an archived event, the overflow event, timings
 *   catalog  `GET /catalog/v1/config` with no token, the operator's own ID token, and ID tokens of
 *            service accounts (impersonation); status codes only
 *   files    every object under the table location decoded, looking for erased subjects' values
 *
 * Nothing prints a token, a secret, a DSN, a row value or an event payload: ids, counts, sizes,
 * hashes and status codes only. A check whose real-world behaviour the tool cannot establish is
 * reported SKIP with the reason, never PASS. The real adapters and the catalog client are loaded
 * only when a subcommand needs them (`ctx.deps.openStore`, `openCatalog` and `openWarehouseBlobs`
 * replace them in the offline tests); a run from a checkout needs `pnpm build` (the workspace
 * packages resolve to `dist` outside vitest).
 */

/** Default retention of a project (`retentionDays` of the bootstrap); seeding refuses younger rows. */
export const DEFAULT_RETENTION_DAYS = 30;
/** The consumer overflows payloads larger than this many bytes (`ConsumerService`, 200000). */
export const OVERFLOW_THRESHOLD_BYTES = 200_000;
export const DEFAULT_OVERFLOW_BYTES = 210_000;
const DAY_MS = 86_400_000;
/** Wall clock in milliseconds; `deps.now` replaces it in tests (the probe clock is a fake there). */
const nowMs = (ctx) => (ctx.deps.now ? ctx.deps.now() : Date.now());

function intFlag(flags, name, fallback, min, max) {
  const raw = flags[name] ?? fallback;
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  return value;
}
const stringFlag = (flags, name) =>
  typeof flags[name] === "string" && flags[name] ? flags[name] : undefined;

// ------------------------------------------------------------------- ids

/** A deterministic 32-hex event id: seeding the same run id twice writes the same events. */
export const seedEventId = (runId, label) =>
  createHash("sha256")
    .update(`ga-seed:${runId}:${label}`)
    .digest("hex")
    .slice(0, 32);

/** The ids a seed of `count` events (and `overflow`) writes, in order; the overflow event is first. */
export function seedPlan({ runId, count, overflow }) {
  const ids = [];
  for (let index = 0; index < count; index++)
    ids.push({
      index,
      overflow: overflow && index === 0,
      eventId:
        overflow && index === 0
          ? seedEventId(runId, "overflow")
          : seedEventId(runId, index),
    });
  return ids;
}

const ISSUE_LABELS = ["Alpha", "Beta"];

/** The payload of one seeded event (a Sentry-style error payload; the user is `ga-user-<k>`). */
export function seedPayload({
  runId,
  eventId,
  index,
  users,
  receivedAt,
  filler,
}) {
  const user = (index % users) + 1;
  const label = ISSUE_LABELS[index % ISSUE_LABELS.length];
  return {
    event_id: eventId,
    platform: "node",
    level: "error",
    timestamp: Date.parse(receivedAt) / 1000,
    exception: {
      values: [{ type: `GaSeed${label}Error`, value: `ga seed ${runId}` }],
    },
    user: { id: `ga-user-${user}`, email: `ga-user-${user}@example.invalid` },
    tags: { ga_seed: runId },
    ...(filler === undefined ? {} : { extra: { ga_filler: filler } }),
  };
}
export const fillerOf = (bytes) => "x".repeat(bytes);

// ----------------------------------------------------------- real adapters

/** The Firestore store and the GCS blob store of the stack, with the operator's access token. */
export async function openStore(ctx) {
  if (ctx.deps.openStore) return ctx.deps.openStore(ctx);
  const { create } = await import("@moriyoshi/errtraq-store-firestore");
  const { GcsBlobStore } = await import("@moriyoshi/errtraq-blob-gcs/runtime");
  const accessToken = () => ctx.auth.accessToken();
  const store = create({
    config: { projectId: ctx.config.project, location: ctx.config.region },
    bindings: {
      ERRTRAQ_STORE_DATABASE: ctx.names.databaseId("store"),
      accessToken,
    },
    dependencies: {},
    environment: {},
  });
  const blobs = new GcsBlobStore({
    bucket: ctx.names.bucket,
    // The adapter refuses every key outside its delivered purposes (an empty list allows
    // nothing); the seed and the gone-check touch overflow payloads only.
    allowedPrefixes: ["payloads/"],
    tokens: {
      getAccessToken: () => accessToken(),
      getIdToken: async () => {
        throw new Error("No ID token is needed for the blob store");
      },
    },
    ...(ctx.deps.fetch ? { fetch: ctx.deps.fetch } : {}),
  });
  return { store, blobs };
}

/** The service account whose identity reads the catalog and the warehouse (it holds both grants). */
// Not `ERRTRAQ_GCP_IMPERSONATE_SA`: that is the operator's own ID-token identity, which holds
// neither `run.invoker` on the catalog nor a role on the warehouse (the GA run read as the
// operator and got 403 until this changed).
export const readerOf = (ctx) =>
  stringFlag(ctx.flags, "as") ?? ctx.names.serviceAccount("api");

function tokenCache(fetchToken) {
  let cached;
  return async () => {
    if (!cached || cached.at < Date.now() - 30 * 60_000)
      cached = { at: Date.now(), value: await fetchToken() };
    return cached.value;
  };
}

/** The catalog client (an ID token of the reader service account) and the table's coordinates. */
async function openCatalog(ctx) {
  if (ctx.deps.openCatalog) return ctx.deps.openCatalog(ctx);
  const { IcebergRestCatalog } = await import(
    "@moriyoshi/errtraq-archive-iceberg/catalog"
  );
  const url = await ctx.url("catalog");
  const as = readerOf(ctx);
  const catalog = new IcebergRestCatalog({
    uri: `${url}/catalog`,
    warehouse: stringFlag(ctx.flags, "warehouse") ?? "errtraq",
    auth: {
      type: "id-token",
      audience: url,
      idToken: async (audience) => {
        const token = await ctx.auth.idToken(audience, { as });
        ctx.addSecret(token, "<id-token>");
        return token;
      },
    },
    ...(ctx.deps.fetch ? { fetch: ctx.deps.fetch } : {}),
  });
  return {
    catalog,
    namespace: [stringFlag(ctx.flags, "namespace") ?? "errtraq"],
    table: stringFlag(ctx.flags, "table") ?? "events",
  };
}

/** The warehouse bucket as the reader service account sees it, with the `gs://` location mapping. */
export async function openWarehouseBlobs(ctx) {
  if (ctx.deps.openWarehouseBlobs) return ctx.deps.openWarehouseBlobs(ctx);
  const { GcsBlobStore } = await import("@moriyoshi/errtraq-blob-gcs/runtime");
  const { gsLocationMapper } = await import(
    "@moriyoshi/errtraq-archive-iceberg/native"
  );
  const bucket = stringFlag(ctx.flags, "bucket") ?? ctx.names.archiveBucket;
  const as = readerOf(ctx);
  const token = tokenCache(async () => {
    const value = await ctx.auth.impersonatedAccessToken(as);
    ctx.addSecret(value, "<access-token>");
    return value;
  });
  return {
    blobs: new GcsBlobStore({
      bucket,
      // Every object of the warehouse is read and listed (`files` decodes the whole table).
      allowedPrefixes: [""],
      tokens: {
        getAccessToken: () => token(),
        getIdToken: async () => {
          throw new Error("No ID token is needed for the warehouse bucket");
        },
      },
      ...(ctx.deps.fetch ? { fetch: ctx.deps.fetch } : {}),
    }),
    locations: gsLocationMapper({ bucket }),
  };
}

// -------------------------------------------------------------------- seed

async function findProject(ctx, store) {
  const org = await store.projects.getOrgBySlug(ctx.config.org);
  const project =
    org &&
    (await store.projects.getProjectBySlug(org.id, ctx.config.projectSlug));
  if (!project)
    throw new Error(
      "The project does not exist in the store; run the remote bootstrap first (plan step 4)",
    );
  return project;
}

export async function seed(ctx) {
  const { report, flags } = ctx;
  const count = intFlag(flags, "count", undefined, 1, 100_000);
  const daysAgo = intFlag(flags, "days-ago", 32, 0, 3650);
  const users = intFlag(flags, "users", 2, 1, 10);
  const overflow = flags.overflow === true;
  const overflowBytes = intFlag(
    flags,
    "overflow-bytes",
    DEFAULT_OVERFLOW_BYTES,
    OVERFLOW_THRESHOLD_BYTES + 1,
    5_000_000,
  );
  const { store, blobs } = await openStore(ctx);
  const project = await findProject(ctx, store);
  const minimum = project.retentionDays + 1;
  if (daysAgo < minimum && flags["force-days"] !== true)
    throw new Error(
      `Refusing --days-ago ${daysAgo}: the project's retention is ${project.retentionDays} days, so rows younger than ${minimum} days are never archived (--force-days overrides)`,
    );
  const { normalizeEvent } = await import("@moriyoshi/errtraq-core");
  // Receipt times sit in one UTC day (one partition), spread by the second from its first hour.
  const anchor = new Date(nowMs(ctx) - daysAgo * DAY_MS);
  anchor.setUTCHours(1, 0, 0, 0);
  const receivedAt = (index) =>
    new Date(anchor.getTime() + (index % 80_000) * 1000).toISOString();
  const runId = ctx.config.runId;
  const plan = seedPlan({ runId, count, overflow });
  const filler = fillerOf(overflowBytes);
  report.info(
    "seed",
    `run id ${runId}, project ${project.id}, ${count} events${overflow ? " (the first is the overflow event)" : ""}, ${daysAgo} days ago, ${users} users, retention ${project.retentionDays} days`,
  );
  // Build every event the way the consumer does; the overflow payload goes to the blob store first.
  const byIssue = new Map();
  let overflowKey;
  for (const item of plan) {
    const received = receivedAt(item.index);
    const payload = seedPayload({
      runId,
      eventId: item.eventId,
      index: item.index,
      users,
      receivedAt: received,
      ...(item.overflow ? { filler } : {}),
    });
    const normalized = await normalizeEvent(
      project.id,
      item.eventId,
      received,
      payload,
    );
    if (item.overflow) {
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      overflowKey = `payloads/${project.id}/${item.eventId}`;
      await blobs.put(overflowKey, bytes, {
        size: bytes.length,
        contentType: "application/json",
      });
      normalized.event.payload = {};
      normalized.event.payloadBlobKey = overflowKey;
    }
    const group = byIssue.get(normalized.occurrence.issueId) ?? [];
    group.push({ occurrence: normalized.occurrence, event: normalized.event });
    byIssue.set(normalized.occurrence.issueId, group);
  }
  let inserted = 0;
  let present = 0;
  const writeIssue = async (inputs) => {
    for (let at = 0; at < inputs.length; at += 10) {
      const chunk = inputs.slice(at, at + 10);
      const results = store.capabilities.recordEvents
        ? await store.recordEvents(chunk)
        : await Promise.all(
            chunk.map((input) =>
              store.recordEvent(input.occurrence, input.event),
            ),
          );
      for (const result of results) result.inserted ? inserted++ : present++;
      if ((at / 10) % 100 === 99)
        report.info(
          "seed progress",
          `${at + chunk.length} of ${inputs.length} in one issue`,
        );
    }
  };
  await Promise.all([...byIssue.values()].map(writeIssue));
  report.check(
    "seed wrote the events",
    inserted + present === count,
    () =>
      `${inserted} new, ${present} already present (idempotent on event id), ${count} expected`,
  );
  report.info(
    "seed issues",
    `${byIssue.size} issues: ${[...byIssue.keys()].join(", ")}`,
  );
  if (overflow) {
    const head = await blobs.head(overflowKey);
    report.check(
      "seed overflow blob stored",
      !!head && head.size > OVERFLOW_THRESHOLD_BYTES,
      () =>
        `${head ? head.size : 0} bytes at ${overflowKey}; the event is ${plan[0].eventId}`,
    );
  }
  report.info(
    "seed receivedAt",
    `${receivedAt(0)} to ${receivedAt(count - 1)} (${daysAgo} days ago; past the ${project.retentionDays}-day retention: ${daysAgo >= minimum})`,
  );
}

// ------------------------------------------------------------------- state

const SUMMARY_KEYS = [
  "added-data-files",
  "deleted-data-files",
  "added-delete-files",
  "added-records",
  "deleted-records",
  "total-records",
];

/** One snapshot as a printable line: ids, operation, file and record counts. */
export function snapshotLine(snapshot) {
  const summary = snapshot.summary ?? {};
  const parts = SUMMARY_KEYS.filter((key) => summary[key] !== undefined).map(
    (key) => `${key.replaceAll("-", " ")} ${summary[key]}`,
  );
  return `${snapshot["snapshot-id"]} (seq ${snapshot["sequence-number"] ?? "?"}, ${summary.operation ?? "unknown operation"}): ${parts.join(", ") || "no summary"}`;
}

export async function state(ctx) {
  const { report, flags } = ctx;
  const { store, blobs } = await openStore(ctx);
  const now = nowMs(ctx);
  const projects = [];
  let cursor;
  do {
    const page = await store.projects.list(cursor, 100);
    projects.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  report.info("projects", `${projects.length}`);
  for (const project of projects) {
    const archive = await store.meta.getArchiveState(project.id);
    if (!archive) {
      report.info(
        `project ${project.id}`,
        "no archive state yet (the planner has not picked it up)",
      );
      continue;
    }
    const lease = archive.lease
      ? Date.parse(archive.lease.until) > now
        ? `live until ${archive.lease.until}`
        : `expired at ${archive.lease.until}`
      : "none";
    report.info(
      `project ${project.id}`,
      `archivedThrough ${archive.archivedThrough}, seq ${archive.seq}, version ${archive.version}, lease ${lease}, batch ${archive.batch ? `${archive.batch.state} (${archive.batch.rowCount} rows)` : "none"}, retention ${project.retentionDays} days`,
    );
  }
  // Seeded rows and blobs that the archive should have removed from the hot tier.
  if (flags["check-gone"] === true) {
    const runId = ctx.config.runId;
    const project = await findProject(ctx, store);
    const count = intFlag(flags, "count", 1, 1, 100_000);
    const overflow = flags.overflow === true;
    const plan = seedPlan({ runId, count, overflow });
    const sample = [...new Set([plan[0], plan.at(-1)])];
    for (const item of sample) {
      const hot = await store.events.get(project.id, item.eventId);
      report.check(
        `hot row of seeded event ${item.index} gone`,
        hot === null,
        () =>
          `${item.eventId} ${hot === null ? "is not" : "is still"} in the active store`,
      );
    }
    if (overflow) {
      const left = await blobs.list(
        `payloads/${project.id}/${plan[0].eventId}`,
        undefined,
        10,
      );
      report.check(
        "overflow blob gone from the blob bucket",
        left.items.length === 0,
        () => `${left.items.length} objects remain under the overflow key`,
      );
    }
  }
  const { catalog, namespace, table } = await openCatalog(ctx);
  let loaded;
  try {
    loaded = await catalog.loadTable(namespace, table, { snapshots: "all" });
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    if (name === "CatalogNotFoundError")
      return report.info(
        "archive table",
        "does not exist yet (nothing archived, or the warehouse is not created)",
      );
    // The operation, status and the server's error type and message (no token, no row value).
    const detail = [
      error?.operation,
      error?.status,
      error?.body?.type,
      String(error?.body?.message ?? "").slice(0, 160),
    ]
      .filter((part) => part !== undefined && part !== "")
      .join(" ");
    report.fail(
      "archive table readable",
      `${name} from the catalog: ${detail}`,
    );
    return;
  }
  const metadata = loaded.metadata;
  const snapshots = [...(metadata.snapshots ?? [])].sort(
    (a, b) => (a["sequence-number"] ?? 0) - (b["sequence-number"] ?? 0),
  );
  report.info(
    "archive table",
    `format v${metadata["format-version"]}, ${snapshots.length} snapshots, current ${metadata["current-snapshot-id"] ?? "none"}`,
  );
  for (const snapshot of snapshots)
    report.info("snapshot", snapshotLine(snapshot));
}

// -------------------------------------------------------------------- read

async function timed(ctx, fn) {
  const start = ctx.clock.now();
  const response = await fn();
  return { response, ms: ctx.clock.now() - start };
}

export async function read(ctx) {
  const { report, flags } = ctx;
  const api = await ctx.url("api");
  const token = await ctx.apiToken();
  const base = `${api}/api/0/projects/${ctx.config.org}/${ctx.config.projectSlug}`;
  const get = (path) => ctx.http("GET", `${base}${path}`, { token });
  const runId = stringFlag(flags, "run-id") ?? ctx.env.ERRTRAQ_GCP_RUN_ID;
  const overflowBytes = intFlag(
    flags,
    "overflow-bytes",
    DEFAULT_OVERFLOW_BYTES,
    OVERFLOW_THRESHOLD_BYTES + 1,
    5_000_000,
  );
  const overflowSeeded = flags.overflow === true;
  const eventId =
    stringFlag(flags, "event") ??
    (runId ? seedEventId(runId, overflowSeeded ? 1 : 0) : undefined);
  const overflowId =
    stringFlag(flags, "overflow-event") ??
    (runId && overflowSeeded ? seedEventId(runId, "overflow") : undefined);

  const issues = await timed(ctx, () => get("/issues/?limit=100"));
  report.check(
    "issue list answers",
    ok(issues.response) && Array.isArray(issues.response.json),
    () => `HTTP ${issues.response.status}`,
  );
  if (ok(issues.response))
    report.info(
      "issue list",
      `${issues.response.json.length} issues, ${issues.ms} ms`,
    );

  if (!eventId)
    report.skip(
      "archived event",
      "pass --event <id> or --run-id (and --overflow if the seed used it)",
    );
  else {
    const one = await timed(ctx, () => get(`/events/${eventId}`));
    const body = one.response.json;
    report.check(
      "archived event answers",
      ok(one.response) && body?.eventID === eventId,
      () => `HTTP ${one.response.status}`,
    );
    if (ok(one.response))
      report.info(
        "archived event",
        `${eventId}, received ${body.dateReceived}, ${one.ms} ms (the API does not say which tier served it; \`state --check-gone\` shows the hot row is gone)`,
      );
  }

  if (!overflowId)
    report.skip(
      "overflow event payload",
      "pass --overflow-event <id> or --run-id with --overflow",
    );
  else {
    const one = await timed(ctx, () => get(`/events/${overflowId}`));
    const filler = one.response.json?.extra?.ga_filler;
    report.check(
      "overflow event answers",
      ok(one.response),
      () => `HTTP ${one.response.status}`,
    );
    if (ok(one.response)) {
      const expected = fillerOf(overflowBytes);
      const whole =
        typeof filler === "string" &&
        filler.length === expected.length &&
        (await sha256hex(new TextEncoder().encode(filler))) ===
          (await sha256hex(new TextEncoder().encode(expected)));
      report.check(
        "overflow payload arrives whole",
        whole,
        () =>
          `payload filler ${typeof filler === "string" ? `${filler.length} characters` : "missing"}, expected ${expected.length} (size and SHA-256 compared, no value printed)`,
      );
      report.info("overflow event", `${overflowId}, ${one.ms} ms`);
    }
  }
  report.info(
    "reference timing",
    "the Cloudflare run measured 5 to 7 s per archived read",
  );
}

// ----------------------------------------------------------------- catalog

const DENIED = [401, 403];

export async function catalogAccess(ctx) {
  const { report, flags } = ctx;
  const url = await ctx.url("catalog");
  const target = `${url}/catalog/v1/config`;
  const status = async (token, query = "") =>
    (await ctx.http("GET", `${target}${query}`, { token })).status;

  const anonymous = await status("none");
  report.check(
    "catalog refuses a call with no identity",
    DENIED.includes(anonymous),
    () => `status ${anonymous}, expected 403`,
  );

  let own;
  try {
    own = await ctx.auth.idToken(url);
  } catch (error) {
    own = undefined;
    report.skip(
      "catalog refuses the operator's own ID token",
      error instanceof Error ? error.message : "no operator ID token source",
    );
  }
  if (own) {
    ctx.addSecret(own, "<id-token>");
    const code = await status(own);
    report.check(
      "catalog refuses the operator's own ID token",
      DENIED.includes(code),
      () => `status ${code}, expected 403 (the operator holds no run.invoker)`,
    );
  }

  const allowed = stringFlag(flags, "as")
    ? [stringFlag(flags, "as")]
    : [ctx.names.serviceAccount("archive"), ctx.names.serviceAccount("api")];
  const warehouse = stringFlag(flags, "warehouse") ?? "errtraq";
  for (const account of allowed) {
    let token;
    try {
      token = await ctx.auth.idToken(url, { as: account });
    } catch (error) {
      report.skip(
        `catalog answers the ${account.split("@")[0]} identity`,
        error instanceof Error ? error.message : "cannot mint an ID token",
      );
      continue;
    }
    ctx.addSecret(token, "<id-token>");
    let code = await status(token);
    let detail = `status ${code}`;
    // A reply other than 401 or 403 means the invoker gate let the call in; Lakekeeper may want the warehouse.
    if (code === 400 || code === 404) {
      const second = await status(token, `?warehouse=${warehouse}`);
      detail += `; with ?warehouse= ${second}`;
      code = second;
    }
    report.check(
      `catalog answers the ${account.split("@")[0]} identity`,
      code === 200,
      () => `${detail}, expected 200 with the config`,
    );
  }

  const denyAs =
    stringFlag(flags, "deny-as") ?? ctx.names.serviceAccount("consumer");
  let denied;
  try {
    denied = await ctx.auth.idToken(url, { as: denyAs });
  } catch (error) {
    report.skip(
      `catalog refuses the ${denyAs.split("@")[0]} identity`,
      error instanceof Error ? error.message : "cannot mint an ID token",
    );
    return;
  }
  ctx.addSecret(denied, "<id-token>");
  const code = await status(denied);
  report.check(
    `catalog refuses the ${denyAs.split("@")[0]} identity`,
    DENIED.includes(code),
    () =>
      `status ${code}, expected 403 (only archive and api hold run.invoker)`,
  );
}

// ------------------------------------------------------------------- files

const splitValues = (value) =>
  typeof value === "string" ? value.split(",").filter(Boolean) : [];

export async function files(ctx) {
  const { report, flags } = ctx;
  const erased = splitValues(flags.erased);
  const kept = splitValues(flags.kept);
  if (!erased.length && !kept.length) {
    report.skip(
      "warehouse files",
      "pass --erased <value,...> (values that must be gone) and --kept <value,...> (values that must still be found)",
    );
    return;
  }
  const { catalog, namespace, table } = await openCatalog(ctx);
  let loaded;
  try {
    loaded = await catalog.loadTable(namespace, table);
  } catch (error) {
    report.fail(
      "archive table readable",
      `${error instanceof Error ? error.name : "Error"} from the catalog`,
    );
    return;
  }
  const location = loaded.metadata.location;
  if (!location) {
    report.fail("archive table location", "the table metadata has none");
    return;
  }
  const { blobs, locations } = await openWarehouseBlobs(ctx);
  const { scanTableForSubject } = await import(
    "@moriyoshi/errtraq-archive-iceberg/native"
  );
  // The repository's own decoder: Parquet rows and statistics, Avro manifests, Puffin, JSON, raw bytes.
  const needles = [...erased, ...kept];
  const scan = await scanTableForSubject({
    blobs,
    locations,
    location,
    needles,
  });
  report.info(
    "warehouse objects",
    `${scan.scanned.length} decoded, ${scan.unscanned.length} not decodable`,
  );
  report.check(
    "every warehouse object could be decoded",
    scan.unscanned.length === 0,
    () => `${scan.unscanned.length} objects of a kind the scanner cannot read`,
  );
  const kinds = (needle) => {
    const hits = scan.hits.filter((hit) => hit.needle === needle);
    const by = new Map();
    for (const hit of hits) by.set(hit.where, (by.get(hit.where) ?? 0) + 1);
    return {
      objects: new Set(hits.map((hit) => hit.key)).size,
      by: [...by].map(([where, n]) => `${where} ${n}`).join(", "),
    };
  };
  erased.forEach((needle, index) => {
    const found = kinds(needle);
    report.check(
      `erased subject ${index + 1} absent from the warehouse`,
      found.objects === 0,
      () =>
        found.objects === 0
          ? "no object holds it"
          : `${found.objects} objects still hold it (${found.by})`,
    );
  });
  kept.forEach((needle, index) => {
    const found = kinds(needle);
    report.check(
      `kept subject ${index + 1} still found (the scan can see rows)`,
      found.objects > 0,
      () =>
        found.objects > 0
          ? `${found.objects} objects hold it`
          : "no object holds it; the scan proves nothing, or the rows are gone",
    );
    if (found.objects > 0)
      report.info(
        `kept subject ${index + 1}`,
        `${found.objects} objects hold it`,
      );
  });
}

// ------------------------------------------------------------------- probes

export const SUBCOMMANDS = {
  seed: [
    seed,
    "events with backdated receivedAt through the Firestore adapter",
  ],
  state: [state, "archive state, lease and catalog snapshots"],
  read: [read, "issue list, archived event and overflow event through the API"],
  catalog: [catalogAccess, "catalog config status per identity"],
  files: [files, "warehouse objects decoded, erased subjects absent"],
};

export const probeFor = (name) => {
  const entry = SUBCOMMANDS[name];
  if (!entry)
    throw new Error(
      `Unknown subcommand ${name ?? ""} (known: ${Object.keys(SUBCOMMANDS).join(", ")})`,
    );
  return { name: `archive ${name}`, description: entry[1], run: entry[0] };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional } = parseFlags(process.argv.slice(2));
  process.exit(await main([probeFor(positional[0])]));
}
