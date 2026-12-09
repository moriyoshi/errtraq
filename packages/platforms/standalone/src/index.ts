import { readFile, stat } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { resolve as resolvePath } from "node:path";
import { serve } from "@hono/node-server";
import {
  type ActiveStore,
  AlertEmitter,
  type ApiScope,
  ARCHIVE_PROJECT_TOPIC,
  type ArchiveStore,
  ArchiveWorker,
  type AuthSettings,
  type BatchHandler,
  type BlobStore,
  bootstrapProject,
  type Clock,
  ConsumerService,
  CRON_JOBS,
  type CreateContext,
  type CronHandler,
  createCronHandler,
  createLeaseHolder,
  createLevelLogger,
  createParquetSubjectIndex,
  createProjectDeletionHost,
  createSubjectRuntime,
  cronMatches,
  DEFAULT_SNAPSHOT_EXPIRY_DAYS,
  ERRTRAQ_DEFAULT_AUDIENCE,
  ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
  ErasureWorker,
  errtraqIssuerOf,
  IngestService,
  type IssuerSettings,
  type KV,
  type Logger,
  maintainSubjectIndex,
  mintErrtraqJwt,
  NOTIFICATIONS_TOPIC,
  NotifierService,
  type PublicKeyTokenSigner,
  parseAuthSettings,
  parseTokenIssuerSettings,
  projectReader,
  publicJwksOf,
  type Queue,
  RecordHandler,
  rawAuthSettings,
  recoverStagedEnvelopes,
  releaseReader,
  renderUiShell,
  resolveUiConfig,
  runBundleCleanup,
  type Timestamp,
  toTimestamp,
  type UiSettings,
  uiConfigOf,
  WebCryptoIdGen,
} from "@moriyoshi/errtraq-core";
import {
  createApiApp,
  createIngestApp,
  createIssuerApp,
} from "@moriyoshi/errtraq-http";
import {
  type IssuerTlsConfig,
  issuerTlsOptions,
  peerCertificateFrom,
} from "@moriyoshi/errtraq-issuer-tls";
import { create as createSecretSigner } from "@moriyoshi/errtraq-signer-secret";
import { Hono } from "hono";
import {
  createDevIssuer,
  DEV_CLIENT_ID,
  DEV_ISSUER_PATH,
  DEV_SUBJECT,
} from "./dev-issuer.js";
import {
  configSchema,
  devIssuerProblem,
  type StandaloneConfig,
  TOKEN_ISSUER_DEFAULT_PORT,
} from "./stack.js";
import { createUiHandler } from "./static-ui.js";
import { devKey } from "./token.js";

export { infra, manifest } from "./stack.js";

/** What `prepare({ dev: true })` reports about the development issuer and the minted JWT. */
export interface DevInfo {
  token: string;
  ttlSec: number;
  issuer?: string;
  clientId?: string;
  signInUrl?: string;
  /** Why no sign-in issuer is served (an unsafe binding). */
  issuerDisabled?: string;
}

/** Issuer string of the errtraq-signed JWTs `errtraq dev` mints. */
export const DEV_ERRTRAQ_ISSUER = "errtraq:dev";
/** Lifetime of the JWT `errtraq dev` prints. */
const DEV_TOKEN_TTL_SEC = 12 * 3600;
/**
 * The UI's Vite dev server (5173) and preview server (4173), which the development issuer accepts
 * as UI origins (with every loopback spelling, `loopbackAliases`). The first is where `errtraq dev`
 * says to sign in when it serves no UI itself.
 */
const VITE_ORIGINS = ["http://localhost:5173", "http://localhost:4173"];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
/**
 * A loopback origin under each loopback name: a browser reaches the same server as `localhost`,
 * `127.0.0.1` or `[::1]`, and each is an origin of its own. Any other origin as it is.
 */
function loopbackAliases(origin: string): string[] {
  const url = new URL(origin);
  if (!LOOPBACK_HOSTS.includes(url.hostname)) return [url.origin];
  return LOOPBACK_HOSTS.map(
    (host) => `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`,
  );
}

export { cronMatches };
export interface Bindings {
  store: ActiveStore;
  queue: Queue;
  blob: BlobStore;
  kv: KV;
  /** The durable KV group (erasure, project id counter); absent means the store's own KV (`store.kv`) serves it. */
  durableKv?: KV;
  clock?: Clock;
  logger?: Logger;
  cronHandler?: CronHandler;
  /** Selected archive; hosts the `archive.project` worker in this single process. */
  archive?: ArchiveStore;
  maxEnvelopeBytes?: number;
}
export function create({
  config,
  bindings: runtimeBindings,
  dependencies,
  cronJobs = [],
  recordMode = "direct",
  rateRejection,
  archiveRetentionDays,
  subjectIndex,
  alerts: alertsConfig,
  secretSource,
  environment,
}: CreateContext<StandaloneConfig, Partial<Bindings>, Bindings>) {
  const bindings = { ...dependencies, ...runtimeBindings };
  const cfg = configSchema.parse(config);
  const clock = bindings.clock ?? { now: () => toTimestamp(new Date()) };
  const logger =
    bindings.logger ?? createLevelLogger(cfg.logLevel, console, "");
  let closeCurrent: (() => Promise<void>) | undefined;
  let devRequested = false;
  const loopbackRequested =
    environment?.ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS === "1";
  /** The development issuers, set up once per process (keys live in the token directory). */
  let devSetup: ReturnType<typeof setUpDev> | undefined;
  const origin = () => {
    if (cfg.publicUrl) return new URL(cfg.publicUrl).origin;
    const host =
      cfg.host.includes(":") && !cfg.host.startsWith("[")
        ? `[${cfg.host}]`
        : cfg.host;
    return `http://${host}:${cfg.port}`;
  };
  async function setUpDev() {
    // `devIssuer: true` is strict. `errtraq dev` alone still gets its errtraq-signed JWT on any
    // binding (the key stays in the token directory) but the sign-in issuer only where it is safe.
    const problem = devIssuerProblem(cfg);
    if (problem && cfg.devIssuer) throw new Error(problem);
    const issuerUrl = `${origin()}${DEV_ISSUER_PATH}`;
    const oidcKey = await devKey(cfg.tokenDirectory, "dev-oidc-key.jwk");
    const errtraqKey = await devKey(cfg.tokenDirectory, "dev-errtraq-key.jwk");
    // The server's own origin (it serves the UI) and the Vite servers, under every loopback name.
    const uiOrigins = [
      ...new Set([
        ...[origin(), ...VITE_ORIGINS].flatMap(loopbackAliases),
        ...(cfg.apiCorsOrigins ?? []),
      ]),
    ];
    const dev = createDevIssuer({
      issuer: issuerUrl,
      privateJwk: oidcKey,
      uiOrigins,
    });
    // The alerts scopes (D6) are granted to the development identities only when the stack
    // defines alert channels: without them the rules API answers 501 anyway.
    const scopes: ApiScope[] = [
      "event:read",
      "event:write",
      ...(alertsConfig ? (["alerts:read", "alerts:write"] as const) : []),
    ];
    const issuers: IssuerSettings[] = [
      ...(problem
        ? []
        : [
            {
              issuer: issuerUrl,
              audience: DEV_CLIENT_ID,
              jwks: publicJwksOf(oidcKey),
              algorithms: ["ES256" as const],
              grants: [
                { claim: "sub", value: DEV_SUBJECT, org: "default", scopes },
              ],
            },
          ]),
      {
        preset: "errtraq",
        issuer: DEV_ERRTRAQ_ISSUER,
        audience: "errtraq",
        jwks: publicJwksOf(errtraqKey),
        algorithms: ["ES256"],
      },
    ];
    return {
      app: dev.app,
      issuers,
      errtraqKey,
      scopes,
      issuerUrl,
      oidcEnabled: !problem,
      oidcDisabled: problem,
    };
  }
  /**
   * The token issuer role: validate the settings against the `errtraq` issuer the API trusts, open
   * the signer, and build the app. Done before anything is served, so a bad setup fails the start.
   */
  async function setUpTokenIssuer() {
    if (!cfg.tokenIssuer) return undefined;
    const {
      host,
      port,
      signer: signerConfig,
      tls,
      ...policy
    } = cfg.tokenIssuer as {
      host?: string;
      port?: number;
      tls?: IssuerTlsConfig;
      signer: { keyFile?: string; secretId?: string };
    };
    const errtraq = errtraqIssuerOf(cfg.issuers);
    if (!errtraq) throw new Error("tokenIssuer needs an errtraq issuer");
    const settings = parseTokenIssuerSettings(policy, {
      apiMaxLifetimeSec:
        errtraq.maxLifetimeSec ?? ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
    });
    const issuerOrigin = new URL(settings.publicUrl).origin;
    if (
      issuerOrigin === origin() ||
      (cfg.publicUrl && issuerOrigin === new URL(cfg.publicUrl).origin)
    )
      throw new Error(
        "tokenIssuer.publicUrl must be its own origin, different from the API's",
      );
    const listenPort = port ?? TOKEN_ISSUER_DEFAULT_PORT;
    const listenHost = host ?? cfg.host;
    if (listenPort !== 0 && listenPort === cfg.port)
      throw new Error("tokenIssuer.port must differ from the API's port");
    let signer: PublicKeyTokenSigner;
    if (signerConfig.keyFile !== undefined) {
      const path = resolvePath(signerConfig.keyFile);
      if (((await stat(path)).mode & 0o077) !== 0)
        throw new Error(
          `${signerConfig.keyFile} is readable by other users; run chmod 600 on it`,
        );
      signer = await createSecretSigner(
        {},
        { jwk: await readFile(path, "utf8") },
      );
    } else {
      if (!secretSource)
        throw new Error("tokenIssuer.signer.secretId needs a secret source");
      signer = await createSecretSigner(
        { secretId: signerConfig.secretId as string },
        { secretSource },
      );
    }
    // The API verifies against the keys listed on its errtraq issuer; a signer it does not list
    // would mint tokens nobody accepts, so say so now.
    const listed = errtraq.jwks?.keys.some((key) => key.kid === signer.kid);
    if (!listed)
      throw new Error(
        `The token issuer's signing key (kid ${signer.kid}) is not in the errtraq issuer's jwks; add the output of "errtraq keys public"`,
      );
    // mTLS (design section 4.4.1): the issuer terminates TLS itself, so the verified certificate
    // comes from the socket; the stack validation already required `tls` and the CA for the methods.
    const tlsOptions = tls
      ? await issuerTlsOptions(tls, resolvePath)
      : undefined;
    return {
      host: listenHost,
      port: listenPort,
      settings,
      ...(tlsOptions ? { tlsOptions } : {}),
      app: createIssuerApp({
        settings,
        signer,
        issuer: errtraq.issuer,
        audience: errtraq.audience || ERRTRAQ_DEFAULT_AUDIENCE,
        ...(tlsOptions
          ? {
              peerCertificate: peerCertificateFrom(tlsOptions.ca !== undefined),
            }
          : {}),
        logger,
      }),
    };
  }
  const dev = () => {
    if (!(devRequested || cfg.devIssuer)) return undefined;
    devSetup ??= setUpDev();
    return devSetup;
  };
  return {
    async close() {
      await closeCurrent?.();
    },
    /**
     * Migrate, make sure the default organization, project and key exist and, for local
     * development, set up the development issuers. `dev` turns the development issuer on exactly
     * like `devIssuer: true` (it is refused the same way on a non-loopback host).
     */
    async prepare(options: { dev?: boolean } = {}) {
      devRequested = options.dev === true;
      if (loopbackRequested && !devRequested)
        logger.warn(
          "ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS is ignored outside `errtraq dev`",
        );
      await bindings.store.migrate();
      // The single process owns the archive table too (`errtraq migrate` does the same offline).
      const archive = bindings.archive as
        | (ArchiveStore & { ensureTable?: () => Promise<unknown> })
        | undefined;
      await archive?.ensureTable?.();
      const ids = new WebCryptoIdGen();
      const durableKv = bindings.durableKv ?? bindings.store.kv;
      const project = await bootstrapProject({
        store: bindings.store,
        kv: durableKv,
        ids,
        orgSlug: "default",
        projectSlug: "default",
      });
      const local = await dev();
      return {
        publicKey: project.key.publicKey,
        projectId: project.project.id,
        ...(local
          ? {
              dev: <DevInfo>{
                /** The sign-in issuer, absent when the binding is not safe for it. */
                ...(local.oidcEnabled
                  ? {
                      issuer: local.issuerUrl,
                      clientId: DEV_CLIENT_ID,
                      /** Where to sign in: this server when it serves the UI, else the Vite dev server. */
                      signInUrl: `${
                        environment?.ERRTRAQ_UI_DIR ? origin() : VITE_ORIGINS[0]
                      }/login`,
                    }
                  : { issuerDisabled: local.oidcDisabled }),
                /** An errtraq-signed JWT for command line use (`SENTRY_AUTH_TOKEN`). */
                token: await mintErrtraqJwt({
                  privateJwk: local.errtraqKey,
                  issuer: DEV_ERRTRAQ_ISSUER,
                  org: "default",
                  ttlSec: DEV_TOKEN_TTL_SEC,
                  subject: "errtraq-dev-cli",
                  scopes: local.scopes,
                }),
                ttlSec: DEV_TOKEN_TTL_SEC,
              },
            }
          : {}),
      };
    },
    async start() {
      if (!bindings.queue.pull)
        throw new Error("Standalone requires a pull queue");
      for (const name of cronJobs)
        if (!CRON_JOBS.some((job) => job.name === name))
          throw new Error(`Unknown cron job ${name}`);
      const jobs = CRON_JOBS.filter((job) => cronJobs.includes(job.name));
      for (const job of jobs) cronMatches(job.schedule, new Date());
      if (!bindings.queue.idle)
        throw new Error(
          "Standalone requires queue idle observation for graceful shutdown",
        );
      const limit = bindings.maxEnvelopeBytes ?? 1024 * 1024;
      const ingest = new IngestService({
        store: bindings.store,
        blobs: bindings.blob,
        queue: bindings.queue.producer,
        kv: bindings.kv,
        clock,
        logger,
        maxBytes: limit,
        rateLimit: cfg.rateLimit,
        rateWindowSec: cfg.rateWindowSec,
      });
      // Erasure by subject (M4k2): the reducer, the Parquet index on the blob store, the
      // suppression list and the request service, only when the stack configures them.
      if (subjectIndex && !secretSource)
        throw new Error("A subject index needs a secret source");
      const subjects =
        subjectIndex && secretSource
          ? createSubjectRuntime({
              createIndex: createParquetSubjectIndex,
              config: subjectIndex,
              secrets: secretSource,
              store: bindings.store,
              blobs: bindings.blob,
              kv: bindings.durableKv ?? bindings.store.kv,
              clock,
              logger,
            })
          : undefined;
      // Alerts (M7b): this process evaluates the rules where it learns a transition and hosts the
      // notifier. Channel URLs and signing secrets are read per send through the secret source.
      if (alertsConfig && !secretSource)
        throw new Error("Alerts need a secret source");
      const alerts = alertsConfig
        ? new AlertEmitter({
            kv: bindings.kv,
            clock,
            producer: bindings.queue.producer,
            projects: bindings.store.projects,
            logger,
          })
        : undefined;
      const notifier =
        alertsConfig && secretSource
          ? new NotifierService({
              store: bindings.store,
              secrets: secretSource,
              channels: alertsConfig.channels,
              logger,
              kv: bindings.durableKv ?? bindings.store.kv,
              ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
              retryDelay: bindings.queue.capabilities.delay,
              // Test-only (the alerts end-to-end script): no stack schema exposes it, and the
              // variable counts only under `errtraq dev` (`prepare({ dev: true })`). A getter, as
              // the notifier spreads the options on every send and `prepare` runs after `create`.
              sender: {
                get allowInsecureLoopback() {
                  return devRequested && loopbackRequested;
                },
              },
            })
          : undefined;
      const consumer = new ConsumerService({
        ...(recordMode === "grouped"
          ? {
              projects: rateRejection?.issueRateLimit
                ? projectReader(bindings.store)
                : undefined,
            }
          : { store: bindings.store, ...(alerts ? { alerts } : {}) }),
        releases: releaseReader(bindings.store),
        blobs: bindings.blob,
        kv: bindings.kv,
        queue: bindings.queue,
        recordMode,
        rateRejection,
        logger,
        maxEnvelopeBytes: limit,
        ...(subjects
          ? {
              suppression: subjects.suppression,
              subjects: { indexer: subjects.indexer, index: subjects.index },
            }
          : {}),
      });
      await recoverStagedEnvelopes(
        bindings.blob,
        bindings.queue.producer,
        logger,
      );
      const local = await dev();
      const tokenIssuer = await setUpTokenIssuer();
      const raw = rawAuthSettings(cfg);
      const issuers = [
        ...((raw.issuers as unknown[] | undefined) ?? []),
        ...(local?.issuers ?? []),
      ];
      const auth: AuthSettings | undefined =
        issuers.length > 0 || raw.oidc !== undefined || raw.proxy !== undefined
          ? parseAuthSettings({
              ...raw,
              ...(issuers.length > 0 ? { issuers } : {}),
            })
          : undefined;
      const app = new Hono({ strict: false });
      if (local?.oidcEnabled) app.route("/", local.app);
      app.get("/health", (c) => c.json({ status: "ok" }));
      if (cfg.http.includes("ingest"))
        app.route("/", createIngestApp(ingest, logger));
      if (cfg.http.includes("api"))
        app.route(
          "/",
          createApiApp({
            store: bindings.store,
            clock,
            blobs: bindings.blob,
            kv: bindings.kv,
            alertLastKv: bindings.durableKv ?? bindings.store.kv,
            rateRejection,
            logger,
            ...(alerts ? { alerts } : {}),
            // Names and types only: the references never reach the API.
            ...(alertsConfig
              ? {
                  alertChannels: Object.fromEntries(
                    Object.entries(alertsConfig.channels).map(([name, ch]) => [
                      name,
                      { type: ch.type },
                    ]),
                  ),
                }
              : {}),
            archive: bindings.archive,
            ...(subjects ? { erasure: subjects.service } : {}),
            // One listener serves ingest and the API, so `publicUrl` is the API's origin too.
            ...(cfg.publicUrl
              ? { ingestUrl: cfg.publicUrl, publicApiUrl: cfg.publicUrl }
              : {}),
            ...(cfg.apiCorsOrigins
              ? { cors: { origins: cfg.apiCorsOrigins } }
              : {}),
            ...(auth ? { auth } : {}),
          }),
        );
      // `errtraq build` copies the UI into the image and names it here; `errtraq dev` points it at
      // the installed package. The shell is rendered once, now, and served as it is.
      const uiDirectory = environment?.ERRTRAQ_UI_DIR;
      if (uiDirectory) {
        const local = await dev();
        const stated = resolveUiConfig(uiConfigOf(cfg));
        // `errtraq dev` signs the UI in with its development issuer unless the stack says otherwise.
        const settings: UiSettings =
          local?.oidcEnabled && stated.auth === "token" && !stated.oidc
            ? {
                ...stated,
                oidc: { issuer: local.issuerUrl, clientId: DEV_CLIENT_ID },
              }
            : stated;
        const ui = await createUiHandler(uiDirectory, {
          render(template) {
            const { html, rendered } = renderUiShell(template, settings);
            if (!rendered)
              throw new Error(
                `The UI in ${uiDirectory} has no settings placeholders in its index.html; use @moriyoshi/errtraq-ui at this version`,
              );
            return html;
          },
        });
        // Registered after every API and ingest route, so those always win.
        app.on(
          ["GET", "HEAD"],
          "*",
          async (c, next) => (await ui(c)) ?? next(),
        );
      }
      const server = serve({
        fetch: app.fetch,
        hostname: cfg.host,
        port: cfg.port,
      });
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const abort = new AbortController();
      const record =
        recordMode === "grouped"
          ? new RecordHandler({
              store: bindings.store,
              blobs: bindings.blob,
              kv: bindings.kv,
              rateRejection,
              logger,
              ...(alerts ? { alerts } : {}),
              ...(subjects ? { suppression: subjects.suppression } : {}),
            })
          : undefined;
      // The single process hosts every handler; AWS routes this topic to the archive role (M4i).
      const archival = bindings.archive
        ? new ArchiveWorker({
            store: bindings.store,
            blobs: bindings.blob,
            archive: bindings.archive,
            queue: bindings.queue.producer,
            logger,
            clock,
          })
        : undefined;
      const dispatch: BatchHandler = async (batch) => {
        const result: Awaited<ReturnType<BatchHandler>> = [];
        for (const topic of [
          "ingest",
          "record",
          ARCHIVE_PROJECT_TOPIC,
          NOTIFICATIONS_TOPIC,
        ]) {
          const selected = batch.filter((item) => item.topic === topic);
          if (!selected.length) continue;
          const handler =
            topic === "ingest"
              ? consumer.handle
              : topic === "record"
                ? record?.handle
                : topic === NOTIFICATIONS_TOPIC
                  ? notifier?.handle
                  : archival?.handle;
          if (handler) result.push(...(await handler(selected)));
          else
            result.push(
              ...selected.map((item) => ({
                deliveryId: item.id,
                action: "retry" as const,
              })),
            );
        }
        for (const item of batch)
          if (
            item.topic !== "ingest" &&
            item.topic !== "record" &&
            item.topic !== ARCHIVE_PROJECT_TOPIC &&
            item.topic !== NOTIFICATIONS_TOPIC
          )
            result.push({ deliveryId: item.id, action: "retry" });
        return result;
      };
      const running = bindings.queue.pull.run(dispatch, abort.signal);
      // Standalone has no scheduler: it drives the bundle-cleanup job itself (also on start, to
      // expire chunks and pending bundles left by an earlier run), so abandoned uploads on
      // blob-fs, which has no lifecycle rules, do not accumulate.
      const cleanupJob = () =>
        runBundleCleanup(
          {
            projects: bindings.store.projects,
            releases: bindings.store.releases,
            blobs: bindings.blob,
            logger,
            persistCursor: true,
          },
          clock.now(),
        ).catch((error) =>
          logger.error("Bundle cleanup failed", { error: String(error) }),
        );
      void cleanupJob();
      const cleanupTimer = setInterval(() => void cleanupJob(), 15 * 60 * 1000);
      cleanupTimer.unref();
      // The single process hosts the cron jobs too. An embedder may supply its own handler;
      // otherwise the core registry runs the archive planner, the retention job and, with a
      // subject index, the erasure worker and the index maintenance.
      // The archive lease discipline also fences the index; without an archive the worker only
      // needs its lease methods (acquire, renew and release read and write the ledger state).
      const leases =
        archival ??
        (subjects
          ? createLeaseHolder({
              store: bindings.store,
              clock,
            })
          : undefined);
      const erasureWorker =
        subjects && leases
          ? new ErasureWorker({
              store: bindings.store,
              blobs: bindings.blob,
              ...(bindings.archive ? { archive: bindings.archive } : {}),
              leases,
              reducer: subjects.reducer,
              index: subjects.index,
              suppression: subjects.suppression,
              kv: bindings.durableKv ?? bindings.store.kv,
              queue: bindings.queue,
              logger,
              clock,
            })
          : undefined;
      const projectDeletion = createProjectDeletionHost({
        store: bindings.store,
        blobs: bindings.blob,
        logger,
        clock,
        ...(bindings.archive ? { archive: bindings.archive } : {}),
        ...(archival ? { leases: archival } : {}),
        ...(subjects
          ? {
              subjects: {
                suppression: subjects.suppression,
                kv: bindings.durableKv ?? bindings.store.kv,
              },
            }
          : {}),
      });
      const maintenance =
        subjects && leases
          ? (firedAt: Timestamp) =>
              maintainSubjectIndex(
                {
                  index: subjects.index,
                  store: bindings.store,
                  leases,
                  logger,
                  expiryMarginDays: subjectIndex?.expiryMarginDays,
                },
                firedAt,
              )
          : undefined;
      const cronHandler =
        bindings.cronHandler ??
        createCronHandler(
          logger,
          undefined,
          undefined,
          bindings.archive
            ? {
                projects: bindings.store.projects,
                queue: bindings.queue.producer,
              }
            : undefined,
          {
            store: bindings.store,
            blobs: bindings.blob,
            archived: !!bindings.archive,
            ...(maintenance ? { subjectIndex: maintenance } : {}),
            housekeeping:
              bindings.archive && archival
                ? {
                    store: bindings.store,
                    blobs: bindings.blob,
                    archive: bindings.archive,
                    worker: archival,
                    // The stack-level value wins; the platform key is the older spelling.
                    ...((archiveRetentionDays ?? cfg.archiveRetentionDays)
                      ? {
                          archiveRetentionDays:
                            archiveRetentionDays ?? cfg.archiveRetentionDays,
                        }
                      : {}),
                    snapshotExpiryDays: DEFAULT_SNAPSHOT_EXPIRY_DAYS,
                  }
                : undefined,
          },
          erasureWorker,
          projectDeletion,
        );
      const scheduled = jobs.filter(
        (job) =>
          bindings.cronHandler || subjects || job.name !== "erasure-worker",
      );
      const running_ = new Set<string>();
      const runJob = (name: string, at: Date) => {
        // A job still running from the previous tick is skipped (the worker is lease-fenced anyway).
        if (running_.has(name)) return;
        running_.add(name);
        void Promise.resolve()
          .then(() => cronHandler(name, toTimestamp(at)))
          .catch((error) =>
            logger.error("Cron failed", { job: name, error: String(error) }),
          )
          .finally(() => running_.delete(name));
      };
      const intervals = scheduled.flatMap((job) => {
        const seconds = (
          cfg.cronIntervalSec as Record<string, number> | undefined
        )?.[job.name];
        return seconds
          ? [setInterval(() => runJob(job.name, new Date()), seconds * 1000)]
          : [];
      });
      for (const interval of intervals) interval.unref();
      const scheduleJobs = scheduled.filter(
        (job) =>
          !(cfg.cronIntervalSec as Record<string, number> | undefined)?.[
            job.name
          ],
      );
      let minute = -1;
      const timer = setInterval(() => {
        const now = new Date();
        const current = Math.floor(now.valueOf() / 60000);
        if (current === minute) return;
        minute = current;
        for (const job of scheduleJobs)
          if (cronMatches(job.schedule, now)) runJob(job.name, now);
      }, 1000);
      let closePromise: Promise<void> | undefined;
      let issuerServer: ReturnType<typeof serve> | undefined;
      const stop = () => {
        if (!closePromise)
          closePromise = (async () => {
            clearInterval(timer);
            for (const interval of intervals) clearInterval(interval);
            clearInterval(cleanupTimer);
            const issuerClosed = issuerServer
              ? new Promise<void>((resolve) => {
                  issuerServer?.close(() => resolve());
                  if (issuerServer && "closeAllConnections" in issuerServer)
                    issuerServer.closeAllConnections();
                })
              : undefined;
            await issuerClosed;
            const deadline = Date.now() + 5000;
            const force = setTimeout(() => {
              if ("closeAllConnections" in server) server.closeAllConnections();
            }, 5000);
            let closeError: unknown;
            try {
              await new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
              );
            } catch (error) {
              closeError = error;
            } finally {
              clearTimeout(force);
            }
            try {
              while (
                bindings.queue.idle &&
                !(await bindings.queue.idle()) &&
                Date.now() < deadline
              )
                await new Promise<void>((resolve) => setTimeout(resolve, 10));
            } finally {
              abort.abort();
            }
            let drainTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                running,
                new Promise<void>((resolve) => {
                  drainTimer = setTimeout(
                    resolve,
                    Math.max(0, deadline - Date.now()),
                  );
                }),
              ]);
            } finally {
              if (drainTimer) clearTimeout(drainTimer);
            }
            if (closeError) throw closeError;
          })();
        return closePromise;
      };
      closeCurrent = stop;
      if (tokenIssuer) {
        try {
          issuerServer = serve({
            fetch: tokenIssuer.app.fetch,
            hostname: tokenIssuer.host,
            port: tokenIssuer.port,
            ...(tokenIssuer.tlsOptions
              ? {
                  createServer: createHttpsServer,
                  serverOptions: tokenIssuer.tlsOptions,
                }
              : {}),
          } as Parameters<typeof serve>[0]);
          const listening = issuerServer;
          await new Promise<void>((resolve, reject) => {
            listening.once("listening", resolve);
            listening.once("error", reject);
          });
        } catch (error) {
          await stop();
          throw error;
        }
      }
      const address = server.address();
      if (!address || typeof address === "string") {
        await stop();
        throw new Error("Unexpected server address");
      }
      const issuerAddress = issuerServer?.address();
      return {
        host: address.address,
        port: address.port,
        publicUrl: cfg.publicUrl,
        ...(tokenIssuer && issuerAddress && typeof issuerAddress === "object"
          ? {
              issuer: {
                host: issuerAddress.address,
                port: issuerAddress.port,
                publicUrl: tokenIssuer.settings.publicUrl,
              },
            }
          : {}),
        close: stop,
      };
    },
  };
}
