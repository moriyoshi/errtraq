/**
 * The in-browser Errtraq backend (browser demo, B2): the real ingest and API apps, the pipeline
 * workers and the cron jobs over the in-memory adapters, answering `fetch(request)` in the same
 * page. Web-standard only (enforced through `errtraqWorkersRuntime`): no Node, no cloud SDK.
 */

import { create as createBlob } from "@moriyoshi/errtraq-blob-memory";
import {
  type ActiveStore,
  type AlertsStackConfig,
  type BatchHandler,
  bootstrapProject,
  type Clock,
  CRON_JOBS,
  createLevelLogger,
  cronMatches,
  ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
  generateErrtraqKeyPair,
  IngestService,
  mintErrtraqJwt,
  NOTIFICATIONS_TOPIC,
  NotifierService,
  parseAuthSettings,
  type Timestamp,
  toTimestamp,
  WebCryptoIdGen,
} from "@moriyoshi/errtraq-core";
import {
  composeRoleWorkers,
  createApiApp,
  createIngestApp,
} from "@moriyoshi/errtraq-http";
import { create as createKv } from "@moriyoshi/errtraq-kv-memory";
import { MemoryQueue } from "@moriyoshi/errtraq-queue-memory";
import { create as createStore } from "@moriyoshi/errtraq-store-memory";
import { Hono } from "hono";
import { seedScenario } from "./seed.js";

export { SEED_EVENT_COUNT, SEED_RELEASES } from "./seed.js";

export interface DemoAlert {
  at: string;
  channel: string;
  title: string;
  body: unknown;
}

export interface DemoBackend {
  /** Answers API and ingest requests under `baseUrl` (anything else: 404). */
  fetch(request: Request): Promise<Response>;
  /** e.g. `https://errtraq.dev/demo`; the API is `${baseUrl}/api/0/`, ingest `${baseUrl}/api/<projectId>/envelope/`. */
  readonly baseUrl: string;
  readonly dsn: string;
  /** A minted errtraq JWT for org `default` (event:read/write, alerts:read/write). */
  readonly token: string;
  /** "errtraq:demo". */
  readonly issuer: string;
  /** The demo issuer's private key (the terminal's `~/.errtraq/keys`). */
  readonly privateJwk: JsonWebKey;
  readonly publicJwks: { keys: JsonWebKey[] };
  /** For `errtraq project rate-limits` in the terminal. */
  readonly store: ActiveStore;
  /** Deliveries of the in-memory "log" alert channel. */
  onAlert(listener: (alert: DemoAlert) => void): () => void;
  /** Stops the pipeline and timers. */
  stop(): void;
}

export interface BrowserBackendOptions {
  baseUrl: string;
  /** Default: the real clock. */
  clock?: Clock;
  /** Default true: the seed scenario (issues over the last days, releases, statuses, a rule). */
  seed?: boolean;
  /** How often the cron loop looks at the clock, in milliseconds. Default 1000. */
  cronTickMs?: number;
  /** Observes every cron job the loop starts (tests). */
  onCronJob?: (name: string) => void;
}

export const DEMO_ISSUER = "errtraq:demo";
const TOKEN_SCOPES = [
  "event:read",
  "event:write",
  "alerts:read",
  "alerts:write",
] as const;
const LOG_CHANNEL = "log";
/** The "URL" of the log channel: never fetched, the notifier's sender is replaced below. */
const LOG_CHANNEL_URL = "https://alerts.errtraq-demo.example/log";
const SECRET_ID = "demo-log-channel-url";

const realClock: Clock = { now: () => toTimestamp(new Date()) };

export async function createBrowserBackend(
  options: BrowserBackendOptions,
): Promise<DemoBackend> {
  const base = new URL(options.baseUrl);
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const basePath = base.pathname.replace(/\/+$/, "");
  const baseClock = options.clock ?? realClock;
  // Seeding backdates the receive time of what it posts through this offset.
  let ageMs = 0;
  const clock: Clock = {
    now: () =>
      toTimestamp(new Date(Date.parse(baseClock.now()) - ageMs)) as Timestamp,
  };
  const logger = createLevelLogger("error", console, "");

  const store = createStore({
    config: {},
    bindings: { clock },
    dependencies: {},
    topics: {},
  });
  const blob = createBlob({
    config: {},
    bindings: {},
    dependencies: {},
    topics: {},
  });
  const kv = createKv({
    config: {},
    bindings: { clock },
    dependencies: {},
    topics: {},
  });
  // The queue keeps real time: delays and retries need no backdating.
  const queue = new MemoryQueue({}, undefined, logger);
  await store.migrate();
  const boot = await bootstrapProject({
    store,
    kv: store.kv,
    ids: new WebCryptoIdGen(),
    orgSlug: "default",
    projectSlug: "default",
  });
  const dsn = (() => {
    const url = new URL(baseUrl);
    url.username = boot.key.publicKey;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${boot.project.id}`;
    return url.toString();
  })();

  // Auth: an in-memory issuer key pair; the API verifies against the inline JWKS.
  const pair = await generateErrtraqKeyPair();
  const auth = parseAuthSettings({
    issuers: [
      {
        preset: "errtraq",
        issuer: DEMO_ISSUER,
        audience: "errtraq",
        jwks: pair.publicJwks,
        algorithms: ["ES256"],
      },
    ],
  });
  const token = await mintErrtraqJwt({
    privateJwk: pair.privateJwk,
    issuer: DEMO_ISSUER,
    org: "default",
    ttlSec: ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
    subject: "errtraq-demo",
    scopes: TOKEN_SCOPES,
  });

  // Alerts: one webhook-typed channel named "log"; the notifier's sender hands the rendered body
  // to the listeners instead of making an HTTP request.
  const alerts: AlertsStackConfig = {
    channels: { [LOG_CHANNEL]: { type: "webhook", urlRef: SECRET_ID } },
  };
  const listeners = new Set<(alert: DemoAlert) => void>();
  const deliver = async (
    _url: unknown,
    init?: RequestInit,
  ): Promise<Response> => {
    let body: unknown = init?.body;
    try {
      body = JSON.parse(String(init?.body));
    } catch {
      // Keep the raw body.
    }
    const data = (body as { data?: { event?: { title?: unknown } } } | null)
      ?.data;
    const title = String(data?.event?.title ?? "Alert");
    const alert: DemoAlert = {
      at: clock.now(),
      channel: LOG_CHANNEL,
      title,
      body,
    };
    for (const listener of [...listeners])
      try {
        listener(alert);
      } catch (error) {
        logger.error("Alert listener failed", { error: String(error) });
      }
    return new Response(null, { status: 204 });
  };
  const secrets = {
    read: async (identifier: string) => {
      if (identifier === SECRET_ID) return LOG_CHANNEL_URL;
      throw new Error(`Unknown secret ${identifier}`);
    },
  };

  const workers = composeRoleWorkers({
    roles: ["api", "consumer", "cron"],
    recordMode: "direct",
    adapters: { store, blob, queue, kv, durableKv: store.kv },
    alerts,
    secretSource: secrets,
    publicApiUrl: base.origin,
    clock,
    logger,
  });
  const notifier = new NotifierService({
    store,
    secrets,
    channels: alerts.channels,
    logger,
    kv: store.kv,
    publicUrl: base.origin,
    retryDelay: queue.capabilities.delay,
    sender: { fetch: deliver as typeof fetch },
  });
  // `composeRoleWorkers` builds a notifier without a replaceable sender, so this process hosts
  // the `notifications` topic itself and sends the rest to the composed dispatch.
  const dispatch: BatchHandler = async (batch) => {
    const mine = batch.filter((item) => item.topic === NOTIFICATIONS_TOPIC);
    const rest = batch.filter((item) => item.topic !== NOTIFICATIONS_TOPIC);
    return [
      ...(rest.length ? await workers.dispatch(rest) : []),
      ...(mine.length ? await notifier.handle(mine) : []),
    ];
  };

  const ingest = new IngestService({
    store,
    blobs: blob,
    queue: queue.producer,
    kv,
    clock,
    logger,
    rateLimit: null,
  });
  const inner = new Hono({ strict: false });
  inner.route("/", createIngestApp(ingest, logger));
  inner.route(
    "/",
    createApiApp({
      store,
      clock,
      blobs: blob,
      kv,
      alertLastKv: store.kv,
      logger,
      ...(workers.alertEmitter ? { alerts: workers.alertEmitter } : {}),
      alertChannels: { [LOG_CHANNEL]: { type: "webhook" } },
      ingestUrl: baseUrl,
      // The public API URL is an origin; the request path already carries the base path.
      publicApiUrl: base.origin,
      auth,
    }),
  );
  const app = basePath
    ? new Hono({ strict: false }).route(basePath, inner)
    : inner;

  // The pipeline and cron, until `stop()`.
  const abort = new AbortController();
  const pull = queue.pull.run(dispatch, abort.signal).catch((error) => {
    if (!abort.signal.aborted)
      logger.error("Queue loop failed", { error: String(error) });
  });
  void pull;
  const cronHandler = workers.cron();
  const jobs = CRON_JOBS.filter((job) => workers.hostedJobs.has(job.name));
  const running = new Set<string>();
  let minute = -1;
  const cronTimer = setInterval(() => {
    const now = new Date(Date.parse(clock.now()));
    const current = Math.floor(now.valueOf() / 60_000);
    if (current === minute) return;
    minute = current;
    for (const job of jobs) {
      if (!cronMatches(job.schedule, now) || running.has(job.name)) continue;
      running.add(job.name);
      options.onCronJob?.(job.name);
      void Promise.resolve()
        .then(() => cronHandler(job.name, toTimestamp(now)))
        .catch((error) =>
          logger.error("Cron failed", { job: job.name, error: String(error) }),
        )
        .finally(() => running.delete(job.name));
    }
  }, options.cronTickMs ?? 1000);

  const backend: DemoBackend = {
    baseUrl,
    dsn,
    token,
    issuer: DEMO_ISSUER,
    privateJwk: pair.privateJwk as JsonWebKey,
    publicJwks: pair.publicJwks as { keys: JsonWebKey[] },
    store,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (
        new URL(request.url).origin !== base.origin ||
        (basePath &&
          pathname !== basePath &&
          !pathname.startsWith(`${basePath}/`))
      )
        return Response.json({ detail: "Not found" }, { status: 404 });
      return app.fetch(request);
    },
    onAlert(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      abort.abort();
      clearInterval(cronTimer);
    },
  };

  if (options.seed !== false) {
    const drain = async () => {
      const deadline = Date.now() + 60_000;
      while (!(await queue.idle())) {
        if (Date.now() > deadline) throw new Error("Seed queue did not drain");
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    };
    const send = (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      backend.fetch(
        new Request(`${baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const api = async (
      method: string,
      path: string,
      body?: unknown,
      headers?: Record<string, string>,
    ) => {
      const response = await send(method, path, body, headers);
      if (!response.ok)
        throw new Error(
          `Seed ${method} ${path}: ${response.status} ${await response.text()}`,
        );
      return response.status === 204 ? null : response.json();
    };
    const etag = async (path: string) => {
      const response = await send("GET", path);
      const value = response.headers.get("etag");
      if (!response.ok || !value)
        throw new Error(`Seed GET ${path}: no ETag (${response.status})`);
      return value;
    };
    try {
      await seedScenario({
        dsn,
        setAge: (value) => {
          ageMs = value;
        },
        drain,
        api,
        etag,
        post: async (envelope) => {
          const response = await backend.fetch(
            new Request(`${baseUrl}/api/${boot.project.id}/envelope/`, {
              method: "POST",
              headers: {
                "content-type": "application/x-sentry-envelope",
                "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${boot.key.publicKey}`,
              },
              body: envelope as BodyInit,
            }),
          );
          if (!response.ok)
            throw new Error(
              `Seed envelope: ${response.status} ${await response.text()}`,
            );
        },
        issues: async () => {
          const found: { id: string; title: string; count: number }[] = [];
          let cursor: string | undefined;
          do {
            const page = await store.issues.list({
              projectId: boot.project.id,
              sort: "lastSeen",
              limit: 100,
              ...(cursor ? { cursor: cursor as never } : {}),
            });
            for (const issue of page.items)
              found.push({
                id: issue.id,
                title: issue.title,
                count: issue.count,
              });
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          return found;
        },
      });
    } catch (error) {
      backend.stop();
      throw error;
    }
  }
  return backend;
}
