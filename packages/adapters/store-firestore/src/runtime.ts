import type {
  ActiveStore,
  Clock,
  CreateContext,
  Logger,
} from "@moriyoshi/errtraq-core";
import {
  UNSUPPORTED_PURGE,
  withIdentifierLimits,
  withProjectLifecycle,
} from "@moriyoshi/errtraq-core/store";
import {
  encodeFields,
  type FirestoreClient,
  FirestoreRestClient,
} from "@moriyoshi/errtraq-firestore-rest";
import { create as createDocument, field } from "./base.js";
import { FirestoreSchemaError } from "./errors.js";
import { eventRepository } from "./events.js";
import { issueRepository } from "./issues.js";
import { FirestoreStoreKV } from "./kv.js";
import { purgeLegacyTokens } from "./legacy-tokens.js";
import { metaRepository } from "./meta.js";
import { projectRepository } from "./projects.js";
import { recordEvent, recordEvents } from "./record-event.js";
import { releaseRepository } from "./releases.js";
import { type Config, DATABASE_BINDING } from "./stack.js";
import { statsRepository } from "./stats.js";

export {
  FirestoreAccessDeniedError,
  FirestoreDocumentTooLargeError,
  FirestoreError,
  FirestoreMissingIndexError,
  FirestoreSchemaError,
  FirestoreThrottledError,
  FirestoreUnavailableError,
} from "./errors.js";

/** The schema version this adapter writes and understands. */
export const SCHEMA_VERSION = 1;
const SCHEMA_PATH = "meta/schema";

export interface FirestoreStoreOptions {
  client: FirestoreClient;
  logger?: Logger;
  /** Time source of the durable KV facet's expiry (default: the system clock). */
  clock?: Clock;
}
/**
 * Firestore active store. The layout, transactions and index requirements are documented in
 * GCP_PLAN.md section 3; indexes come from `indexes.ts` through Terraform.
 */
export class FirestoreStore implements ActiveStore {
  readonly capabilities = {
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    // TODO(project-delete slice 2): implement `purge` and declare true.
    projectPurge: false,
    issueStats: true,
    tagFacets: true,
  };
  recordEvent: ActiveStore["recordEvent"];
  recordEvents: ActiveStore["recordEvents"];
  projects: ActiveStore["projects"];
  // TODO(project-delete slice 2): replace with the Firestore ProjectPurgeRepo.
  purge: ActiveStore["purge"] = UNSUPPORTED_PURGE;
  issues: ActiveStore["issues"];
  events: ActiveStore["events"];
  releases: ActiveStore["releases"];
  meta: ActiveStore["meta"];
  stats: NonNullable<ActiveStore["stats"]>;
  /** The durable KV facet: documents `kv/{key}` of the store's database. */
  kv: ActiveStore["kv"];
  constructor(private readonly options: FirestoreStoreOptions) {
    const client = options.client;
    this.recordEvent = recordEvent(client);
    this.recordEvents = recordEvents(client);
    // getAny and listPendingDeletion are added by withProjectLifecycle below.
    this.projects = projectRepository(client) as ActiveStore["projects"];
    this.issues = issueRepository(client);
    this.events = eventRepository(client);
    this.releases = releaseRepository(client);
    this.meta = metaRepository(client);
    this.stats = statsRepository(client);
    this.kv = new FirestoreStoreKV(client, options.clock);
    // biome-ignore lint/correctness/noConstructorReturn: the guard proxy is the store every caller receives
    return withProjectLifecycle(withIdentifierLimits(this));
  }
  get client(): FirestoreClient {
    return this.options.client;
  }
  /**
   * List (or, with `execute`, delete) the inert pre-AUTH-a `tokens/*` documents of one
   * organization and their id markers.
   */
  purgeLegacyTokens(orgId: string, options: { execute: boolean }) {
    return purgeLegacyTokens(this.client, orgId, options);
  }
  async migrate(): Promise<void> {
    await this.client.runTransaction(async (tx) => {
      const doc = await tx.get(SCHEMA_PATH);
      if (!doc) {
        await tx.commit([
          createDocument(
            SCHEMA_PATH,
            encodeFields({ schemaVersion: SCHEMA_VERSION }),
          ),
        ]);
        return;
      }
      if (field(doc, "schemaVersion") !== SCHEMA_VERSION)
        throw new FirestoreSchemaError(
          "Firestore store schema version is not supported by this adapter",
        );
    });
  }
}

/** `host:port` from the standard emulator variable, or an explicit origin. */
export function resolveEndpoint(
  config: Pick<Config, "emulatorEndpoint">,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (config.emulatorEndpoint) return new URL(config.emulatorEndpoint).origin;
  const host = environment.FIRESTORE_EMULATOR_HOST;
  return host ? `http://${host}` : undefined;
}

export function create({
  config,
  bindings,
  environment = {},
  logger,
}: CreateContext<Config>): FirestoreStore {
  const database = bindings[DATABASE_BINDING] ?? config.databaseId;
  if (typeof database !== "string" || !database)
    throw new Error("Missing Firestore database binding");
  const endpoint = resolveEndpoint(config, environment);
  const accessToken = bindings.accessToken;
  // The Cloud Run platform injects the gcp-auth token source as the `accessToken` host binding.
  if (!endpoint && typeof accessToken !== "function")
    throw new Error("Missing Firestore access token source");
  return new FirestoreStore({
    client: new FirestoreRestClient({
      projectId: config.projectId,
      databaseId: database,
      ...(logger
        ? {
            onTransactionAbort: (willRetry) =>
              logger.warn(
                willRetry
                  ? "Firestore transaction retrying"
                  : "Firestore transaction aborted",
                { code: "ABORTED" },
              ),
          }
        : {}),
      ...(endpoint ? { endpoint } : {}),
      ...(typeof accessToken === "function"
        ? { accessToken: accessToken as () => Promise<string> }
        : {}),
      ...(config.requestTimeoutMs
        ? { requestTimeoutMs: config.requestTimeoutMs }
        : {}),
      ...(config.transactionTimeoutMs
        ? { transactionTimeoutMs: config.transactionTimeoutMs }
        : {}),
    }),
    logger,
    ...(typeof bindings.clock === "object" &&
    bindings.clock !== null &&
    "now" in bindings.clock &&
    typeof bindings.clock.now === "function"
      ? { clock: bindings.clock as Clock }
      : {}),
  });
}
