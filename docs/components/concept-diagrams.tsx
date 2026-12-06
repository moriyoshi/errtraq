import { Diagram, type DiagramNode, type DiagramProps } from "./diagram";

/**
 * The diagrams of the Concepts pages, defined like the stack diagrams and rendered with
 * `<ConceptDiagram name="..." />`. The pages also reuse `model`, `config-flow`, `record-direct`
 * and `record-grouped` from stack-diagrams.tsx through `<StackDiagram />`.
 */

const n = (
  id: string,
  kind: DiagramNode["kind"],
  label: string,
  sub: string | undefined,
  col: number,
  row: number,
  extra: Partial<DiagramNode> = {},
): DiagramNode => ({ id, kind, label, sub, col, row, ...extra });

const layers: DiagramProps = {
  title: "Package layers and the allowed dependency direction",
  description:
    "Platforms compose adapters and the HTTP package. Adapters and the HTTP package depend on core. Core depends only on its own ports and Web-standard APIs. Adapters never import each other, and nothing imports a platform.",
  legend: { package: "workspace package" },
  note: "Platforms are aws-lambda, cloud-run, cloudflare, kubernetes and standalone. Arrows read as 'imports'. Core and http use only Web-standard APIs (fetch, WebCrypto, streams, URL): no node: imports and no cloud SDKs, so both bundle for Cloudflare Workers.",
  spec: {
    columns: [
      { title: "Platforms", width: 112 },
      { title: "Adapters, http", width: 128 },
      { title: "Core", width: 128 },
    ],
    gap: 40,
    nodes: [
      n("plat", "package", "platforms/*", "compose adapters", 0, 0, {
        rowSpan: 2,
      }),
      n("adapters", "package", "adapters/*", "per backing service", 1, 0),
      n("http", "package", "http", "Hono apps", 1, 1),
      n("core", "package", "core", "domain, ports", 2, 0, {
        rowSpan: 2,
      }),
    ],
    edges: [
      { from: "plat", to: "adapters" },
      { from: "plat", to: "http" },
      { from: "adapters", to: "core" },
      { from: "http", to: "core" },
    ],
  },
};

const ports: DiagramProps = {
  title: "Ports and the adapters that implement them",
  description:
    "Core owns each port. One adapter package per technology implements a port, and every adapter package exports the same three things: manifest, create(config, bindings) and infra.",
  legend: {
    package: "adapter package",
    service: "exported by every adapter",
  },
  note: "Every adapter package exports manifest, create(config, bindings) and infra. Examples only; see the adapters reference for the full list. The platform is chosen the same way but is not a port.",
  spec: {
    columns: [
      { title: "Ports (core)", width: 104 },
      { title: "Adapters", width: 168 },
      { title: "Each exports", width: 130 },
    ],
    gap: 44,
    nodes: [
      n("store", "port", "ActiveStore", undefined, 0, 0),
      n("queue", "port", "Queue", undefined, 0, 1),
      n("blob", "port", "BlobStore", undefined, 0, 2),
      n("kv", "port", "KV", undefined, 0, 3),
      n("archive", "port", "ArchiveStore", undefined, 0, 4),
      n("signer", "port", "Signer", undefined, 0, 5),
      n("astore", "package", "SQL, DynamoDB", "Firestore, D1", 1, 0),
      n("aqueue", "package", "SQS, Pub/Sub", "Cloudflare Queues, NATS", 1, 1),
      n("ablob", "package", "S3, GCS, R2", "filesystem", 1, 2),
      n("akv", "package", "DynamoDB, Redis", "Firestore, D1, NATS", 1, 3),
      n("aarch", "package", "Iceberg", "DuckDB or native engine", 1, 4),
      n("asigner", "package", "AWS KMS, Cloud KMS", "secret key", 1, 5),
      n(
        "triple",
        "service",
        "manifest\ncreate()\ninfra",
        "each adapter package",
        2,
        0,
        {
          rowSpan: 6,
        },
      ),
    ],
    edges: [
      { from: "astore", to: "store" },
      { from: "aqueue", to: "queue" },
      { from: "ablob", to: "blob" },
      { from: "akv", to: "kv" },
      { from: "aarch", to: "archive" },
      { from: "asigner", to: "signer" },
      { from: "astore", to: "triple" },
      { from: "aqueue", to: "triple" },
      { from: "ablob", to: "triple" },
      { from: "akv", to: "triple" },
      { from: "aarch", to: "triple" },
      { from: "asigner", to: "triple" },
    ],
  },
};

const pipeline: DiagramProps = {
  title: "How an event travels from an SDK to an issue",
  description:
    "The SDK posts an envelope to ingest. Ingest writes the raw envelope to the blob store and enqueues a small reference on the events queue. The consumer reads the reference, fetches the envelope from the blob store, normalizes and groups the event and records it in the active store. The API serves issues and events from the store; cron does housekeeping on it.",
  note: "Staging the payload in the blob store and enqueueing only a reference (a claim-check) keeps queue messages small. How the consumer records is set by the record mode.",
  spec: {
    columns: [
      { title: "Clients", width: 88 },
      { title: "HTTP roles", width: 88 },
      { title: "Staging", width: 100 },
      { title: "Worker", width: 100 },
      { title: "Store", width: 100 },
    ],
    gap: 46,
    nodes: [
      n("sdk", "actor", "Sentry SDK", undefined, 0, 0),
      n("ingest", "compute", "ingest", "auth, limits", 1, 0, { rowSpan: 2 }),
      n("blob", "store", "BlobStore", "raw envelope", 2, 0),
      n("queue", "queue", "events", "reference", 2, 1),
      n("consumer", "compute", "consumer", "normalize, group", 3, 0, {
        rowSpan: 2,
      }),
      n("store", "store", "ActiveStore", "issues, events", 4, 0, {
        rowSpan: 4,
      }),
      n("ui", "actor", "Browser, CLI", undefined, 0, 2),
      n("api", "compute", "api", "/api/0/", 1, 2),
      n("cron", "compute", "cron", "housekeeping", 1, 3),
    ],
    edges: [
      { from: "sdk", to: "ingest" },
      { from: "ingest", to: "blob", label: "store" },
      { from: "ingest", to: "queue", label: "enqueue" },
      { from: "blob", to: "consumer", label: "read" },
      { from: "queue", to: "consumer" },
      { from: "consumer", to: "store", label: "record" },
      { from: "ui", to: "api" },
      { from: "api", to: "store" },
      { from: "cron", to: "store" },
    ],
  },
};

const rateRejection: DiagramProps = {
  title: "What happens to an event when rate rejection is enabled",
  description:
    "The consumer counts the event against fixed-window counters in the KV. Within the limits the event is recorded. Over the per-issue limit or the new-issue cap it is acknowledged without being recorded. If the KV is unavailable, the event is admitted (allow, the default) or left on the queue to be retried (retry).",
  legend: { service: "outcome" },
  note: "Both limits are disabled by default. The dropped count is reported as approximateDropped on issue responses.",
  spec: {
    columns: [
      { title: "Queue", width: 100 },
      { title: "Check", width: 100 },
      { title: "KV", width: 112 },
      { title: "Outcome", width: 112 },
    ],
    gap: 44,
    nodes: [
      n("events", "queue", "events", undefined, 0, 0),
      n("consumer", "compute", "consumer", "rate checks", 1, 0, { rowSpan: 3 }),
      n("kv", "store", "KV", "window counters", 2, 0),
      n("ok", "store", "ActiveStore", "recorded", 3, 2),
      n("drop", "service", "Acknowledged", "not recorded", 3, 1),
      n("retry", "queue", "Stays queued", "onKvFailure: retry", 0, 2),
    ],
    edges: [
      { from: "events", to: "consumer" },
      { from: "consumer", to: "kv", label: "count", both: true },
      { from: "consumer", to: "drop", label: "over limit" },
      { from: "consumer", to: "ok", label: "within" },
      { from: "consumer", to: "retry", label: "KV down", optional: true },
    ],
  },
};

const alertsFlow: DiagramProps = {
  title: "How a fired alert rule reaches its channels",
  description:
    "A fired rule is one message on the notifications queue. The notifier sends it to every channel of the rule. If any channel needs a retry, the whole message goes back to the queue and is retried. After a channel accepts it, the notifier records the firing time in the KV under alert:last:<ruleId>.",
  legend: { service: "alert channel", entry: "trigger" },
  note: "After a channel accepts (2xx) the time is recorded in the KV. Delivery is at least once: a retry can repeat the message on channels that already accepted it. Generic webhooks can deduplicate on the X-Errtraq-Delivery header.",
  spec: {
    columns: [
      { title: "Fired", width: 92 },
      { title: "Queue", width: 112 },
      { title: "Role", width: 88 },
      { title: "Channels", width: 100 },
    ],
    gap: 44,
    nodes: [
      n("rule", "entry", "Rule fires", "consumer, api", 0, 0),
      n("q", "queue", "notifications", "one message per rule", 1, 0),
      n("notifier", "compute", "notifier", undefined, 2, 0, { rowSpan: 3 }),
      n("hook", "service", "webhook", undefined, 3, 0),
      n("chat", "service", "Slack, Discord,\nTeams", undefined, 3, 1),
      n("kv", "store", "KV", "alert:last:<ruleId>", 3, 2),
    ],
    edges: [
      { from: "rule", to: "q" },
      { from: "q", to: "notifier" },
      { from: "notifier", to: "hook", label: "send" },
      { from: "notifier", to: "chat" },
      { from: "notifier", to: "kv" },
    ],
  },
};

const issueLifecycle: DiagramProps = {
  title: "The lifecycle of an issue",
  description:
    "An event arrives and is given a grouping fingerprint. A fingerprint with no issue creates a new unresolved issue. A known fingerprint bumps the existing issue: its count and last seen time change. A user can mark an issue resolved or ignored and set it back to unresolved. A new event on a resolved issue reopens it as unresolved (a regression); an ignored issue stays ignored.",
  legend: { service: "what the consumer does", entry: "trigger" },
  note: "Statuses are changed by people (web UI, API). The only automatic change is the regression: a resolved issue goes back to unresolved when an event arrives that was received after it was resolved.",
  spec: {
    columns: [
      { title: "Arrives", width: 92 },
      { title: "Grouping", width: 92 },
      { title: "Recorded as", width: 104 },
      { title: "Open", width: 100 },
      { title: "Closed", width: 92 },
    ],
    gap: 64,
    nodes: [
      n("ev", "entry", "Event", "from the consumer", 0, 0, { rowSpan: 3 }),
      n("fp", "compute", "Fingerprint", "group key", 1, 0, { rowSpan: 3 }),
      n("new", "service", "New issue", "no match", 2, 0),
      n("bump", "service", "Bump issue", "match: count + 1", 2, 2),
      n("unres", "store", "unresolved", undefined, 3, 0, { rowSpan: 3 }),
      n("res", "store", "resolved", undefined, 4, 0),
      n("ign", "store", "ignored", undefined, 4, 2),
    ],
    edges: [
      { from: "ev", to: "fp" },
      { from: "fp", to: "new" },
      { from: "fp", to: "bump" },
      { from: "new", to: "unres" },
      { from: "bump", to: "unres", label: "regression" },
      { from: "unres", to: "res", label: "resolve", both: true },
      { from: "unres", to: "ign", label: "ignore", both: true },
    ],
  },
};

export const conceptDiagrams = {
  layers,
  ports,
  pipeline,
  "rate-rejection": rateRejection,
  "alerts-flow": alertsFlow,
  "issue-lifecycle": issueLifecycle,
} as const;

export type ConceptDiagramName = keyof typeof conceptDiagrams;

/** `<ConceptDiagram name="layers" />` in MDX: one of the diagrams above. */
export function ConceptDiagram({ name }: { name: ConceptDiagramName }) {
  const props = conceptDiagrams[name];
  if (!props) throw new Error(`unknown concept diagram ${name}`);
  return <Diagram {...props} />;
}
