import type { z } from "zod";
import type { AlertsStackConfig } from "./alerts.js";
import type { SubjectField } from "./domain.js";
import type { Logger, SecretSource } from "./ports.js";
import type { RateRejectionConfig } from "./rate-rejection.js";
import type { SubjectStorageMode } from "./subject-storage.js";

export type PortKind =
  | "platform"
  | "store"
  | "queue"
  | "blob"
  | "archive"
  | "kv"
  | "catalog"
  | "engine"
  | "signer";
export type FunctionRole =
  | "ingest"
  | "api"
  | "consumer"
  | "record"
  | "cron"
  | "archive"
  | "notifier"
  | "bootstrap"
  | "issuer"
  | "release";
export const FUNCTION_ROLES: readonly FunctionRole[] = [
  "ingest",
  "api",
  "consumer",
  "record",
  "cron",
  "archive",
  "notifier",
  "bootstrap",
  "issuer",
  "release",
];
/**
 * Roles that are never grouped into the shared function. `bootstrap` carries administrative
 * access (migrations, secret creation, the optional database admin secret) that no runtime
 * role may share, and it has no trigger, so a shared function would only widen another role.
 * `archive` (D6) runs the DuckDB archive engine from a container image with its own memory,
 * timeout and `/tmp` sizing, and holds the archive write grants no other role has; sharing it
 * would put a 200 MB native payload on the hot ingest path. `notifier` (M7) is the only role that
 * calls out to operator-chosen hosts and the only one that reads the channel secrets: sharing a
 * function with ingest would give the hot path that egress and those secrets. `issuer` (TI-c) is
 * the only role that may sign tokens: sharing a function would hand the signing grant (or the
 * signing key secret) to every role in it, so a flaw in any API route could mint tokens for any org.
 * `release` (R2a) is the only role that may write bundle blobs, and it has its own origin (CI clients
 * stay outside a sign-in proxy): grouping it with `api` would give the API the blob write grant again
 * and put the upload surface behind the same host.
 */
export const ALWAYS_SPLIT_ROLES: readonly FunctionRole[] = [
  "archive",
  "notifier",
  "bootstrap",
  "issuer",
  "release",
];
/** Defaults of the issuer role: a signature is one KMS call or one local ECDSA operation. */
export const ISSUER_ROLE_DEFAULTS = { timeoutSec: 10 };
/** Defaults of the archive role: the 60% budget batch loop and a DuckDB init need headroom (D6). */
export const ARCHIVE_ROLE_DEFAULTS = { timeoutSec: 300, memoryMb: 1024 };
/**
 * Defaults of the notifier role: a delivery is a few HTTPS calls with a 5 second timeout each, so
 * it needs no archive-sized headroom, but its queue visibility must cover its timeout (M7).
 */
export const NOTIFIER_ROLE_DEFAULTS = { timeoutSec: 30 };
/** Logical topics are part of core's contract; later handlers must not acknowledge unknown topics. */
export const TOPICS = [
  "ingest",
  "archive.project",
  "notifications",
  "record",
] as const;
export type RoutedTopic = (typeof TOPICS)[number];
/** Visibility must cover six consumer timeouts, allowing for retries and delays. */
export const QUEUE_VISIBILITY_FACTOR = 6;
/**
 * `role` hosts the job in a single process (and, without an archive, on a function platform).
 * `archiveRole` is where a function platform with an archive selected hosts it instead (D6): the
 * archive engine and the per-project lease live only on the `archive` role.
 */
export const CRON_JOBS = [
  { name: "staged-recovery", schedule: "*/5 * * * *", role: "cron" },
  { name: "bundle-cleanup", schedule: "*/15 * * * *", role: "cron" },
  {
    name: "archive-planner",
    schedule: "0 * * * *",
    role: "cron",
    archiveRole: "archive",
  },
  {
    name: "retention",
    schedule: "15 * * * *",
    role: "cron",
    archiveRole: "archive",
  },
  {
    name: "erasure-worker",
    schedule: "*/5 * * * *",
    role: "cron",
    archiveRole: "archive",
  },
  {
    name: "project-delete",
    schedule: "*/5 * * * *",
    role: "cron",
    archiveRole: "archive",
  },
] as const satisfies readonly {
  name: string;
  schedule: string;
  role: FunctionRole;
  archiveRole?: FunctionRole;
}[]; // The erasure-worker handler is `ErasureWorker` (erasure.ts); every platform wires it when the stack has a `subjectIndex` section.
/** Cron jobs every function-compute stack schedules; the rest need the archive feature. */
export const FUNCTION_CRON_JOBS: ReadonlySet<string> = new Set([
  "staged-recovery",
  "bundle-cleanup",
]);
/** The role that hosts a cron job: the archive role on a function platform with an archive. */
export function cronJobRole(
  job: (typeof CRON_JOBS)[number],
  split: boolean,
): FunctionRole {
  return split && "archiveRole" in job ? job.archiveRole : job.role;
}
export type CapabilityValue = string | number | boolean;
/** Whether a KV selection keeps its data across restarts, the `kvPersistence` manifest capability. */
export type KvPersistence = "persistent" | "volatile" | "unknown";
/** The manifest capability a KV selection declares to say whether it persists. */
export const KV_PERSISTENCE_CAPABILITY = "kvPersistence";
/** The top-level slots that hold a selection, mapped to the manifest kind each requires. */
export const SLOT_KINDS: Readonly<Record<string, PortKind>> = {
  platform: "platform",
  store: "store",
  queue: "queue",
  blob: "blob",
  archive: "archive",
  kv: "kv",
  durableKv: "kv",
  signer: "signer",
};
/** The manifest kind of a selection path (`durableKv.x` is a child of a `kv`). */
export function slotKind(path: string): PortKind | undefined {
  return Object.hasOwn(SLOT_KINDS, path) ? SLOT_KINDS[path] : undefined;
}
export const ENVIRONMENT_FEATURES = [
  "writable-filesystem",
  "long-lived-process",
  "shared-process-state",
  "aws-credentials",
  /**
   * Credentials delivered by the host without configuration (a metadata server, workload identity).
   * Provider neutral; a platform that provides it says so in its manifest, and GCP platforms use it.
   */
  "ambient-credentials",
  /**
   * Placement in a private network the operator or the stack provides (a VPC): the adapter reaches
   * its service over a private address, so the functions that hold it must run in that network. A
   * platform that provides it names, in `featureConfig`, the config fields that carry the network.
   */
  "vpc",
] as const;
export type EnvironmentFeature = (typeof ENVIRONMENT_FEATURES)[number];
export interface AdapterManifest<C = unknown> {
  id: string;
  kind: PortKind;
  configSchema: z.ZodType<C>;
  capabilities: Record<string, CapabilityValue>;
  runtimes: string[];
  requires: EnvironmentFeature[];
  /** External authorization is supplied by a scoped secret binding. */
  adapterAuthorization?: "secret-binding" | "workload-identity";
  /** Expected port kind for each named nested selection. */
  childKinds?: Record<string, PortKind>;
}
export interface PlatformManifest<C = unknown> extends AdapterManifest<C> {
  kind: "platform";
  runtime: string;
  compute: "function" | "long-lived";
  /** Maximum stack name length accepted by this platform's infrastructure. */
  maxStackNameLength?: number;
  /** Whether resource names on this platform must start with a lowercase letter. */
  stackNameStartsWithLetter?: boolean;
  provides: EnvironmentFeature[];
  authorization: "iam" | "bindings" | "none";
  /** Binding grants carry the whole resource, not individual capabilities. */
  bindingAuthorization?: "presence";
  /**
   * With presence authorization, binding kinds besides `platform` and `secret` that prove a role
   * may use a resource, and that a queue's producer binding may be (Kubernetes: the `env` stream
   * binding of a queue without a credential). Absent means only `platform` and `secret` count,
   * and a queue producer binding must be `platform`, as on Cloudflare.
   */
  presenceBindingKinds?: ("env" | "secret")[];
  /** Platform validates literal physical queue names against this anchored pattern. */
  literalQueueNamePattern?: string;
  /** Secret values can be supplied without embedding them in generated infrastructure. */
  valueSecrets?: "external";
  /**
   * What the platform's `SecretSource` accepts as a secret reference (the erasure suppression
   * secret and peppers in `subjectIndex`): an anchored pattern and a phrase for the message
   * ("a Secrets Manager secret ARN"). Absent means any non-empty string.
   */
  secretReference?: { pattern: string; description: string };
  /** Adapter-owned schema for additional queue trigger settings. */
  queueTriggerExtrasSchema?: z.ZodType<Record<string, unknown>>;
  bindingKinds: Binding["kind"][];
  /** Config reference kinds the platform supplies to runtime; absent means none. */
  configReferenceKinds?: ("env" | "variable")[];
  /**
   * Top-level infrastructure-only config fields may reference variables of the declared type.
   */
  infrastructureConfigReferences?: Record<string, StackVariableType>;
  /**
   * The subset of `infrastructureConfigReferences` fields that may also take a module output
   * (`output(selection, name)`) of the declared type, for example a stack-created network. The
   * output never reaches runtime config; every other field keeps accepting variables only.
   */
  infrastructureOutputReferences?: string[];
  /**
   * Config fields that must be set (a nonempty list, or any reference) when a selection requires
   * the feature, so the stack fails at validation rather than at deploy time. Only features in
   * `provides` can be named.
   */
  featureConfig?: Partial<Record<EnvironmentFeature, string[]>>;
  /** Exact names or prefixes ending in '*'. */
  reservedBindings: string[];
  /**
   * Queue adapter ids with which this platform defaults to grouped recording (`recordMode`); any
   * other queue defaults to direct. Absent means direct for every queue.
   */
  groupedRecordQueues?: string[];
  /**
   * Smallest `dlq.maxReceiveCount` this platform accepts on an enabled queue DLQ, so the consumer
   * can acknowledge a missing claim a few times before redrive. Absent means no floor.
   */
  minQueueDlqAttempts?: number;
  /**
   * The platform delivers config references (`env()`, `variable()` inside adapter config) to each
   * function as `ERRTRAQ_CONFIG_*` environment bindings, resolved at runtime by the deployed plan.
   */
  deliversConfigBindings?: boolean;
  /** The platform delivers `ERRTRAQ_INGEST_RATE_LIMIT` from its config `rateLimit` to the ingest role. */
  deliversIngestRateLimit?: boolean;
  /** False when the platform cannot host the archive tier yet; absent means it can. */
  supportsArchive?: boolean;
  /**
   * A long-lived platform that runs the `archive` role as a workload of its own (function platforms
   * always do): the planner, `retention` and `erasure-worker` jobs and the `archive.project` queue
   * belong to that role, as on Lambda, and the role is added for a stack with an archive.
   */
  dedicatedArchiveRole?: boolean;
  /**
   * The platform's own rules for the stack's archive selection, for what only it knows (for
   * example that its pods have no static credentials). Returns a message, or undefined when the
   * selection is acceptable.
   */
  archiveProblem?: (archive: {
    id: string;
    config: unknown;
    authorization?: AdapterManifest["adapterAuthorization"];
  }) => string | undefined;
  /**
   * The platform's workloads reach cloud resources through the cluster's workload identity, and
   * the grant on the resource is the operator's: a selection that declares `adapterAuthorization:
   * "workload-identity"` needs no IAM policy output here (Kubernetes, K-D6).
   */
  workloadIdentity?: boolean;
  /**
   * True when the platform can run the `notifier` role (consume `notifications`, call out to the
   * channels). Absent means it cannot yet: a stack with an `alerts` section is rejected on such
   * a platform instead of producing notifications nothing delivers. Standalone sets it (M7b), and
   * so do the function platforms (M7d).
   */
  supportsAlerts?: boolean;
  /**
   * Settings validation gives the `archive` role it adds for a stack with an archive, instead of
   * `ARCHIVE_ROLE_DEFAULTS` (memory and timeout, which a Worker does not have).
   */
  archiveRoleSettings?: Record<string, unknown>;
  /**
   * Settings validation gives the `notifier` role it adds for a stack with alerts, instead of
   * `NOTIFIER_ROLE_DEFAULTS` (a timeout, which a Worker does not have: it sets none).
   */
  notifierRoleSettings?: Record<string, unknown>;
  /**
   * True when the platform can run the `issuer` role (an HTTP-exposed function that holds the
   * stack's `signer`). Absent means it cannot: a stack that deploys the role or selects a
   * `signer` is rejected on such a platform instead of silently ignoring it. The function
   * platforms (TI-c) set it; standalone serves the issuer from its own `tokenIssuer` setting.
   */
  supportsIssuer?: boolean;
  /**
   * True when the platform can run the optional `release` role (an HTTP-exposed function serving
   * only the release surface from its own origin, R2a). Absent means it cannot: a stack that
   * deploys the role is rejected on such a platform. Every function platform sets it (R2b).
   */
  supportsRelease?: boolean;
  /**
   * True when the API role of this platform holds no blob write grant, so release uploads (sentry-cli
   * sourcemaps) work only through the `release` role. A stack without that role gets a warning
   * (`stackWarnings`) and its API answers release-surface writes with 503.
   */
  releaseNeedsRole?: boolean;
}
export type FunctionSettings<S extends object = Record<string, unknown>> = {
  memoryMb?: number;
  timeoutSec?: number;
  architecture?: "x86_64" | "arm64";
} & S;
export interface PhysicalFunction<S extends object = Record<string, unknown>> {
  id: string;
  roles: FunctionRole[];
  settings: FunctionSettings<S>;
}
export interface PlatformConfig<S extends object = Record<string, unknown>> {
  roles: FunctionRole[];
  split: FunctionRole[];
  http?: FunctionRole[];
  settings?: Partial<Record<FunctionRole, FunctionSettings<S>>>;
}
/** In-process reference tag; generators must render references, not JSON-serialize them. */
export const REF = Symbol.for("@moriyoshi/errtraq-infra-reference");
export interface OutputRef {
  readonly [REF]: "output";
  readonly selection?: string;
  readonly name: string;
  readonly path?: readonly string[];
}
export interface StackRef {
  readonly [REF]: "stack";
  readonly name: "name" | "region" | "project" | "tags" | "protection";
  readonly provider?: string;
}
export interface EnvRef {
  readonly [REF]: "env";
  readonly name: string;
  readonly phase: "generate" | "runtime";
  readonly defaultValue?: string;
  readonly suffix?: string;
  readonly valueType?: "number";
}
export interface VariableRef {
  readonly [REF]: "variable";
  readonly name: string;
}
/** Internal deployment binding: encode a config reference for delivery as a string. */
export interface ConfigBindingRef {
  readonly [REF]: "config-binding";
  readonly source: EnvRef | VariableRef;
}
/** A location supplied by the M2c builder for a physical function. */
/** Build manifest entry; artifact references render the path, with the remaining fields available to build tooling. */
export interface BuildArtifact {
  path: string;
  handler: string;
  runtime: string;
  contentHash: string;
  /** `image`: the bundle is copied into the stack's container image rather than uploaded as a ZIP. */
  packaging?: "image";
}
export interface ArtifactRef {
  readonly [REF]: "artifact";
  readonly functionId: string;
}
/** Values of the build output that `errtraq infra generate` verified and pins in the root. */
export type BuildValueName = "ui-shell-template-sha256";
export interface BuildValueRef {
  readonly [REF]: "build";
  readonly name: BuildValueName;
}
export type InfraRef =
  | OutputRef
  | StackRef
  | EnvRef
  | VariableRef
  | ArtifactRef
  | BuildValueRef
  | ConfigBindingRef;
function hasTag(value: unknown, tag: InfraRef[typeof REF]): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    REF in value &&
    value[REF] === tag
  );
}
export const isOutputRef = (value: unknown): value is OutputRef =>
  hasTag(value, "output");
export const isStackRef = (value: unknown): value is StackRef =>
  hasTag(value, "stack");
export const isEnvRef = (value: unknown): value is EnvRef =>
  hasTag(value, "env");
export const isVariableRef = (value: unknown): value is VariableRef =>
  hasTag(value, "variable");
export const isArtifactRef = (value: unknown): value is ArtifactRef =>
  hasTag(value, "artifact");
export const isBuildValueRef = (value: unknown): value is BuildValueRef =>
  hasTag(value, "build");
export const isConfigBindingRef = (value: unknown): value is ConfigBindingRef =>
  hasTag(value, "config-binding");
export const configBinding = (
  source: EnvRef | VariableRef,
): ConfigBindingRef => ({ [REF]: "config-binding", source });
export const configReferenceBindingName = (
  source: EnvRef | VariableRef,
): string =>
  `ERRTRAQ_CONFIG_${isVariableRef(source) ? "VAR" : "ENV"}_${source.name}`;
export const isInfraRef = (value: unknown): value is InfraRef =>
  isOutputRef(value) ||
  isStackRef(value) ||
  isEnvRef(value) ||
  isVariableRef(value) ||
  isArtifactRef(value) ||
  isBuildValueRef(value) ||
  isConfigBindingRef(value);
export const artifact = (functionId: string): ArtifactRef => ({
  [REF]: "artifact",
  functionId,
});

/** A build value (see `BuildValueName`), rendered from the verified build by `infra generate`. */
export const buildValue = (name: BuildValueName): BuildValueRef => ({
  [REF]: "build",
  name,
});

export const out = (name: string, ...path: string[]): OutputRef => ({
  [REF]: "output",
  name,
  ...(path.length ? { path } : {}),
});
export const output = (
  selection: string,
  name: string,
  ...path: string[]
): OutputRef => ({
  [REF]: "output",
  selection,
  name,
  ...(path.length ? { path } : {}),
});
/**
 * The `signer` selection's public key set (`{ keys: [...] }`), for the `jwks` of the API's `errtraq`
 * issuer entry: the KMS modules compute it from the key's public half, so the API trusts exactly the
 * key the issuer signs with and a rotation is one more key in the list.
 */
export const signerPublicJwks = (): OutputRef =>
  output("signer", "public_jwks");
export const stackValue = (
  name: StackRef["name"],
  provider?: string,
): StackRef => ({
  [REF]: "stack",
  name,
  ...(provider === undefined ? {} : { provider }),
});
/** Runtime environment lookup; never read from the generator process. */
export const env = (
  name: string,
  options: Pick<EnvRef, "defaultValue" | "suffix" | "valueType"> = {},
): EnvRef => ({
  [REF]: "env",
  name,
  phase: "runtime",
  ...options,
});
export const generationEnv = (name: string): EnvRef => ({
  [REF]: "env",
  name,
  phase: "generate",
});
export const variable = (name: string): VariableRef => ({
  [REF]: "variable",
  name,
});
/** Retain a literal verbatim while telling a Terraform renderer whether it needs escaping. */
export function terraformLiteral(value: string): {
  value: string;
  needsEscaping: boolean;
} {
  return { value, needsEscaping: /[$%]\{/.test(value) };
}
/** Escape Terraform interpolation and directive introducers in a literal string. */
export function escapeTerraformLiteral(value: string): string {
  return value.replace(/[$%]\{/g, (match) => `${match[0]}${match}`);
}
export type StackVariableType =
  | "string"
  | "number"
  | "bool"
  | "string[]"
  | "json";
/** JSON variables are JSON text in Terraform and decoded at each structured use. */
export function terraformVariableType(type: StackVariableType): string {
  return type === "json"
    ? "string"
    : type === "string[]"
      ? "list(string)"
      : type;
}
export type InfraValue =
  | string
  | number
  | boolean
  | null
  | OutputRef
  | StackRef
  | EnvRef
  | VariableRef
  | ArtifactRef
  | BuildValueRef
  | ConfigBindingRef
  | InfraValue[]
  | { [key: string]: InfraValue };
export type OutputType =
  | "string"
  | "string[]"
  | "json"
  | "json-document"
  | "secret-ref"
  | { map: OutputType };
export interface ModuleDescriptor {
  provider: string;
  component: string;
  outputs: Record<string, OutputType>;
  /** Names of module inputs allowed to contain sensitive variables. */
  sensitiveInputs?: string[];
}
export interface Binding {
  name: string;
  kind: "env" | "secret" | "platform";
  purpose: string;
  /** Capabilities that need this binding; omitted means all uses of the purpose. */
  capabilities?: string[];
  /** Capabilities whose narrower scope must be enforced by the platform. */
  requireScopedCapabilities?: string[];
  value: InfraValue;
  platformType?: string;
  /** Defaults to identifier for compatibility; value is supplied externally, not generated. */
  secretDelivery?: "identifier" | "value";
  /**
   * A credential only this role uses (a per-role database user). It is delivered to a function
   * whose roles are exactly `[dedicatedTo]`, and to the `bootstrap` function, which provisions it
   * and holds the shared credential anyway. A function that hosts other roles as well never
   * receives it, because it needs the shared credential.
   */
  dedicatedTo?: FunctionRole;
  /**
   * The shared credential the dedicated ones stand in for. It is withheld from a function that
   * receives a binding of the same selection and purpose with `dedicatedTo` equal to that
   * function's one role, so a pod that has its own credential does not also hold the shared one.
   */
  withheldWhenDedicated?: boolean;
  /**
   * Roles that must not receive this binding because the platform gives them that access another
   * way (a workload identity instead of a static credential). A function that hosts one of these
   * roles never receives it; the host supplies the replacement at construction.
   */
  withheldFrom?: FunctionRole[];
  /**
   * The adapter reads this binding under `name` from the bindings it is created with. When a stack
   * fills both KV slots with adapters that deliver the same `name`, the stack delivers the
   * `durableKv` selection's slot-scoped bindings under a scoped name (`ERRTRAQ_KV_REDIS_HOST`
   * becomes `ERRTRAQ_DURABLE_KV_REDIS_HOST`) and records the name the adapter reads in
   * `adapterName`. A binding that is not slot-scoped makes that collision a validation error.
   */
  slotScoped?: boolean;
  /**
   * Set by the stack, never by an adapter: the key the adapter reads this binding under when the
   * delivered `name` was scoped to the slot.
   */
  adapterName?: string;
}
export interface DerivedGrant {
  functionId: string;
  selection: string;
  capability: string;
  purpose: string;
  policyOutput?: OutputRef;
  enforcement?: "whole-binding";
}
export interface ScopedBinding {
  functionId: string;
  selection: string;
  binding: Binding;
}
export interface SecretReadRequirement {
  functionId: string;
  selection: string;
  bindingName: string;
  identifier: InfraValue;
}
export interface TopicRoute {
  physical: string;
  producerBinding?: string;
  grouping?: "none" | "per-key-serial";
}
export interface TopicMapping {
  mode: "shared" | "per-topic";
  routes: Record<Exclude<RoutedTopic, "record">, TopicRoute> &
    Partial<Record<"record", TopicRoute>>;
  settings?: Record<string, QueueTriggerSettings>;
}
/** Build all required routes without asserting that dynamically generated keys are complete. */
export function mapTopicRoutes(
  route: (topic: RoutedTopic) => TopicRoute,
  options: { record?: boolean } = {},
): TopicMapping["routes"] {
  return {
    ingest: route("ingest"),
    "archive.project": route("archive.project"),
    notifications: route("notifications"),
    ...(options.record ? { record: route("record") } : {}),
  };
}
export interface QueueTriggerSettings {
  batchSize?: number;
  maxConcurrency?: number;
  /** Visibility timeout (SQS) or push ack deadline (Pub/Sub): the same setting under both names. */
  visibilityTimeoutSec?: number;
  /** Redelivery backoff of a push queue; absent where the queue has no such policy. */
  retryBackoffSec?: { min: number; max: number };
  dlq?: { enabled: boolean; maxReceiveCount?: number };
  extras?: Record<string, unknown>;
}
export interface DeploymentFunction<S extends object = Record<string, unknown>>
  extends PhysicalFunction<S> {
  artifact: ArtifactRef;
  http: FunctionRole[];
  envBindings: ScopedBinding[];
  secretBindings: ScopedBinding[];
  platformBindings: ScopedBinding[];
  policies: DerivedGrant[];
  secretReads: SecretReadRequirement[];
  /**
   * The environment features required by the selections this function holds a grant or binding
   * of (their manifests' `requires`), sorted and distinct. A platform uses it to place only the
   * functions that need a feature, for example `vpc`.
   */
  requiredFeatures?: EnvironmentFeature[];
  /** Grants delivered by a whole-resource binding, including widened access. */
  bindingGrants?: DerivedGrant[];
}
export type DeploymentTrigger =
  | {
      kind: "queue";
      functionId: string;
      physical: string;
      resource: InfraValue;
      /** Environment binding carrying the runtime event-source identifier. */
      eventSourceBinding?: string;
      topics: RoutedTopic[];
      settings: QueueTriggerSettings;
    }
  | { kind: "cron"; functionId: string; name: string; schedule: string };
export interface DeploymentView<S extends object = Record<string, unknown>> {
  functions: DeploymentFunction<S>[];
  triggers: DeploymentTrigger[];
}
export interface InfraDescriptor<
  C,
  S extends object = Record<string, unknown>,
> {
  module: ModuleDescriptor;
  inputs(config: C, deployment: DeploymentView<S>): Record<string, InfraValue>;
  bindings: Binding[];
  /** A null policy means the capability needs no IAM policy on this adapter. */
  capabilities: Record<string, Record<string, OutputRef | null>>;
  /**
   * A policy output that replaces the capability's own for a function that hosts exactly that one
   * role (a per-role database user whose connect grant names that user alone). A function that
   * hosts several roles, or the bootstrap function, keeps the capability's policy (the shared
   * user). Only a non-null capability policy is replaced.
   */
  rolePolicies?: Partial<Record<FunctionRole, OutputRef>>;
  /**
   * The capabilities a per-role identity (the `rolePolicies` one) holds on this selection, with
   * what each implies already expanded (a KV `write` user can also read). Validation rejects a
   * stack whose requirement rows give a function that hosts exactly that role a capability the
   * list lacks, instead of letting the server refuse the command at runtime.
   */
  roleCapabilities?: Partial<Record<FunctionRole, string[]>>;
  resources: Record<string, InfraValue>;
  topics?: TopicMapping;
}
export interface CreateContext<
  C = unknown,
  B = Record<string, unknown>,
  D = Record<string, unknown>,
> {
  config: C;
  bindings: B;
  dependencies: D;
  recordMode?: "direct" | "grouped";
  rateRejection?: RateRejectionConfig;
  /** Supplied only to a platform: the stack's subject index configuration. */
  subjectIndex?: SubjectIndexStackConfig;
  /** Supplied only to a platform: the stack's alert channels (secret references, never URLs). */
  alerts?: AlertsStackConfig;
  /** Runtime environment supplied by the host; the adapter may read refreshed credentials lazily. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Resolve secret identifiers only when an adapter needs the secret bytes. */
  secretSource?: SecretSource;
  logger?: Logger;
  cronJobs?: readonly string[];
  /**
   * Supplied only to a store: the stack selects an archive. It decides which role hosts the
   * erasure worker and the retention sweep, and so which tables a per-role database user needs.
   */
  archive?: boolean;
  /**
   * Supplied only to a store: the stack deploys the `release` role. The API's database user then
   * keeps SELECT on the release and bundle tables and nothing more (R2a).
   */
  release?: boolean;
  /** Supplied only to a platform: the stack-wide archive retention bound (days). */
  archiveRetentionDays?: number;
  /** Supplied only to a queue adapter. */
  topics?: Partial<Record<RoutedTopic, TopicRoute>>;
  /** Push event-source identifier to physical queue and the topics it carries. */
  queueConsumers?: readonly {
    eventSource: unknown;
    physical: string;
    topics: readonly RoutedTopic[];
  }[];
}
/** An adapter may release resources when construction fails or the process stops. */
export interface ConstructedAdapter {
  close?(): void | Promise<void>;
}
export interface Adapter<C, B, T> {
  manifest: AdapterManifest<C>;
  create(
    context: CreateContext<C, B>,
  ): (T & ConstructedAdapter) | Promise<T & ConstructedAdapter>;
  infra: InfraDescriptor<C>;
}
export interface AdapterSelection<C = unknown> {
  manifest: AdapterManifest;
  infra: InfraDescriptor<C>;
  runtimeModule: string;
  /** Provider entry override; module.provider still identifies the module family. */
  provider?: string;
  config: unknown;
  dependsOn?: Record<string, string>;
  children?: Record<string, AdapterSelection>;
  existing?: Record<string, InfraValue>;
}
export interface PlatformSelection extends AdapterSelection {
  manifest: PlatformManifest;
}
/**
 * Erasure by subject (M4k2). Declared once per stack, not per project: the peppers are
 * deployment secrets (the digest is already domain-separated by project, field and version), and a
 * per-project field would touch every store's schema. Absent, erasure by `userId`, `email`,
 * `username` or `ipAddress` is unavailable (selectors by event id still work) and no identity
 * data is reduced.
 */
export interface SubjectIndexStackConfig {
  /** `SecretSource` identifier of the secret that salts the suppression keys and audit hashes. */
  suppressionSecretId: string;
  /** Every pepper whose keys must stay findable; the secret itself lives in the secret store. */
  peppers: { id: string; secretId: string }[];
  /** The pepper id new data is indexed under; one of `peppers`. */
  writePepper: string;
  /**
   * Per field: `index` `hmac` (default) or `none`; `storage` `raw` (default), `reduced` or `drop`.
   * `reduced` needs `hmac`. None of them scrubs nested payloads, overflow blobs or envelopes.
   */
  fields?: Partial<
    Record<
      SubjectField,
      { index?: "hmac" | "none"; storage?: SubjectStorageMode }
    >
  >;
  /** Days an index day is kept beyond a project's hot retention before it expires (default 1). */
  expiryMarginDays?: number;
}
export interface StackConfig {
  name: string;
  /** Production protection is the default; disposable permits resource teardown. */
  protection?: "production" | "disposable";
  /** Defaults to grouped when the platform lists the selected queue in `groupedRecordQueues`, else direct. */
  recordMode?: "direct" | "grouped";
  /**
   * Bound on the total life of an archived event in days, counted from `receivedAt`; each project's
   * `retentionDays` is the hot-tier age and must be smaller (D12). Absent keeps archived events
   * forever. Requires an archive.
   */
  archiveRetentionDays?: number;
  /** Stack-wide fixed-window limits; unset limits are disabled. */
  rateRejection?: RateRejectionConfig;
  /** Subject index, reducer and storage modes; see `SubjectIndexStackConfig`. */
  subjectIndex?: SubjectIndexStackConfig;
  /**
   * Alert channels (M7a): the destinations rules may name, as secret references only. Present
   * means the `notifications` topic is active and the `notifier` role exists.
   */
  alerts?: AlertsStackConfig;
  outputs?: Record<string, OutputRef>;
  providers?: Record<
    string,
    {
      source: string;
      version: string;
      region?: string;
      /** The cloud project (GCP); required by `hashicorp/google`. */
      project?: string;
      tags?: Record<string, string>;
    }
  >;
  backend?: { type: string; config: Record<string, InfraValue> };
  variables?: Record<
    string,
    {
      type: StackVariableType;
      sensitive: boolean;
      /** Non-sensitive default; JSON values are native objects or arrays. */
      default?: InfraValue;
    }
  >;
  platform: PlatformSelection;
  store: AdapterSelection;
  queue: AdapterSelection;
  blob: AdapterSelection;
  archive?: AdapterSelection;
  kv: AdapterSelection;
  /**
   * The durable KV group (KV_MANAGED_PLAN section 16): the erasure suppression list and drain
   * markers and the project id counter. Absent means the durable group uses `kv`. It is a KV
   * selection (manifest kind `kv`) under the slot name `durableKv`.
   */
  durableKv?: AdapterSelection;
  /**
   * The token signer (TI-c): `signer-secret`, `signer-aws-kms` or `signer-gcp-kms`. Present exactly
   * when the platform deploys the `issuer` role; only that role receives its grant or secret.
   */
  signer?: AdapterSelection;
  features?: { notifications?: boolean };
  requirements?: Record<string, Record<string, CapabilityValue>>;
}
export interface StackValidationIssue {
  path: string;
  message: string;
}
