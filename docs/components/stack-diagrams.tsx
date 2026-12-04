import { Diagram, type DiagramNode, type DiagramProps } from "./diagram";

/**
 * The diagrams of the docs site. Each provider diagram matches one example stack of `stacks/`
 * (named under the diagram); dashed parts belong to a variant stack named in the note. Only the
 * main data flow is drawn: a role reads the stores it needs, and the one-time bootstrap role is
 * left out.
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

const aws: DiagramProps = {
  title: "Typical AWS stack",
  description:
    "Clients reach the ingest and API Lambda functions through function URLs. Ingest stores the envelope in S3 and enqueues a reference on SQS; the consumer function records events through a FIFO record queue and a record function into DynamoDB. EventBridge Scheduler triggers the cron function. Dashed parts are optional: a CloudFront web UI, the notifier with its queue, and the archive on S3 Tables.",
  stack: "stacks/aws-dynamodb.ts",
  note: "Dashed parts come from aws-dynamodb-ui.ts (CloudFront and S3 for the web UI), aws-dynamodb-alerts.ts (notifier and the notifications queue) and aws-dynamodb-archive.ts (archive function and S3 Tables). With the optional parts, the queue is per-topic.",
  spec: {
    columns: [
      { title: "Clients", width: 92 },
      { title: "Entry", width: 104 },
      { title: "Roles", width: 100 },
      { title: "Queue and data", width: 108 },
      { title: "Pipeline", width: 108 },
      { title: "Stores", width: 116 },
    ],
    nodes: [
      n("cf", "entry", "CloudFront", "web UI, /api/0/*", 1, 0, {
        optional: true,
      }),
      n("archive", "compute", "archive", "Lambda", 4, 0, { optional: true }),
      n("s3t", "store", "S3 Tables", "Iceberg archive", 5, 0, {
        optional: true,
      }),
      n("browser", "actor", "Browser, CLI", undefined, 0, 1),
      n("apiurl", "entry", "API URL", "function URL", 1, 1),
      n("api", "compute", "api", "Lambda", 2, 1),
      n("store", "store", "DynamoDB", "active store", 5, 1, { rowSpan: 6 }),
      n("sched", "entry", "Scheduler", "EventBridge", 0, 2),
      n("cron", "compute", "cron", "Lambda", 2, 2),
      n("sdk", "actor", "Sentry SDK", undefined, 0, 3),
      n("ingurl", "entry", "Ingest URL", "function URL", 1, 3),
      n("ingest", "compute", "ingest", "Lambda", 2, 3),
      n("events", "queue", "events", "SQS", 3, 3),
      n("consumer", "compute", "consumer", "Lambda", 4, 3),
      n("blob", "store", "Raw envelopes", "S3", 3, 4),
      n("recq", "queue", "record", "SQS FIFO", 4, 4),
      n("kv", "store", "KV", "DynamoDB", 3, 5),
      n("record", "compute", "record", "Lambda", 4, 5),
      n("notq", "queue", "notifications", "SQS", 4, 6, { optional: true }),
      n("notifier", "compute", "notifier", "Lambda", 4, 7, { optional: true }),
      n("hook", "actor", "Slack, webhook", undefined, 5, 7, { optional: true }),
    ],
    edges: [
      { from: "browser", to: "cf", optional: true },
      { from: "cf", to: "apiurl", label: "/api/0/*", optional: true },
      { from: "browser", to: "apiurl" },
      { from: "apiurl", to: "api" },
      { from: "api", to: "store" },
      { from: "sched", to: "cron" },
      { from: "cron", to: "store" },
      { from: "sdk", to: "ingurl" },
      { from: "ingurl", to: "ingest" },
      { from: "ingest", to: "events" },
      { from: "ingest", to: "blob" },
      { from: "ingest", to: "kv" },
      { from: "events", to: "consumer" },
      { from: "blob", to: "consumer", label: "read" },
      { from: "consumer", to: "recq" },
      { from: "recq", to: "record" },
      { from: "record", to: "store" },
      { from: "record", to: "notq", optional: true },
      { from: "notq", to: "notifier", optional: true },
      { from: "notifier", to: "hook", optional: true },
      { from: "archive", to: "s3t", label: "move", optional: true },
      { from: "archive", to: "store", optional: true },
    ],
  },
};

const gcp: DiagramProps = {
  title: "Typical Google Cloud stack",
  description:
    "Clients reach the ingest and API Cloud Run services through their public URLs. Ingest stores the envelope in Cloud Storage and publishes a reference on a Pub/Sub topic that pushes to the consumer service, which records events into Firestore. Cloud Scheduler triggers the cron service. Dashed parts are optional: Identity-Aware Proxy in front of the API for the web UI, the notifier with its topic, and the archive: a service that moves old events into Iceberg tables on a Cloud Storage warehouse through a private Lakekeeper catalog on Cloud Run.",
  stack: "stacks/gcp-firestore.ts",
  note: "Dashed parts come from gcp-firestore-ui.ts (Identity-Aware Proxy on the API service, which then serves the UI), gcp-firestore-alerts.ts (notifier and the notifications topic) and gcp-firestore-archive.ts (archive service, Lakekeeper catalog and warehouse bucket; the queue is per-topic there). gcp-cloudsql.ts swaps Firestore for an existing Cloud SQL instance. Recording is direct.",
  spec: {
    columns: [
      { title: "Clients", width: 92 },
      { title: "Entry", width: 104 },
      { title: "Cloud Run", width: 100 },
      { title: "Topic and data", width: 108 },
      { title: "Consumers", width: 108 },
      { title: "Stores", width: 116 },
    ],
    nodes: [
      n("iap", "entry", "IAP", "Identity-Aware", 1, 0, { optional: true }),
      n("archive", "compute", "archive", "Cloud Run service", 4, 0, {
        optional: true,
      }),
      n("catalog", "service", "Lakekeeper", "Cloud Run, Firestore", 3, 0, {
        optional: true,
      }),
      n("warehouse", "store", "Warehouse", "Cloud Storage, Iceberg", 5, 0, {
        optional: true,
      }),
      n("browser", "actor", "Browser, CLI", undefined, 0, 1),
      n("apiurl", "entry", "API URL", "run.app or domain", 1, 1),
      n("api", "compute", "api", "Cloud Run service", 2, 1),
      n("store", "store", "Firestore", "active store", 5, 1, { rowSpan: 5 }),
      n("sched", "entry", "Scheduler", "Cloud Scheduler", 0, 2),
      n("cron", "compute", "cron", "Cloud Run service", 2, 2),
      n("sdk", "actor", "Sentry SDK", undefined, 0, 3),
      n("ingurl", "entry", "Ingest URL", "run.app or domain", 1, 3),
      n("ingest", "compute", "ingest", "Cloud Run service", 2, 3),
      n("events", "queue", "events", "Pub/Sub push", 3, 3),
      n("consumer", "compute", "consumer", "Cloud Run service", 4, 3),
      n("blob", "store", "Raw envelopes", "Cloud Storage", 3, 4),
      n("kv", "store", "KV", "Firestore", 3, 5),
      n("notq", "queue", "notifications", "Pub/Sub push", 4, 5, {
        optional: true,
      }),
      n("notifier", "compute", "notifier", "Cloud Run service", 4, 6, {
        optional: true,
      }),
      n("hook", "actor", "Slack, webhook", undefined, 5, 6, { optional: true }),
    ],
    edges: [
      { from: "browser", to: "iap", optional: true },
      { from: "iap", to: "apiurl", optional: true },
      { from: "browser", to: "apiurl" },
      { from: "apiurl", to: "api" },
      { from: "api", to: "store" },
      { from: "sched", to: "cron" },
      { from: "cron", to: "store" },
      { from: "sdk", to: "ingurl" },
      { from: "ingurl", to: "ingest" },
      { from: "ingest", to: "events" },
      { from: "ingest", to: "blob" },
      { from: "ingest", to: "kv" },
      { from: "events", to: "consumer" },
      { from: "blob", to: "consumer", label: "read" },
      { from: "consumer", to: "store" },
      { from: "consumer", to: "notq", optional: true },
      { from: "notq", to: "notifier", optional: true },
      { from: "notifier", to: "hook", optional: true },
      { from: "archive", to: "catalog", label: "metadata", optional: true },
      { from: "archive", to: "warehouse", label: "move", optional: true },
      { from: "archive", to: "store", optional: true },
    ],
  },
};

const cloudflare: DiagramProps = {
  title: "Typical Cloudflare stack",
  description:
    "Clients reach the ingest and API Workers through custom domains. Ingest stores the envelope in R2 and sends a reference to a Cloudflare Queue that delivers to the consumer Worker, which records events into D1. Cron Triggers run the cron Worker. The KV is a second D1 database. Dashed parts are optional: Cloudflare Access in front of the web UI, the notifier with its queue, and the R2 Data Catalog archive.",
  stack: "stacks/cloudflare.ts",
  note: "Dashed parts come from cloudflare-ui.ts (the UI as static assets of the API Worker, behind Cloudflare Access), cloudflare-alerts.ts (notifier and the notifications queue) and cloudflare-archive.ts (archive Worker and R2 Data Catalog). Recording is direct: Cloudflare Queues give no ordering, so there is no record role.",
  spec: {
    columns: [
      { title: "Clients", width: 92 },
      { title: "Entry", width: 104 },
      { title: "Workers", width: 100 },
      { title: "Queue and data", width: 108 },
      { title: "Consumers", width: 108 },
      { title: "Stores", width: 116 },
    ],
    nodes: [
      n("access", "entry", "Access", "sign-in for the UI", 1, 0, {
        optional: true,
      }),
      n("archive", "compute", "archive", "Worker", 4, 0, { optional: true }),
      n("catalog", "store", "R2 Data Catalog", "Iceberg archive", 5, 0, {
        optional: true,
      }),
      n("browser", "actor", "Browser, CLI", undefined, 0, 1),
      n("apiurl", "entry", "API domain", "custom domain", 1, 1),
      n("api", "compute", "api", "Worker", 2, 1),
      n("store", "store", "D1", "active store", 5, 1, { rowSpan: 5 }),
      n("sched", "entry", "Cron Triggers", undefined, 0, 2),
      n("cron", "compute", "cron", "Worker", 2, 2),
      n("sdk", "actor", "Sentry SDK", undefined, 0, 3),
      n("ingurl", "entry", "Ingest domain", "custom domain", 1, 3),
      n("ingest", "compute", "ingest", "Worker", 2, 3),
      n("events", "queue", "events", "Queues", 3, 3),
      n("consumer", "compute", "consumer", "Worker", 4, 3),
      n("blob", "store", "Raw envelopes", "R2", 3, 4),
      n("kv", "store", "KV", "D1", 3, 5),
      n("notq", "queue", "notifications", "Queues", 4, 5, { optional: true }),
      n("notifier", "compute", "notifier", "Worker", 4, 6, { optional: true }),
      n("hook", "actor", "Slack, webhook", undefined, 5, 6, { optional: true }),
    ],
    edges: [
      { from: "browser", to: "access", optional: true },
      { from: "access", to: "apiurl", optional: true },
      { from: "browser", to: "apiurl" },
      { from: "apiurl", to: "api" },
      { from: "api", to: "store" },
      { from: "sched", to: "cron" },
      { from: "cron", to: "store" },
      { from: "sdk", to: "ingurl" },
      { from: "ingurl", to: "ingest" },
      { from: "ingest", to: "events" },
      { from: "ingest", to: "blob" },
      { from: "ingest", to: "kv" },
      { from: "events", to: "consumer" },
      { from: "blob", to: "consumer", label: "read" },
      { from: "consumer", to: "store" },
      { from: "consumer", to: "notq", optional: true },
      { from: "notq", to: "notifier", optional: true },
      { from: "notifier", to: "hook", optional: true },
      { from: "archive", to: "catalog", label: "move", optional: true },
      { from: "archive", to: "store", optional: true },
    ],
  },
};

const kubernetes: DiagramProps = {
  title: "Typical Kubernetes stack",
  description:
    "An Ingress routes the ingest and API hosts to their Deployments. Ingest stores the envelope in an S3-compatible bucket and publishes a reference on a NATS JetStream stream that the consumer Deployment reads; the consumer records into PostgreSQL and publishes alert notifications for the notifier Deployment. CronJobs run the scheduled jobs. Redis or Valkey is the KV. The dashed archive Deployment is optional.",
  stack: "stacks/kubernetes.ts",
  note: "The backing services are yours; the chart creates none of them. The dashed archive comes from kubernetes-archive.ts. With a record role (recordMode grouped) a record stream and a record Deployment sit between the consumer and PostgreSQL. kubernetes-shared.ts runs the same roles in one shared Deployment behind a Gateway API route.",
  spec: {
    columns: [
      { title: "Clients", width: 92 },
      { title: "Ingress", width: 104 },
      { title: "Workloads", width: 100 },
      { title: "NATS and data", width: 108 },
      { title: "Consumers", width: 108 },
      { title: "Stores", width: 116 },
    ],
    nodes: [
      n("archive", "compute", "archive", "Deployment", 4, 0, {
        optional: true,
      }),
      n("iceberg", "store", "Iceberg tables", "catalog and bucket", 5, 0, {
        optional: true,
      }),
      n("browser", "actor", "Browser, CLI", undefined, 0, 1),
      n("apiurl", "entry", "API host", "Ingress", 1, 1),
      n("api", "compute", "api", "Deployment", 2, 1),
      n("store", "store", "PostgreSQL", "active store", 5, 1, { rowSpan: 4 }),
      n("cron", "compute", "cron", "CronJobs", 2, 2),
      n("sdk", "actor", "Sentry SDK", undefined, 0, 3),
      n("ingurl", "entry", "Ingest host", "Ingress", 1, 3),
      n("ingest", "compute", "ingest", "Deployment", 2, 3),
      n("events", "queue", "events", "NATS JetStream", 3, 3),
      n("consumer", "compute", "consumer", "Deployment", 4, 3),
      n("blob", "store", "Raw envelopes", "S3-compatible", 3, 4),
      n("kv", "store", "KV", "Redis or Valkey", 3, 5),
      n("notq", "queue", "notifications", "NATS JetStream", 4, 4),
      n("notifier", "compute", "notifier", "Deployment", 4, 5),
      n("hook", "actor", "Slack", undefined, 5, 5),
    ],
    edges: [
      { from: "browser", to: "apiurl" },
      { from: "apiurl", to: "api" },
      { from: "api", to: "store" },
      { from: "cron", to: "store" },
      { from: "sdk", to: "ingurl" },
      { from: "ingurl", to: "ingest" },
      { from: "ingest", to: "events" },
      { from: "ingest", to: "blob" },
      { from: "ingest", to: "kv" },
      { from: "events", to: "consumer" },
      { from: "blob", to: "consumer", label: "read" },
      { from: "consumer", to: "store" },
      { from: "consumer", to: "notq" },
      { from: "notq", to: "notifier" },
      { from: "notifier", to: "hook" },
      { from: "archive", to: "iceberg", label: "move", optional: true },
      { from: "archive", to: "store", optional: true },
    ],
  },
};

const supabase: DiagramProps = {
  title: "Errtraq on Supabase",
  description:
    "The Sentry SDK and browsers talk to one long-lived Errtraq process that runs the ingest, API, consumer and cron roles with an in-memory queue and KV. The process stores events in Supabase Postgres through the session pooler, raw envelopes in Supabase Storage through its S3 endpoint, and verifies sign-in tokens against Supabase Auth.",
  stack: "stacks/supabase.ts",
  note: "Supabase is not a compute target: Errtraq runs as a process on a VM, Fly.io or an always-on Cloud Run instance. The in-memory queue and KV cannot be shared by replicas, so run one instance.",
  spec: {
    gap: 96,
    columns: [
      { title: "Clients", width: 100 },
      { title: "Errtraq process", width: 170 },
      { title: "Supabase project", width: 130 },
    ],
    nodes: [
      n("sdk", "actor", "Sentry SDK", undefined, 0, 0),
      n("browser", "actor", "Browser, CLI", undefined, 0, 1),
      n(
        "proc",
        "compute",
        "ingest, api,\nconsumer, cron",
        "in-memory queue and KV",
        1,
        0,
        { rowSpan: 3 },
      ),
      n("pg", "store", "Postgres", "session pooler", 2, 0),
      n("storage", "store", "Storage", "S3 endpoint", 2, 1),
      n("auth", "service", "Auth", "JWT sign-in", 2, 2),
    ],
    edges: [
      { from: "sdk", to: "proc", label: "DSN" },
      { from: "browser", to: "proc", label: "API, UI" },
      { from: "proc", to: "pg", label: "active store" },
      { from: "proc", to: "storage", label: "envelopes" },
      { from: "proc", to: "auth", label: "verify JWT" },
    ],
  },
};

const model: DiagramProps = {
  title: "The role and port model",
  description:
    "Roles are the compute units: ingest, api, consumer, record, cron, notifier and archive. Ingest also writes envelopes to the blob store and counts in the KV, which the diagram does not draw. Roles talk to each other only through queue topics (events, record, notifications, archive.project) and reach storage only through ports: the active store, the queue, the blob store, the KV and the archive store. Each port is implemented by one adapter chosen in the stack.",
  note: "Dashed parts exist only when the stack asks for them: record with the grouped record mode, notifier with alerts, archive with an archive. Cron is a scheduled trigger, not a port.",
  spec: {
    columns: [
      { title: "Clients", width: 92 },
      { title: "Roles", width: 104 },
      { title: "Queue topics", width: 108 },
      { title: "Roles", width: 104 },
      { title: "Ports", width: 116 },
      { title: "Adapters", width: 130 },
    ],
    nodes: [
      n("browser", "actor", "Browser, CLI", undefined, 0, 0),
      n("api", "compute", "api", "HTTP", 1, 0),
      n("sched", "entry", "Schedule", "cron ticks", 0, 1),
      n("cron", "compute", "cron", "scheduled", 1, 1),
      n("sdk", "actor", "Sentry SDK", undefined, 0, 2),
      n("ingest", "compute", "ingest", "HTTP", 1, 2),
      n("events", "queue", "events", undefined, 2, 2),
      n("consumer", "compute", "consumer", undefined, 3, 2),
      n("recq", "queue", "record", "from consumer", 2, 3, { optional: true }),
      n("record", "compute", "record", undefined, 3, 3, { optional: true }),
      n("notq", "queue", "notifications", "from consumer, api", 2, 4, {
        optional: true,
      }),
      n("notifier", "compute", "notifier", undefined, 3, 4, { optional: true }),
      n("archq", "queue", "archive.project", "from planner", 2, 5, {
        optional: true,
      }),
      n("archive", "compute", "archive", undefined, 3, 5, { optional: true }),
      n("pstore", "store", "ActiveStore", "port", 4, 0, { rowSpan: 2 }),
      n("pblob", "store", "BlobStore", "port", 4, 2),
      n("pkv", "store", "KV", "port, rate counters", 4, 3),
      n("parch", "store", "ArchiveStore", "port", 4, 5, { optional: true }),
      n("astore", "service", "store adapter", "DynamoDB, SQL, D1", 5, 0, {
        rowSpan: 2,
      }),
      n("ablob", "service", "blob adapter", "S3, GCS, R2", 5, 2),
      n("akv", "service", "kv adapter", "DynamoDB, Redis, D1", 5, 3),
      n("aarch", "service", "archive adapter", "Iceberg", 5, 5, {
        optional: true,
      }),
    ],
    edges: [
      { from: "browser", to: "api" },
      { from: "api", to: "pstore" },
      { from: "sched", to: "cron" },
      { from: "cron", to: "pstore" },
      { from: "sdk", to: "ingest" },
      { from: "ingest", to: "events" },
      { from: "events", to: "consumer" },
      { from: "consumer", to: "pblob", label: "read" },
      { from: "consumer", to: "pstore" },
      { from: "recq", to: "record", optional: true },
      { from: "notq", to: "notifier", optional: true },
      { from: "archq", to: "archive", optional: true },
      { from: "archive", to: "parch", optional: true },
      { from: "pstore", to: "astore" },
      { from: "pblob", to: "ablob" },
      { from: "pkv", to: "akv" },
      { from: "parch", to: "aarch", optional: true },
    ],
  },
};

const configFlow: DiagramProps = {
  title: "One stack config, two outputs",
  description:
    "The stack file is read by errtraq build, which bundles one handler per role, and by errtraq infra generate, which writes the Terraform root or the Helm values from the adapters' infra descriptors. Applying the generated infrastructure creates the roles and the services they use, and the bundled handlers create the same adapters at runtime from the same configuration.",
  stack: undefined,
  note: "The adapters' manifest and create() read the configuration at runtime; their infra descriptor selects the HCL module that provisions the same resource. No Terraform logic lives in TypeScript.",
  spec: {
    columns: [
      { title: "Source", width: 104 },
      { title: "Generate", width: 130 },
      { title: "Output", width: 130 },
      { title: "Deploy", width: 110 },
      { title: "Running", width: 130 },
    ],
    nodes: [
      n("stack", "actor", "stack file", "defineStack", 0, 0, { rowSpan: 2 }),
      n("build", "compute", "build", "errtraq, one per role", 1, 0),
      n("gen", "compute", "infra generate", "errtraq", 1, 1),
      n("bundles", "store", "Role bundles", "handlers", 2, 0),
      n("tf", "store", "Terraform or\nHelm values", undefined, 2, 1),
      n("apply", "entry", "terraform apply\nhelm install", undefined, 3, 0, {
        rowSpan: 2,
      }),
      n("roles", "compute", "Deployed roles", "adapters from create()", 4, 0),
      n("svc", "store", "Services", "queue, store, blob, KV", 4, 1),
    ],
    edges: [
      { from: "stack", to: "build" },
      { from: "stack", to: "gen" },
      { from: "build", to: "bundles" },
      { from: "gen", to: "tf" },
      { from: "bundles", to: "apply" },
      { from: "tf", to: "apply" },
      { from: "apply", to: "roles" },
      { from: "apply", to: "svc" },
      { from: "roles", to: "svc", label: "bindings" },
    ],
  },
};

const recordDirect: DiagramProps = {
  title: "Direct recording",
  description:
    "The consumer reads events from the events topic and calls the active store's atomic record operation itself.",
  note: "Several consumers can record the same issue at once; the store's atomic operation keeps the counters right.",
  spec: {
    columns: [{ width: 100 }, { width: 100 }, { width: 100 }, { width: 104 }],
    nodes: [
      n("ingest", "compute", "ingest", undefined, 0, 0),
      n("events", "queue", "events", undefined, 1, 0),
      n("consumer", "compute", "consumer", undefined, 2, 0),
      n("store", "store", "ActiveStore", undefined, 3, 0),
    ],
    edges: [
      { from: "ingest", to: "events" },
      { from: "events", to: "consumer" },
      { from: "consumer", to: "store", label: "record" },
    ],
  },
};

const recordGrouped: DiagramProps = {
  title: "Grouped recording",
  description:
    "The consumer normalizes events and publishes them on the record topic keyed by issue; the record role applies all events of one issue in order, and is the only role that writes issues.",
  note: "Needs a queue that delivers one key at a time: SQS FIFO, Pub/Sub ordering keys, NATS JetStream partitions or the memory queue.",
  spec: {
    columns: [
      { width: 100 },
      { width: 100 },
      { width: 100 },
      { width: 100 },
      { width: 100 },
      { width: 100 },
    ],
    nodes: [
      n("ingest", "compute", "ingest", undefined, 0, 0),
      n("events", "queue", "events", undefined, 1, 0),
      n("consumer", "compute", "consumer", undefined, 2, 0),
      n("recq", "queue", "record", "keyed by issue", 3, 0),
      n("record", "compute", "record", undefined, 4, 0),
      n("store", "store", "ActiveStore", undefined, 5, 0),
    ],
    edges: [
      { from: "ingest", to: "events" },
      { from: "events", to: "consumer" },
      { from: "consumer", to: "recq" },
      { from: "recq", to: "record", label: "in order" },
      { from: "record", to: "store" },
    ],
  },
};

export const stackDiagrams = {
  aws,
  gcp,
  cloudflare,
  kubernetes,
  supabase,
  model,
  "config-flow": configFlow,
  "record-direct": recordDirect,
  "record-grouped": recordGrouped,
} as const;

export type StackDiagramName = keyof typeof stackDiagrams;

/** `<StackDiagram name="aws" />` in MDX: one of the diagrams above. */
export function StackDiagram({ name }: { name: StackDiagramName }) {
  const props = stackDiagrams[name];
  if (!props) throw new Error(`unknown stack diagram ${name}`);
  return <Diagram {...props} />;
}
