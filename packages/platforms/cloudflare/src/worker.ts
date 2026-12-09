import {
  type ActiveStore,
  type ArchiveStore,
  type BlobStore,
  constructDeployedPlan,
  createLevelLogger,
  type DeployedPlan,
  type FunctionRole,
  ISSUER_CONFIG_ENV,
  type KV,
  type PublicKeyTokenSigner,
  type Queue,
  type SubjectIndexFactory,
  UI_SHELL_ENV,
} from "@moriyoshi/errtraq-core/runtime";
import {
  archiveOrphanGraceFloorMs,
  archiveTimeoutBudgetMs,
  createHandler,
  type QueueBatchLike,
  type ScheduledControllerLike,
  type WorkerHandler,
} from "./app.js";
import { createBootstrapFetch, type MigratableKv } from "./bootstrap.js";
import { deadLetterBindings } from "./dead-letters.js";
import {
  cloudflareApiOptions,
  cloudflareRateLimit,
  cloudflareReleaseOptions,
  resourceBindings,
  stringEnvironment,
  type WorkerEnv,
} from "./env.js";
import { createIssuerFetch } from "./issuer.js";
import { createWorkerSecretSource } from "./secrets.js";
import {
  BOOTSTRAP_TOKEN_ENV,
  INGEST_RATE_LIMIT_ENV,
  LOG_LEVEL_ENV,
} from "./stack.js";

/** What the generated entrypoint hands over: the deployed plan, its modules and the function's roles. */
export interface WorkerDefinition {
  plan: DeployedPlan;
  /** Runtime module specifier to its statically imported namespace. */
  modules: Readonly<Record<string, unknown>>;
  /** Port kind to the selection path of its root adapter. */
  kinds: Readonly<Record<string, string>>;
  roles: readonly FunctionRole[];
  http: readonly FunctionRole[];
  /** `createParquetSubjectIndex`, passed only to a Worker with a consumer, archive or cron role. */
  createSubjectIndex?: SubjectIndexFactory;
  /** Present on the bootstrap Worker only. */
  bootstrap?: {
    stackName: string;
    secretName: string;
    retentionDays?: number;
    maxRetentionDays?: number;
  };
}
/** The module Worker object Cloudflare calls (`export default`). */
export interface WorkerEntry {
  fetch(request: Request, env: WorkerEnv, ctx?: unknown): Promise<Response>;
  queue(batch: QueueBatchLike, env: WorkerEnv, ctx?: unknown): Promise<void>;
  scheduled(
    controller: ScheduledControllerLike,
    env: WorkerEnv,
    ctx?: unknown,
  ): Promise<void>;
}
interface Ready {
  handler: Pick<WorkerHandler, "fetch" | "queue" | "scheduled">;
  close(): Promise<void>;
}
/**
 * Build the Worker's handlers lazily from its first `env`, once per isolate (a failed
 * initialization is retried by the next invocation). No schema is touched here: migrations run
 * only through the bootstrap Worker's authenticated routes, never on a cold start.
 */
export function defineWorker(definition: WorkerDefinition): WorkerEntry {
  let pending: Promise<Ready> | undefined;
  const build = async (env: WorkerEnv): Promise<Ready> => {
    const strings = stringEnvironment(env);
    const logger = createLevelLogger(strings[LOG_LEVEL_ENV], console);
    const secretSource = createWorkerSecretSource(env);
    // One budget for the archive role: the handler's lease and the grace its store may not go under.
    const archiveTimeoutMs = archiveTimeoutBudgetMs({});
    const built = await constructDeployedPlan(
      definition.plan,
      strings,
      async (name) => {
        if (!Object.hasOwn(definition.modules, name))
          throw new Error(`Unknown module ${name}`);
        return definition.modules[name];
      },
      logger,
      secretSource,
      (selection) => ({
        ...resourceBindings(env),
        // The archive store's own orphan grace (snapshot expiry) is raised to the same floor the
        // cron sweep uses (D6), so an upload of an in-flight run is never deleted.
        ...(selection.kind === "archive"
          ? {
              orphanGraceFloorMs: archiveOrphanGraceFloorMs(archiveTimeoutMs),
            }
          : {}),
      }),
    );
    try {
      const adapters = Object.fromEntries(
        Object.entries(definition.kinds).map(([kind, path]) => [
          kind,
          built.instances.get(path),
        ]),
      ) as {
        store?: ActiveStore;
        blob?: BlobStore;
        queue?: Queue;
        kv?: MigratableKv & KV;
        durableKv?: MigratableKv & KV;
        archive?: ArchiveStore;
        signer?: PublicKeyTokenSigner;
      };
      // The issuer Worker holds the signer and nothing else: no store, queue, blob or KV.
      if (definition.roles.includes("issuer")) {
        if (!adapters.signer)
          throw new Error("The issuer Worker needs the signer");
        return {
          handler: {
            fetch: createIssuerFetch({
              signer: adapters.signer,
              config: strings[ISSUER_CONFIG_ENV],
              logger,
            }),
            queue: async () => {
              throw new Error("The issuer Worker has no queue consumer");
            },
            scheduled: async () => {},
          },
          close: () => built.close(),
        };
      }
      if (definition.bootstrap) {
        const durable = adapters.durableKv ?? adapters.store?.kv;
        if (!adapters.store || !durable)
          throw new Error("The bootstrap Worker needs the store and the KV");
        const fetchHandler = createBootstrapFetch({
          stackName: definition.bootstrap.stackName,
          store: adapters.store,
          kv: durable,
          ...(adapters.kv && adapters.kv !== durable
            ? { volatileKv: adapters.kv }
            : {}),
          token: strings[BOOTSTRAP_TOKEN_ENV],
          secretName: definition.bootstrap.secretName,
          ...(definition.bootstrap.retentionDays === undefined
            ? {}
            : { retentionDays: definition.bootstrap.retentionDays }),
          ...(definition.bootstrap.maxRetentionDays === undefined
            ? {}
            : { maxRetentionDays: definition.bootstrap.maxRetentionDays }),
          ...(definition.plan.rateRejection
            ? { rateRejection: definition.plan.rateRejection }
            : {}),
          logger,
        });
        return {
          handler: {
            fetch: fetchHandler,
            queue: async () => {
              throw new Error("The bootstrap Worker has no queue consumer");
            },
            scheduled: async () => {},
          },
          close: () => built.close(),
        };
      }
      return {
        handler: createHandler({
          roles: definition.roles,
          http: definition.http,
          rateRejection: definition.plan.rateRejection,
          rateLimit: cloudflareRateLimit(strings[INGEST_RATE_LIMIT_ENV]),
          adapters,
          deadLetters: deadLetterBindings(env),
          archiveInvocationTimeoutMs: archiveTimeoutMs,
          ...(definition.plan.subjectIndex
            ? {
                subjectIndex: definition.plan.subjectIndex,
                secretSource,
                ...(definition.createSubjectIndex
                  ? { createSubjectIndex: definition.createSubjectIndex }
                  : {}),
              }
            : {}),
          ...(definition.plan.alerts
            ? { alerts: definition.plan.alerts, secretSource }
            : {}),
          ...(definition.plan.archive ? { stackArchive: true } : {}),
          ...(definition.plan.archiveRetentionDays === undefined
            ? {}
            : { archiveRetentionDays: definition.plan.archiveRetentionDays }),
          ...(definition.http.includes("api")
            ? cloudflareApiOptions(strings)
            : {}),
          // The notifier renders issue links with the public API origin too.
          ...(definition.roles.includes("notifier")
            ? (({ publicApiUrl }) => (publicApiUrl ? { publicApiUrl } : {}))(
                cloudflareApiOptions(strings),
              )
            : {}),
          ...(definition.plan.release ? { releaseElsewhere: true } : {}),
          ...(definition.http.includes("release")
            ? cloudflareReleaseOptions(strings)
            : {}),
          ...(definition.http.includes("api") && strings[UI_SHELL_ENV]
            ? { uiShell: strings[UI_SHELL_ENV] }
            : {}),
          logger,
        }),
        close: () => built.close(),
      };
    } catch (error) {
      try {
        await built.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "Handler creation and cleanup failed",
        );
      }
      throw error;
    }
  };
  const ready = (env: WorkerEnv): Promise<Ready> =>
    (pending ??= build(env).catch((error) => {
      pending = undefined;
      throw error;
    }));
  return {
    async fetch(request, env) {
      try {
        return await (await ready(env)).handler.fetch(request);
      } catch (error) {
        // Only the class: a provider message can carry binding details.
        console.error("Initialization failed", {
          reason: error instanceof Error ? error.name : "Error",
        });
        return new Response(null, { status: 503 });
      }
    },
    async queue(batch, env) {
      await (await ready(env)).handler.queue(batch);
    },
    async scheduled(controller, env) {
      await (await ready(env)).handler.scheduled(controller);
    },
  };
}
