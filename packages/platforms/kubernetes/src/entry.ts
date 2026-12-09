import { utimes, writeFile } from "node:fs/promises";
import {
  type ActiveStore,
  type ArchiveStore,
  type BlobStore,
  constructDeployedPlan,
  createLevelLogger,
  type DeployedModuleLoader,
  type DeployedPlan,
  durableKvOf,
  errorFields,
  type FunctionRole,
  type KV,
  type Logger,
  type PublicKeyTokenSigner,
  type Queue,
  type SubjectIndexFactory,
} from "@moriyoshi/errtraq-core/runtime";
import { createRoleRuntime, type RoleRuntime } from "./app.js";
import { runBootstrapJob } from "./bootstrap.js";
import {
  healthPort,
  kubernetesApiOptions,
  kubernetesRateLimit,
  listenPort,
} from "./env.js";
import { createArchiveCredentials } from "./identity.js";
import type { IssuerHandlerOptions } from "./issuer-handler.js";
import { issuerTls, issuerTlsFromEnvironment } from "./issuer-tls.js";
import { createEnvSecretSource } from "./secrets.js";
import { createServer } from "./server.js";
import {
  BOOTSTRAP_FLAG,
  HEALTH_ROUTE,
  HEARTBEAT_FILE,
  HOST_ENV,
  INGEST_RATE_LIMIT_ENV,
  ISSUER_CONFIG_ENV,
  JOB_FLAG,
  LOG_LEVEL_ENV,
  READY_ROUTE,
} from "./stack.js";

export interface RoleEntryOptions {
  stackName: string;
  plan: DeployedPlan;
  /** Static imports of the adapter modules, keyed by their runtime module specifier. */
  modules: Readonly<Record<string, unknown>>;
  /** Port kind to the construction path of its selection. */
  kinds: Readonly<Record<string, string>>;
  roles: readonly FunctionRole[];
  http: readonly FunctionRole[];
  /**
   * `create` of `@moriyoshi/errtraq-archive-iceberg/duckdb`, imported statically by the entry of
   * a workload that runs from the archive image (the `archive` role and the API of a stack with
   * an archive); absent everywhere else, which keeps the DuckDB binding out of the other bundles.
   */
  archiveEngine?: unknown;
  /** Replaced by tests: the credential sources of the archive workload (fake STS and agent). */
  archiveCredentialSources?: Parameters<
    typeof createArchiveCredentials
  >[0]["sources"];
  /** The worker timeout; sizes the erasure worker's budget. */
  timeoutMs?: number;
  createSubjectIndex?: SubjectIndexFactory;
  /** Retention policy of a bootstrapped project (see `bootstrapRetentionPolicy`). */
  bootstrapPolicy?: { retentionDays?: number; maxRetentionDays?: number };
  argv?: readonly string[];
  environment?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  /** Replaced by tests; the default listens on the pod network. */
  heartbeatFile?: string;
  /** Replaced by tests; the default is `process.exit`. */
  exit?: (code: number) => void;
}

export type EntryMode =
  | { kind: "serve" }
  | { kind: "job"; name: string }
  | { kind: "bootstrap" };
/** `--job <name>` runs one cron job and exits; `--bootstrap` runs the hook; otherwise serve. */
export function parseEntryMode(argv: readonly string[]): EntryMode {
  const job = argv.indexOf(JOB_FLAG);
  if (job >= 0) {
    const name = argv[job + 1];
    if (!name || !/^[a-z][a-z0-9-]{0,62}$/.test(name))
      throw new Error(`${JOB_FLAG} needs a job name`);
    if (argv.includes(BOOTSTRAP_FLAG))
      throw new Error(`${JOB_FLAG} and ${BOOTSTRAP_FLAG} are exclusive`);
    return { kind: "job", name };
  }
  if (argv.includes(BOOTSTRAP_FLAG)) return { kind: "bootstrap" };
  const extra = argv.filter((item) => item.startsWith("-"));
  if (extra.length) throw new Error(`Unknown argument ${extra[0]}`);
  return { kind: "serve" };
}

interface Built {
  adapters: {
    store?: ActiveStore;
    blob?: BlobStore;
    queue?: Queue;
    kv?: KV;
    durableKv?: KV;
    signer?: PublicKeyTokenSigner;
    archive?: ArchiveStore;
  };
  runtime(
    issuerPeerCertificate?: NonNullable<
      IssuerHandlerOptions["peerCertificate"]
    >,
  ): Promise<RoleRuntime>;
  close(): Promise<void>;
}
async function build(
  options: RoleEntryOptions,
  environment: Readonly<Record<string, string | undefined>>,
  logger: Logger,
): Promise<Built> {
  const secretSource = createEnvSecretSource(environment);
  const loader: DeployedModuleLoader = async (name) => {
    if (!Object.hasOwn(options.modules, name))
      throw new Error(`Unknown module ${name}`);
    return options.modules[name];
  };
  // K-D6: the archive workloads (and the API's federated reads) get the DuckDB engine and the
  // pod's workload identity from the host; the blob store of the archive role reads the bucket
  // with the same identity because the platform withholds the key pair from it.
  const archiveHost =
    options.archiveEngine !== undefined &&
    options.plan.selections.some((item) => item.id === "archive-iceberg");
  const credentials = archiveHost
    ? createArchiveCredentials({
        plan: options.plan,
        environment,
        ...(options.archiveCredentialSources
          ? { sources: options.archiveCredentialSources }
          : {}),
      })
    : undefined;
  const built = await constructDeployedPlan(
    options.plan,
    environment,
    loader,
    logger,
    secretSource,
    (selection) =>
      credentials && selection.id === "archive-iceberg"
        ? {
            createEngine: options.archiveEngine,
            awsCredentials: credentials,
          }
        : credentials &&
            selection.kind === "blob" &&
            options.roles.includes("archive")
          ? { awsCredentials: credentials }
          : {},
  );
  const adapters = Object.fromEntries(
    Object.entries(options.kinds).map(([kind, path]) => [
      kind,
      built.instances.get(path),
    ]),
  ) as Built["adapters"];
  return {
    adapters,
    close: () => built.close(),
    async runtime(issuerPeerCertificate) {
      if (options.roles.includes("issuer")) {
        if (!adapters.signer) throw new Error("The issuer needs its signer");
        return createRoleRuntime({
          roles: options.roles,
          http: options.http,
          adapters: {},
          issuer: {
            signer: adapters.signer,
            config: environment[ISSUER_CONFIG_ENV],
            ...(issuerPeerCertificate
              ? { peerCertificate: issuerPeerCertificate }
              : {}),
          },
          logger,
        });
      }
      const api =
        options.http.includes("api") ||
        options.http.includes("release") ||
        options.roles.includes("notifier");
      return createRoleRuntime({
        roles: options.roles,
        http: options.http,
        recordMode: options.plan.recordMode,
        rateRejection: options.plan.rateRejection,
        rateLimit: kubernetesRateLimit(environment[INGEST_RATE_LIMIT_ENV]),
        adapters,
        stackArchive: options.plan.archive === true,
        ...(options.plan.archiveRetentionDays === undefined
          ? {}
          : { archiveRetentionDays: options.plan.archiveRetentionDays }),
        subjectIndex: options.plan.subjectIndex,
        alerts: options.plan.alerts,
        secretSource,
        ...(options.createSubjectIndex
          ? { createSubjectIndex: options.createSubjectIndex }
          : {}),
        ...(options.timeoutMs === undefined
          ? {}
          : { invocationTimeoutMs: options.timeoutMs }),
        logger,
        ...(api ? await kubernetesApiOptions(environment) : {}),
        // R2b: with the role deployed, the API workload refuses release-surface writes (it holds
        // no bundle blob write grant where the platform enforces one).
        ...(options.http.includes("api") && options.plan.release === true
          ? { releaseElsewhere: true }
          : {}),
      });
    },
  };
}

/**
 * The generated entry of one workload: `node /app/<function id>/index.mjs [--job <name> |
 * --bootstrap]`. Serving starts the probe listener first (`/health` always, `/ready` once the
 * adapters answer), then the public HTTP application and the pull loop the roles call for.
 */
export async function runRole(options: RoleEntryOptions): Promise<void> {
  const environment = options.environment ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const logger =
    options.logger ?? createLevelLogger(environment[LOG_LEVEL_ENV], console);
  let mode: EntryMode;
  try {
    mode = parseEntryMode(argv);
  } catch (error) {
    logger.error("Invalid arguments", {
      reason: error instanceof Error ? error.message : "unknown",
    });
    exit(64);
    return;
  }
  if (mode.kind !== "serve") {
    let built: Built | undefined;
    let ok = false;
    try {
      built = await build(options, environment, logger);
      if (mode.kind === "job") {
        await (await built.runtime()).runJob(mode.name);
        ok = true;
      } else {
        const { store } = built.adapters;
        const kv = durableKvOf(built.adapters);
        if (!store || !kv) throw new Error("Bootstrap adapters are missing");
        ok = await runBootstrapJob({
          stackName: options.stackName,
          store,
          kv,
          environment,
          ...options.bootstrapPolicy,
          rateRejection: options.plan.rateRejection,
          logger,
        });
      }
    } catch (error) {
      // Names only: provider messages can carry connection details.
      logger.error(mode.kind === "job" ? "Job failed" : "Bootstrap failed", {
        ...(mode.kind === "job" ? { job: mode.name } : {}),
        ...errorFields(error),
      });
    }
    try {
      await built?.close();
    } catch {
      ok = false;
    }
    exit(ok ? 0 : 1);
    return;
  }
  await serve(options, environment, logger, exit);
}

async function serve(
  options: RoleEntryOptions,
  environment: Readonly<Record<string, string | undefined>>,
  logger: Logger,
  exit: (code: number) => void,
): Promise<void> {
  const heartbeat = options.heartbeatFile ?? HEARTBEAT_FILE;
  let runtime: RoleRuntime | undefined;
  const health = createServer(
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === HEALTH_ROUTE) return Response.json({ status: "ok" });
      if (path === READY_ROUTE)
        return (await runtime?.ready())
          ? Response.json({ status: "ready" })
          : Response.json({ status: "unavailable" }, { status: 503 });
      return new Response(null, { status: 404 });
    },
    { port: healthPort(environment), hostname: environment[HOST_ENV] },
  );
  let built: Built | undefined;
  let pub: ReturnType<typeof createServer> | undefined;
  const abort = new AbortController();
  let beat: ReturnType<typeof setInterval> | undefined;
  let pulling: Promise<void> = Promise.resolve();
  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    abort.abort();
    clearInterval(beat);
    let status = code;
    try {
      await pub?.close();
      await pulling;
      await built?.close();
      await health.close();
    } catch {
      status = status || 1;
    }
    exit(status);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => void stop(0));
  try {
    built = await build(options, environment, logger);
    // The issuer terminates TLS itself when the chart mounted a certificate (design section 4.4.1):
    // the verified client certificate then comes from the socket, never from a header.
    const tlsConfig = options.roles.includes("issuer")
      ? issuerTlsFromEnvironment(environment)
      : undefined;
    const tls = tlsConfig
      ? await issuerTls(tlsConfig, {
          onReloaded: () => logger.info("Issuer TLS files reloaded"),
          onReloadError: (error) =>
            logger.warn(
              "Issuer TLS reload failed; keeping the previous files",
              {
                ...errorFields(error),
              },
            ),
        })
      : undefined;
    runtime = await built.runtime(tls?.peerCertificate);
    // The Iceberg table is created once, idempotently, by the one workload that writes it; the
    // API and the jobs only read or append to a table that exists.
    const archive = built.adapters.archive as
      | { ensureTable?: () => Promise<{ created: boolean }> }
      | undefined;
    if (options.roles.includes("archive") && archive?.ensureTable) {
      const { created } = await archive.ensureTable();
      logger.info(created ? "Archive table created" : "Archive table exists");
    }
    if (runtime.fetch) {
      const fetchHandler = runtime.fetch;
      pub = createServer((request, env) => fetchHandler(request, env), {
        port: listenPort(environment),
        hostname: environment[HOST_ENV],
        ...(tls ? { tls: tls.tls } : {}),
      });
    }
    if (runtime.pull) {
      // The exec liveness probe reads this file's age: it proves the event loop still turns.
      await writeFile(heartbeat, "");
      beat = setInterval(() => {
        const now = new Date();
        void utimes(heartbeat, now, now).catch(() => undefined);
      }, 10_000);
      pulling = runtime.pull(abort.signal).catch(async (error) => {
        logger.error("Pull loop failed", errorFields(error));
        await stop(1);
      });
    }
    logger.info("Listening", {
      http: pub?.port ?? null,
      health: health.port,
      pull: runtime.pull !== undefined,
    });
  } catch (error) {
    logger.error("Initialization failed", errorFields(error));
    // Exit so the kubelet restarts the pod with backoff; `/ready` was never true.
    await stop(1);
  }
}
