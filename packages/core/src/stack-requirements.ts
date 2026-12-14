import type { FunctionRole, PortKind, RoutedTopic } from "./stack-model.js";

export const QUEUE_CAPABILITIES = {
  producer: "produce",
  consumer: "consume",
} as const;

export interface PortRequirement {
  kind: PortKind;
  role: FunctionRole;
  capability: string;
  purpose: string;
  /** The capability's narrower access must be enforced by the platform. */
  requireScoped?: boolean;
  feature?: RequirementFeature;
  milestone?: "M3" | "M4" | "M7";
  /**
   * KV rows only: the row belongs to the durable group (erasure suppression and drain markers,
   * the project id counter), which is served by the `durableKv` selection when the stack has one
   * and by `kv` otherwise. Absent means the volatile group (`kv`).
   */
  group?: "durable";
}
/**
 * Conditions a row can name. `erasure` is a stack with a `subjectIndex` section; `erasure-direct`
 * adds the direct record mode (the consumer deletes a suppressed delivery's committed event);
 * `erasure-cron` adds a function platform without an archive, where the `cron` role hosts the
 * erasure worker (with an archive it runs on the `archive` role); `retention-cron` is any function
 * platform without an archive, where the `cron` role runs the `retention` sweep (events and
 * statistics buckets) itself.
 *
 * The `cron-*` conditions read what the selected adapters declare, so a narrower grant exists only
 * where an adapter can express it and every other adapter keeps the wider rows (nothing is lost):
 * `cron-blob-purpose` / `cron-blob-shared` (the blob adapter declares a `cron` purpose for the
 * `bundle-cleanup` cursor, or the cursor lives in the primary purpose), `cron-store-scoped` /
 * `cron-store-generic` (the store declares a `bundle-cleanup` capability, or `bundle-cleanup` runs
 * on the generic `read`, `write` and `metadata-delete`), and, with a scoped store, `cron-read-scoped`
 * (the retention sweep, which needs the generic `read`) and `cron-write-scoped` (the erasure
 * worker, whose ledger, issue repair and subject-index metadata need the generic `write`).
 *
 * `project-delete-scoped` / `project-delete-generic` are the `project-delete` job's store rows on
 * the `cron` role of a function platform without an archive; the `-archive-` pair is the same job
 * on the `archive` role. A store that declares a `project-purge` capability (DynamoDB, Firestore)
 * gets the scoped row; any other keeps the generic rows (`read`, `write`, `delete` and
 * `metadata-delete`).
 */
export type RequirementFeature =
  | "archive"
  | "notifications"
  | "direct"
  | "grouped"
  | "rate-api"
  | "rate-consumer"
  | "rate-record"
  | "rate-project"
  | "store-admin"
  | "erasure"
  | "erasure-direct"
  | "erasure-cron"
  | "retention-cron"
  | "cron-blob-purpose"
  | "cron-blob-shared"
  | "archive-overflow-purpose"
  | "archive-overflow-shared"
  | "cron-store-scoped"
  | "cron-store-generic"
  | "cron-read-scoped"
  | "cron-write-scoped"
  | "project-delete-scoped"
  | "project-delete-generic"
  | "project-delete-archive-scoped"
  | "project-delete-archive-generic"
  | "project-delete-subject-cron"
  | "project-delete-subject-archive"
  | "alerts"
  | "alerts-direct"
  | "alerts-grouped"
  | "alerts-last-fired";
/**
 * The blob purpose of the erasure design: the Parquet subject index (`subject-index/`) and the
 * erasure ledger's file lists (`erasure/`). One purpose rather than two keeps the per-function
 * inline policy count down (the archive and cron roles hold every capability of it).
 */
export const SUBJECT_INDEX_PURPOSE = "subject-index";
/**
 * The blob purpose of the cron jobs' own state: the `bundle-cleanup` cursor (`cron/`). A blob
 * adapter that can scope a grant to a key prefix declares it, so the `cron` role writes nothing
 * else in the bucket; an adapter that cannot keeps the cursor in the primary purpose.
 */
export const CRON_BLOB_PURPOSE = "cron";
/**
 * The blob purpose of the archive worker's batch manifests (`archive-overflow/`). Same rule as
 * `cron`: a blob adapter that can scope a grant to a key prefix declares it, so only the roles that
 * handle manifests (the archive role, and the role hosting `project-delete`) hold a grant there and
 * no ingest or consumer role can write the prefix; an adapter that cannot keeps the manifests in
 * the primary purpose.
 */
export const ARCHIVE_OVERFLOW_PURPOSE = "archive-overflow";
/** The store capability that carries everything `bundle-cleanup` does (see `cron-store-scoped`). */
export const BUNDLE_CLEANUP_CAPABILITY = "bundle-cleanup";
/** The store capability that carries everything the `project-delete` job does (see `project-delete-scoped`). */
export const PROJECT_PURGE_CAPABILITY = "project-purge";
/** The roles that read the peppers and the suppression secret (the erasure worker's host included). */
export const SUBJECT_SECRET_ROLES = [
  "api",
  "consumer",
  "record",
  "archive",
] as const;
/**
 * M7a, alerts. The roles that learn a transition evaluate the project's rules in memory and take
 * KV markers (`alert:sent:*`, `alert:freq:*`), then publish on `notifications`: the direct
 * consumer (`alerts-direct`: it also has store read already) or the record handler
 * (`alerts-grouped`: the grouped consumer never learns `isNew`), and the API on a status change
 * to `resolved` (`alerts`; it already holds store read). The notifier loads the project, issue and event (store read) and the
 * channel secrets (derived from the `alerts` section, not a row). The markers are taken by the
 * producer, so the notifier holds no volatile KV. The one KV row it can hold is the DURABLE group's
 * `write`, for the last-fired time `alert:last:<ruleId>` it records after a 2xx delivery (the rules
 * API reads it back as `lastTriggered`, so the API holds the durable `read`); both rows exist
 * under `alerts-last-fired`, which `alerts.lastTriggered` decides when the durable KV is reachable
 * only from a VPC (see `alertLastFiredEnabled`). The notifier's body is `NotifierService` (M7b);
 * the platforms grant it (M7d).
 */
const ALERT_ROWS: readonly PortRequirement[] = [
  ...(["read", "write"] as const).flatMap((capability) => [
    {
      kind: "kv" as const,
      role: "consumer" as const,
      capability,
      purpose: "primary",
      feature: "alerts-direct" as const,
    },
    {
      kind: "kv" as const,
      role: "record" as const,
      capability,
      purpose: "primary",
      feature: "alerts-grouped" as const,
    },
    {
      kind: "kv" as const,
      role: "api" as const,
      capability,
      purpose: "primary",
      feature: "alerts" as const,
    },
  ]),
  // The notifier reads the project (rules), the issue and the event.
  {
    kind: "store",
    role: "notifier",
    capability: "read",
    purpose: "primary",
    feature: "alerts",
  },
  // The last-fired time of a rule (`alert:last:<ruleId>`): written by the notifier after a 2xx
  // delivery, read by the rules API. Durable group: the active store's KV unless `durableKv`.
  {
    kind: "kv",
    role: "notifier",
    capability: "write",
    purpose: "primary",
    feature: "alerts-last-fired",
    group: "durable",
  },
  {
    kind: "kv",
    role: "api",
    capability: "read",
    purpose: "primary",
    feature: "alerts-last-fired",
    group: "durable",
  },
];
/**
 * The issuer role's whole access (TI-c). It signs tokens and nothing else: no store, queue, blob or
 * KV row, so on every platform it holds the signer's grant or secret and no data-plane access at all.
 * The `signer` selection exists only on a stack that deploys the role.
 */
const ISSUER_ROWS: readonly PortRequirement[] = [
  { kind: "signer", role: "issuer", capability: "sign", purpose: "primary" },
];
/**
 * The `release` role's whole access (R2a). It serves the release surface only: store `read`
 * (the auth path and the release lookups), `write` (releases, deploys, chunk-upload and assemble
 * bookkeeping) and `metadata-delete` (bundle deletion), and the blob `read`, `write` and `delete`
 * of the bundle and manifest blobs. It holds no queue, KV or signer access.
 */
const RELEASE_ROWS: readonly PortRequirement[] = [
  { kind: "store", role: "release", capability: "read", purpose: "primary" },
  { kind: "store", role: "release", capability: "write", purpose: "primary" },
  {
    kind: "store",
    role: "release",
    capability: "metadata-delete",
    purpose: "primary",
  },
  { kind: "blob", role: "release", capability: "read", purpose: "primary" },
  { kind: "blob", role: "release", capability: "write", purpose: "primary" },
  { kind: "blob", role: "release", capability: "delete", purpose: "primary" },
];
/** M1 calls are unconditional; M4 rows model the archive and erasure design. */
export const PORT_REQUIREMENTS: readonly PortRequirement[] = [
  { kind: "store", role: "ingest", capability: "key-read", purpose: "primary" },
  { kind: "store", role: "api", capability: "read", purpose: "primary" },
  { kind: "store", role: "api", capability: "write", purpose: "primary" },
  {
    kind: "store",
    role: "api",
    capability: "metadata-delete",
    purpose: "primary",
  },
  // The API holds blob `read` only (below): bundle uploads on a function platform go to the `release`
  // role, which alone writes and deletes bundle blobs (owner decision 2026-12-09).
  {
    kind: "store",
    role: "consumer",
    capability: "read",
    purpose: "primary",
    feature: "direct",
  },
  {
    kind: "store",
    role: "consumer",
    capability: "write",
    purpose: "primary",
    feature: "direct",
  },
  {
    kind: "store",
    role: "record",
    capability: "read",
    purpose: "primary",
    feature: "grouped",
  },
  {
    kind: "store",
    role: "record",
    capability: "write",
    purpose: "primary",
    feature: "grouped",
  },
  {
    kind: "blob",
    role: "record",
    capability: "read",
    purpose: "primary",
    feature: "grouped",
  },
  {
    kind: "blob",
    role: "record",
    capability: "list",
    purpose: "primary",
    feature: "grouped",
  },
  { kind: "blob", role: "ingest", capability: "write", purpose: "primary" },
  { kind: "blob", role: "ingest", capability: "delete", purpose: "primary" },
  { kind: "blob", role: "api", capability: "read", purpose: "primary" },
  { kind: "blob", role: "consumer", capability: "read", purpose: "primary" },
  { kind: "blob", role: "consumer", capability: "write", purpose: "primary" },
  { kind: "blob", role: "consumer", capability: "delete", purpose: "primary" },
  // M3 deployed cron sweeps staged envelopes, including legacy keys that require reads.
  { kind: "blob", role: "cron", capability: "read", purpose: "primary" },
  { kind: "blob", role: "cron", capability: "list", purpose: "primary" },
  // M5b: the consumer resolves debug IDs to artifact bundles (`release-read`: DEBUG and BUNDLE
  // items only) and reads the bundle blobs it already may read. Direct mode already holds `read`.
  {
    kind: "store",
    role: "consumer",
    capability: "release-read",
    purpose: "primary",
    feature: "grouped",
  },
  // M5b: `bundle-cleanup` lists projects and pending bundles (read), moves the cleanup claim
  // (write), removes ownership markers and the bundle row (metadata-delete), and deletes the
  // bundle and manifest blobs (blob delete; they live under `artifacts/`, so the primary purpose).
  //
  // A store that declares a `bundle-cleanup` capability (DynamoDB: the project and pending-bundle
  // listing, and writes confined to `BUNDLE|*` and `DEBUG|*`) grants exactly that. The generic rows
  // then follow the other jobs only: the retention sweep needs `read` (project listing, the event
  // scan), and the erasure worker needs `write` (ledger transitions, issue repair, subject-index
  // metadata); neither needs `metadata-delete`. Any other store keeps the three generic rows.
  {
    kind: "store",
    role: "cron",
    capability: BUNDLE_CLEANUP_CAPABILITY,
    purpose: "primary",
    feature: "cron-store-scoped",
  },
  {
    kind: "store",
    role: "cron",
    capability: "read",
    purpose: "primary",
    feature: "cron-read-scoped",
  },
  {
    kind: "store",
    role: "cron",
    capability: "write",
    purpose: "primary",
    feature: "cron-write-scoped",
  },
  ...(["read", "write", "metadata-delete"] as const).map((capability) => ({
    kind: "store" as const,
    role: "cron" as const,
    capability,
    purpose: "primary",
    feature: "cron-store-generic" as const,
  })),
  { kind: "blob", role: "cron", capability: "delete", purpose: "primary" },
  // `project-delete` (the project purge) runs on the cron role without an archive and on the
  // archive role with one. Its blob (read, list, delete on the primary purpose) and, with a
  // subject index, durable KV rows are held already (`cron` above, `archive` below). The purge
  // always sweeps `erasure/`, so its host needs list and delete on the subject-index purpose even
  // when no subject index is currently configured. The store side is the `project-purge` capability where the
  // store declares one, else the generic rows. A store without a `project-purge` capability needs
  // `metadata-delete` for the key revoke and the tombstone, which the archive role lacks.
  ...(["cron", "archive"] as const).flatMap((role) =>
    (["list", "delete"] as const).map((capability) => ({
      kind: "blob" as const,
      role,
      capability,
      purpose: SUBJECT_INDEX_PURPOSE,
      feature: (role === "cron"
        ? "project-delete-subject-cron"
        : "project-delete-subject-archive") as RequirementFeature,
    })),
  ),
  {
    kind: "store",
    role: "cron",
    capability: PROJECT_PURGE_CAPABILITY,
    purpose: "primary",
    feature: "project-delete-scoped",
  },
  ...(["read", "write", "delete", "metadata-delete"] as const).map(
    (capability) => ({
      kind: "store" as const,
      role: "cron" as const,
      capability,
      purpose: "primary",
      feature: "project-delete-generic" as const,
    }),
  ),
  {
    kind: "store",
    role: "archive",
    capability: PROJECT_PURGE_CAPABILITY,
    purpose: "primary",
    feature: "project-delete-archive-scoped",
  },
  {
    kind: "store",
    role: "archive",
    capability: "metadata-delete",
    purpose: "primary",
    feature: "project-delete-archive-generic",
  },
  // `bundle-cleanup` persists its project cursor as one small blob (`cron/bundle-cleanup-cursor`:
  // read, write, and delete when a lap completes). Blob rather than KV: one policy per capability
  // instead of two, which keeps the per-topic cron role under the inline policy budget. With a
  // `cron` blob purpose the three capabilities are confined to `cron/` and the role has no blob
  // write on any other prefix; without one the cursor shares the primary purpose, whose `read`
  // and `delete` rows are above, and the role holds the primary `write` as before.
  ...(["read", "write", "delete"] as const).map((capability) => ({
    kind: "blob" as const,
    role: "cron" as const,
    capability,
    purpose: CRON_BLOB_PURPOSE,
    feature: "cron-blob-purpose" as const,
  })),
  {
    kind: "blob",
    role: "cron",
    capability: "write",
    purpose: "primary",
    feature: "cron-blob-shared",
  },
  { kind: "kv", role: "ingest", capability: "read", purpose: "primary" },
  { kind: "kv", role: "ingest", capability: "write", purpose: "primary" },
  {
    kind: "kv",
    role: "api",
    capability: "read",
    purpose: "primary",
    feature: "rate-api",
  },
  ...(["read", "write"] as const).flatMap((capability) =>
    (["consumer", "record"] as const).map((role) => ({
      kind: "kv" as const,
      role,
      capability,
      purpose: "primary",
      feature:
        role === "consumer"
          ? ("rate-consumer" as const)
          : ("rate-record" as const),
    })),
  ),
  // The grouped consumer resolves per-project issue limits; direct mode already has store read.
  {
    kind: "store",
    role: "consumer",
    capability: "project-read",
    purpose: "primary",
    feature: "rate-project",
  },
  // The optional bootstrap role migrates the store and creates the first organization, project,
  // key and token through ordinary repository calls, so it needs the store and KV read and write
  // access the API and ingest roles already use (project ID allocation is a KV counter).
  // The KV rows are durable: the project id counter (and the DSN vault of the Kubernetes and
  // Cloudflare bootstrap) must not reset.
  ...(["store", "kv"] as const).flatMap((kind) =>
    (["read", "write"] as const).map((capability) => ({
      kind,
      role: "bootstrap" as const,
      capability,
      purpose: "primary",
      ...(kind === "kv" ? { group: "durable" as const } : {}),
    })),
  ),
  // Database administration (creating the runtime database user) is delivered by a store's
  // `admin` capability, a secret binding only: no runtime role has this row.
  {
    kind: "store",
    role: "bootstrap",
    capability: "admin",
    purpose: "primary",
    feature: "store-admin",
  },
  // D6: the archive role (worker, housekeeping, later erasure) holds every archive grant; on a
  // function platform it is the only role that writes the archive. Where no `archive` role exists
  // (standalone, one process) the rows do not apply and no IAM is derived. The erasure rows
  // (suppression KV, the subject index and ledger blobs) follow the archive rows below.
  ...(["read", "write", "delete"] as const).map((capability) => ({
    kind: "store" as const,
    role: "archive" as const,
    capability,
    purpose: "primary",
    feature: "archive" as const,
    milestone: "M4" as const,
  })),
  // Overflow payloads live in the primary purpose and the `archive-overflow/` batch manifests in
  // the `archive-overflow` purpose where the blob adapter declares it; the staging purpose was
  // dropped (D5).
  // With an `archive-overflow` purpose the manifests (read, write, delete, list) are confined to it
  // and the primary rows are the payloads' and project deletion's: `read` (the payload to
  // archive), `delete` (the archived payload, the purge sweeps) and `list` (the purge sweeps); the
  // role writes nothing in the primary purpose. Without one, the primary purpose holds all four.
  ...(["read", "delete", "list"] as const).map((capability) => ({
    kind: "blob" as const,
    role: "archive" as const,
    capability,
    purpose: "primary",
    feature: "archive" as const,
    milestone: "M4" as const,
  })),
  {
    kind: "blob",
    role: "archive",
    capability: "write",
    purpose: "primary",
    feature: "archive-overflow-shared",
    milestone: "M4",
  },
  ...(["read", "write", "delete", "list"] as const).map((capability) => ({
    kind: "blob" as const,
    role: "archive" as const,
    capability,
    purpose: ARCHIVE_OVERFLOW_PURPOSE,
    feature: "archive-overflow-purpose" as const,
    milestone: "M4" as const,
  })),
  ...(["read", "write", "delete"] as const).map((capability) => ({
    kind: "archive" as const,
    role: "archive" as const,
    capability,
    purpose: "primary",
    feature: "archive" as const,
    milestone: "M4" as const,
  })),
  // Federated queries: the API reads the archive and never writes it.
  {
    kind: "archive",
    role: "api",
    capability: "read",
    purpose: "primary",
    feature: "archive",
    milestone: "M4",
  },
  // M4k3, end-user erasure. The suppression list (`erasure-suppress/`) and the drain markers
  // (`erasure-drain/`) live in KV: the API publishes and writes them, the consumers only read
  // them, and the worker's host also retracts and deletes them.
  {
    kind: "kv",
    role: "api",
    capability: "read",
    purpose: "primary",
    feature: "erasure",
    group: "durable",
  },
  {
    kind: "kv",
    role: "api",
    capability: "write",
    purpose: "primary",
    feature: "erasure",
    group: "durable",
  },
  ...(["consumer", "record"] as const).map((role) => ({
    kind: "kv" as const,
    role,
    capability: "read",
    purpose: "primary",
    feature: "erasure" as const,
    group: "durable" as const,
  })),
  // The consumer appends index entries (and writes the tombstones of a purged delivery); in the
  // direct mode it also deletes the committed event of a suppressed delivery, so it holds the
  // store delete the grouped consumer does not need.
  {
    kind: "blob",
    role: "consumer",
    capability: "write",
    purpose: SUBJECT_INDEX_PURPOSE,
    feature: "erasure",
  },
  {
    kind: "store",
    role: "consumer",
    capability: "delete",
    purpose: "primary",
    feature: "erasure-direct",
  },
  // The worker's host (the `archive` role; the `cron` role without an archive) runs the ledger,
  // the active purge, the index lookups, compaction and expiry, and the `erasure/` file lists.
  ...(["archive", "cron"] as const).flatMap((role) => {
    const feature = role === "archive" ? "erasure" : "erasure-cron";
    return [
      ...(["read", "write", "delete"] as const).map((capability) => ({
        kind: "kv" as const,
        role,
        capability,
        purpose: "primary",
        feature: feature as RequirementFeature,
        group: "durable" as const,
      })),
      ...(["read", "write", "delete", "list"] as const).map((capability) => ({
        kind: "blob" as const,
        role,
        capability,
        purpose: SUBJECT_INDEX_PURPOSE,
        feature: feature as RequirementFeature,
      })),
    ];
  }),
  // Without an archive the cron role deletes events itself: the `retention` sweep (expired events
  // and statistics buckets; its overflow-payload deletes ride on the blob `delete` row above) and,
  // with a subject index, the erasure worker's purge (it also rewrites issue pointers; it already
  // holds store read, write and metadata-delete). The archive role holds store delete as part of
  // its archive rows. `retention-cron` covers every stack `erasure-cron` does.
  {
    kind: "store",
    role: "cron",
    capability: "delete",
    purpose: "primary",
    feature: "retention-cron",
  },
  ...ALERT_ROWS,
  ...ISSUER_ROWS,
  ...RELEASE_ROWS,
];

/** Routing is core-owned; the adapter maps only topics to physical resources. */
export const TOPIC_ROUTES: Readonly<
  Record<
    RoutedTopic,
    {
      producers: readonly FunctionRole[];
      consumer: FunctionRole;
      milestone?: "M4" | "M7";
      feature?: "archive" | "notifications" | "direct" | "grouped";
      /**
       * Routing on a function platform (separate functions per role). The single-process
       * platform keeps `producers` and `consumer`, which it hosts in the one process.
       */
      deployed?: {
        producers: readonly FunctionRole[];
        consumer: FunctionRole;
      };
    }
  >
> = {
  record: { producers: ["consumer"], consumer: "record", feature: "grouped" },
  ingest: { producers: ["ingest", "cron"], consumer: "consumer" },
  "archive.project": {
    producers: ["cron", "consumer"],
    consumer: "consumer",
    milestone: "M4",
    feature: "archive",
    // D6: the planner (a cron job on the archive role) and the worker's own continuation
    // messages produce; the archive role consumes.
    deployed: { producers: ["archive"], consumer: "archive" },
  },
  // M7a: the roles that learn a transition produce (see `topicProducerApplies` for the record
  // mode filter); the dedicated, always-split `notifier` role consumes. The single-process
  // platform keeps `producers` and `consumer` and hosts the notifier in its one process.
  notifications: {
    producers: ["consumer", "record", "api"],
    consumer: "notifier",
    milestone: "M7",
    feature: "notifications",
  },
};
/** The producers and consumer of a topic for this stack's platform. */
export function topicRoute(
  topic: RoutedTopic,
  compute: "function" | "long-lived",
  /** Whether the archive role is a workload of its own: function platforms always, others on request. */
  dedicatedArchive: boolean = compute === "function",
): { producers: readonly FunctionRole[]; consumer: FunctionRole } {
  const route = TOPIC_ROUTES[topic];
  return dedicatedArchive && route.deployed ? route.deployed : route;
}
/** Whether the platform runs the `archive` role apart from the others (and so hosts the archive jobs there). */
export function dedicatesArchiveRole(manifest: {
  compute: "function" | "long-lived";
  dedicatedArchiveRole?: boolean;
}): boolean {
  return (
    manifest.compute === "function" || manifest.dedicatedArchiveRole === true
  );
}
