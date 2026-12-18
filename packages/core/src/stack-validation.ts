function ownValue<T>(
  record: Record<string, T> | undefined,
  key: string,
): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
/** Whether a binding proves a role's use of a resource on a presence-authorized platform. */
function provesPresence(platform: PlatformManifest, binding: Binding): boolean {
  return (
    binding.kind === "platform" ||
    binding.kind === "secret" ||
    (platform.presenceBindingKinds?.includes(binding.kind as "env") ?? false)
  );
}
function literalQueueName(
  value: unknown,
  pattern: string | undefined,
): boolean {
  if (typeof value !== "string" || !pattern) return false;
  try {
    return new RegExp(pattern).exec(value)?.[0] === value;
  } catch {
    return false;
  }
}

import {
  type AdapterSelection,
  ALWAYS_SPLIT_ROLES,
  ARCHIVE_ROLE_DEFAULTS,
  artifact,
  type Binding,
  CRON_JOBS,
  configBinding,
  configReferenceBindingName,
  cronJobRole,
  type DeploymentTrigger,
  type DeploymentView,
  type DerivedGrant,
  FUNCTION_CRON_JOBS,
  FUNCTION_ROLES,
  type FunctionRole,
  type FunctionSettings,
  type InfraValue,
  isArtifactRef,
  isBuildValueRef,
  isConfigBindingRef,
  isEnvRef,
  isInfraRef,
  isOutputRef,
  isStackRef,
  isVariableRef,
  type KvPersistence,
  NOTIFIER_ROLE_DEFAULTS,
  type OutputType,
  output,
  type PhysicalFunction,
  type PlatformConfig,
  type PlatformManifest,
  QUEUE_VISIBILITY_FACTOR,
  REF,
  type RoutedTopic,
  type ScopedBinding,
  type SecretReadRequirement,
  type StackConfig,
  type StackValidationIssue,
  slotKind,
  TOPICS,
} from "./stack-model.js";
import {
  ARCHIVE_OVERFLOW_PURPOSE,
  BUNDLE_CLEANUP_CAPABILITY,
  CRON_BLOB_PURPOSE,
  dedicatesArchiveRole,
  PORT_REQUIREMENTS,
  PROJECT_PURGE_CAPABILITY,
  QUEUE_CAPABILITIES,
  type RequirementFeature,
  SUBJECT_INDEX_PURPOSE,
  SUBJECT_SECRET_ROLES,
  TOPIC_ROUTES,
  topicRoute,
} from "./stack-requirements.js";
import {
  platformConfigSchema,
  platformSchema,
  requiredCapabilities,
  rootSchema,
} from "./stack-schema.js";

/** Fields a Terraform provider block cannot do without, by provider source. */
const REQUIRED_PROVIDER_FIELDS: Record<
  string,
  readonly ("region" | "project")[]
> = { "hashicorp/aws": ["region"], "hashicorp/google": ["region", "project"] };
const PROVIDER_LABELS: Record<string, string> = {
  "hashicorp/aws": "AWS",
  "hashicorp/google": "Google",
};
function outputTypeAt(
  type: OutputType | undefined,
  path: readonly string[] = [],
): OutputType | undefined {
  for (const _key of path) {
    if (!type || typeof type !== "object") return undefined;
    type = type.map;
  }
  return type;
}
/** Limit nested user data before recursive Zod or infrastructure-value validation. */
export const MAX_STACK_DEPTH = 128;
function excessiveDepth(value: unknown, base: string): string | undefined {
  const work: { value: unknown; depth: number; path: string }[] = [
    { value, depth: 0, path: base },
  ];
  const visited = new WeakMap<object, number>();
  while (work.length) {
    const item = work.pop();
    if (!item?.value || typeof item.value !== "object") continue;
    const prototype = Object.getPrototypeOf(item.value);
    if (
      !Array.isArray(item.value) &&
      prototype !== Object.prototype &&
      prototype !== null
    )
      continue;
    if (item.depth > MAX_STACK_DEPTH) return item.path;
    if ((visited.get(item.value) ?? -1) >= item.depth) continue;
    visited.set(item.value, item.depth);
    for (const key of Object.keys(item.value)) {
      const descriptor = Object.getOwnPropertyDescriptor(item.value, key);
      if (descriptor && "value" in descriptor)
        work.push({
          value: descriptor.value,
          depth: item.depth + 1,
          path: item.path ? `${item.path}.${key}` : key,
        });
    }
  }
  return undefined;
}
/** The name a `slotScoped` binding of the `durableKv` slot is delivered under on a collision. */
export function durableBindingName(name: string): string {
  return name.startsWith("ERRTRAQ_")
    ? `ERRTRAQ_DURABLE_${name.slice("ERRTRAQ_".length)}`
    : `DURABLE_${name}`;
}
/** Terraform's module address derived from a qualified selection path. */
export function moduleName(path: string): string {
  // Only the `durableKv` slot is camelCase; it is snake-cased so no existing module is renamed.
  const [head = "", ...rest] = path.split(".");
  return [head === "durableKv" ? "durable_kv" : head, ...rest].join("_");
}

/**
 * The store declares the `bundle-cleanup` capability, so cron needs no generic grant for that job.
 * An existing resource keeps the generic grants until the operator supplies the new policy
 * document too (`existing.policies["bundle-cleanup"].primary`): a stack written before the
 * capability existed keeps validating.
 */
function cronStoreScoped(stack: StackConfig): boolean {
  return storeCapabilityScoped(stack, BUNDLE_CLEANUP_CAPABILITY);
}
/** The store declares the capability and, for an existing store, its policy set names it. */
function storeCapabilityScoped(
  stack: StackConfig,
  capability: string,
): boolean {
  if (!Object.hasOwn(stack.store.infra.capabilities, capability)) return false;
  if (stack.store.existing === undefined) return true;
  let node: unknown = stack.store.existing;
  for (const key of ["policies", capability, "primary"]) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key))
      return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}
/**
 * Whether the durable KV group is only reachable from inside a VPC that the platform attaches
 * selectively: its selection (`durableKv`, else the store) requires `vpc` and the platform config
 * says `vpcAttach: "required"` (only the functions holding such a selection join the VPC; with the
 * default `all` every function is in it already).
 */
function durableKvJoinsVpc(stack: StackConfig): boolean {
  const selection = stack.durableKv ?? stack.store;
  const attach = ownValue(
    (stack.platform.config ?? {}) as Record<string, unknown>,
    "vpcAttach",
  );
  return selection.manifest.requires.includes("vpc") && attach === "required";
}
/**
 * `alerts-last-fired`: the notifier writes (and the API reads) the last-fired time of a rule in the
 * durable KV group. With `alerts.lastTriggered: "when-reachable"` (the default) the rows are left
 * out where granting them would put the notifier in a VPC, so it keeps its internet egress and the
 * rules API shows `lastTriggered: null`; `always` keeps them and the notifier joins the VPC.
 */
/** The `alerts` section as the runtime plan carries it: `lastFired: false` when the grants are left out. */
export function planAlerts(
  alerts: NonNullable<StackConfig["alerts"]>,
  stack: StackConfig,
): NonNullable<StackConfig["alerts"]> {
  return alertLastFiredEnabled(stack)
    ? alerts
    : { ...alerts, lastFired: false };
}
export function alertLastFiredEnabled(stack: StackConfig): boolean {
  if (!stack.alerts) return false;
  return (
    (stack.alerts.lastTriggered ?? "when-reachable") === "always" ||
    !durableKvJoinsVpc(stack)
  );
}
function featureEnabled(
  stack: StackConfig,
  feature?: RequirementFeature,
  milestone?: "M3" | "M4" | "M7",
): boolean {
  if (
    feature === "project-delete-subject-cron" ||
    feature === "project-delete-subject-archive"
  ) {
    return (
      Object.hasOwn(stack.blob.infra.resources, SUBJECT_INDEX_PURPOSE) &&
      // An existing bucket with one static key pair has no separate purpose binding: its
      // primary credential (or the archive workload identity) already covers the bucket.
      stack.blob.manifest.adapterAuthorization !== "secret-binding" &&
      (feature === "project-delete-subject-archive"
        ? !!stack.archive
        : !stack.archive && stack.platform.manifest.compute === "function")
    );
  }
  return (
    (feature === undefined && milestone === undefined) ||
    // Only a store that declares an `admin` capability (a database administrator secret
    // delivered to the bootstrap role) has anything to grant for it.
    (feature === "store-admin"
      ? Object.hasOwn(stack.store.infra.capabilities, "admin")
      : feature === "alerts-last-fired"
        ? alertLastFiredEnabled(stack)
        : feature === "erasure"
          ? !!stack.subjectIndex
          : feature === "erasure-direct"
            ? !!stack.subjectIndex &&
              (stack.recordMode ?? "direct") === "direct"
            : feature === "erasure-cron"
              ? // Only a function platform splits roles; the single process hosts the worker itself.
                !!stack.subjectIndex &&
                !stack.archive &&
                stack.platform.manifest.compute === "function"
              : feature === "retention-cron"
                ? // The cron role sweeps retention itself when no archive owns it.
                  !stack.archive &&
                  stack.platform.manifest.compute === "function"
                : feature === "archive-overflow-purpose" ||
                    feature === "archive-overflow-shared"
                  ? // The archive worker's manifests: a scoped purpose where the adapter declares one.
                    !!stack.archive &&
                    Object.hasOwn(
                      stack.blob.infra.resources,
                      ARCHIVE_OVERFLOW_PURPOSE,
                    ) ===
                      (feature === "archive-overflow-purpose")
                  : feature === "cron-blob-purpose" ||
                      feature === "cron-blob-shared"
                    ? // An adapter that can scope a grant to `cron/` declares the purpose.
                      Object.hasOwn(
                        stack.blob.infra.resources,
                        CRON_BLOB_PURPOSE,
                      ) ===
                      (feature === "cron-blob-purpose")
                    : feature === "cron-store-scoped" ||
                        feature === "cron-store-generic"
                      ? cronStoreScoped(stack) ===
                        (feature === "cron-store-scoped")
                      : feature === "project-delete-scoped" ||
                          feature === "project-delete-generic"
                        ? // The cron role hosts the job on a function platform without an archive.
                          !stack.archive &&
                          stack.platform.manifest.compute === "function" &&
                          storeCapabilityScoped(
                            stack,
                            PROJECT_PURGE_CAPABILITY,
                          ) ===
                            (feature === "project-delete-scoped")
                        : feature === "project-delete-archive-scoped" ||
                            feature === "project-delete-archive-generic"
                          ? !!stack.archive &&
                            storeCapabilityScoped(
                              stack,
                              PROJECT_PURGE_CAPABILITY,
                            ) ===
                              (feature === "project-delete-archive-scoped")
                          : feature === "cron-read-scoped"
                            ? cronStoreScoped(stack) &&
                              featureEnabled(stack, "retention-cron")
                            : feature === "cron-write-scoped"
                              ? cronStoreScoped(stack) &&
                                featureEnabled(stack, "erasure-cron")
                              : feature === "rate-api"
                                ? !!stack.rateRejection?.issueRateLimit ||
                                  !!stack.rateRejection?.newIssueCap
                                : feature === "rate-consumer"
                                  ? !!stack.rateRejection?.issueRateLimit ||
                                    ((stack.recordMode ?? "direct") ===
                                      "direct" &&
                                      !!stack.rateRejection?.newIssueCap)
                                  : feature === "rate-record"
                                    ? stack.recordMode === "grouped" &&
                                      !!stack.rateRejection?.newIssueCap
                                    : feature === "rate-project"
                                      ? stack.recordMode === "grouped" &&
                                        !!stack.rateRejection?.issueRateLimit
                                      : feature === "archive"
                                        ? !!stack.archive
                                        : feature === "direct"
                                          ? (stack.recordMode ?? "direct") ===
                                            "direct"
                                          : feature === "grouped"
                                            ? stack.recordMode === "grouped"
                                            : feature === "alerts"
                                              ? !!stack.alerts
                                              : feature === "alerts-direct"
                                                ? !!stack.alerts &&
                                                  (stack.recordMode ??
                                                    "direct") === "direct"
                                                : feature === "alerts-grouped"
                                                  ? !!stack.alerts &&
                                                    stack.recordMode ===
                                                      "grouped"
                                                  : // `features.notifications` alone is rejected by validation:
                                                    // the topic has a consumer only when alerts define one.
                                                    feature ===
                                                      "notifications" &&
                                                    (!!stack.alerts ||
                                                      stack.features
                                                        ?.notifications ===
                                                        true))
  );
}
/**
 * The roles that produce on a topic for this stack. `notifications` is produced by the role that
 * learns a transition: the direct consumer, or the record handler in grouped mode (the grouped
 * consumer never learns `isNew`), and by the API on `resolved`.
 */
function topicProducers(
  stack: StackConfig,
  topic: RoutedTopic,
  producers: readonly FunctionRole[],
): readonly FunctionRole[] {
  if (topic !== "notifications") return producers;
  const grouped = stack.recordMode === "grouped";
  return producers.filter((role) =>
    role === "record" ? grouped : role === "consumer" ? !grouped : true,
  );
}
interface AccessRequirement {
  selection: string;
  role: FunctionRole;
  capability: string;
  purpose: string;
  requireScoped?: boolean;
}
function accessRequirements(
  stack: StackConfig,
  roles: readonly FunctionRole[],
): AccessRequirement[] {
  const result: AccessRequirement[] = PORT_REQUIREMENTS.filter(
    (row) =>
      roles.includes(row.role) &&
      featureEnabled(stack, row.feature, row.milestone),
  ).map((row) => {
    // A durable-group KV row goes to the `durableKv` selection when the stack has one, else to
    // the active store, whose own KV facet serves the group (`store.kv`). The store capability
    // names the same access. A durable delete is the store's `kv-delete` capability when it
    // declares one (a policy scoped to the KV items alone); a store without it falls back to
    // `metadata-delete`, which is wider (it also covers the other metadata deletes), so a store
    // adapter that can scope the delete should declare `kv-delete`.
    const toStore =
      row.kind === "kv" && row.group === "durable" && !stack.durableKv;
    return {
      selection:
        row.kind === "kv" && row.group === "durable"
          ? stack.durableKv
            ? "durableKv"
            : "store"
          : row.kind,
      role: row.role,
      capability:
        toStore && row.capability === "delete"
          ? Object.hasOwn(stack.store.infra.capabilities, "kv-delete")
            ? "kv-delete"
            : "metadata-delete"
          : // Likewise a durable write is the store's `kv-write` when it declares one (a policy
            // scoped to the KV items alone); otherwise the generic `write`, which is wider.
            toStore &&
              row.capability === "write" &&
              Object.hasOwn(stack.store.infra.capabilities, "kv-write")
            ? "kv-write"
            : row.capability,
      purpose: row.purpose,
      ...(row.requireScoped ? { requireScoped: true } : {}),
    };
  });
  // A role that holds the store's generic `write` anyway gains nothing from the narrower
  // `kv-write` (its policy is a subset), so the grant is left out: one policy fewer on its role.
  for (let index = result.length - 1; index >= 0; index--) {
    const item = result[index];
    if (
      item?.selection === "store" &&
      item.capability === "kv-write" &&
      result.some(
        (other) =>
          other.selection === "store" &&
          other.role === item.role &&
          other.capability === "write" &&
          other.purpose === item.purpose,
      )
    )
      result.splice(index, 1);
  }
  // A volatile KV whose schema only the bootstrap role creates (kv-d1) must stay reachable from
  // it: the durable rows that were its bootstrap rows now belong to `durableKv` or the store.
  if (
    roles.includes("bootstrap") &&
    ownValue(stack.kv.manifest.capabilities, "kvMigratedByBootstrap") === true
  )
    for (const capability of ["read", "write"])
      result.push({
        selection: "kv",
        role: "bootstrap",
        capability,
        purpose: "primary",
      });
  const mapping = stack.queue.infra.topics;
  if (mapping)
    for (const topic of TOPICS) {
      const route = {
        ...TOPIC_ROUTES[topic],
        ...topicRoute(
          topic,
          stack.platform.manifest.compute,
          dedicatesArchiveRole(stack.platform.manifest),
        ),
      };
      if (!featureEnabled(stack, route.feature, route.milestone)) continue;
      const physical = mapping.routes[topic]?.physical;
      if (!physical) continue;
      for (const role of topicProducers(stack, topic, route.producers))
        if (roles.includes(role))
          result.push({
            selection: "queue",
            role,
            capability: QUEUE_CAPABILITIES.producer,
            purpose: physical,
          });
      if (roles.includes(route.consumer))
        result.push({
          selection: "queue",
          role: route.consumer,
          capability: QUEUE_CAPABILITIES.consumer,
          purpose: physical,
        });
    }
  return result;
}
/**
 * A dedicated binding (a per-role credential) goes to a function that hosts exactly that role,
 * and to the bootstrap function, which provisions it. Other functions need the shared credential.
 */
function dedicatedBindingApplies(
  binding: Binding,
  roles: readonly FunctionRole[],
): boolean {
  if (binding.withheldFrom?.some((withheld) => roles.includes(withheld)))
    return false;
  const role = binding.dedicatedTo;
  if (role === undefined) return true;
  return (
    roles.includes("bootstrap") || (roles.length === 1 && roles[0] === role)
  );
}
/** Drop the shared credential from a function that holds its own dedicated one. */
function withoutSupersededBindings(
  bindings: ScopedBinding[],
  functions: readonly PhysicalFunction[],
): ScopedBinding[] {
  return bindings.filter((item) => {
    if (!item.binding.withheldWhenDedicated) return true;
    const roles = functions.find((fn) => fn.id === item.functionId)?.roles;
    if (roles?.length !== 1) return true;
    return !bindings.some(
      (other) =>
        other.functionId === item.functionId &&
        other.selection === item.selection &&
        other.binding.purpose === item.binding.purpose &&
        other.binding.dedicatedTo === roles[0],
    );
  });
}
function deriveAccessFor(
  stack: StackConfig,
  functions: PhysicalFunction[],
): {
  grants: DerivedGrant[];
  bindings: ScopedBinding[];
  secretReads: SecretReadRequirement[];
} {
  const all = selections(stack);
  const grants: DerivedGrant[] = [];
  const bindings: ScopedBinding[] = [];
  for (const fn of functions) {
    const rows = accessRequirements(stack, fn.roles);
    for (const row of rows) {
      const sel = all.get(row.selection);
      if (!sel) continue;
      if (
        !grants.some(
          (g) =>
            g.functionId === fn.id &&
            g.selection === row.selection &&
            g.capability === row.capability &&
            g.purpose === row.purpose,
        )
      ) {
        const capabilityPolicy = ownValue(
          ownValue(sel.infra.capabilities, row.capability),
          row.purpose,
        );
        // A function that hosts exactly one role with its own database user connects as that
        // user: its policy names that user alone.
        const policyOutput =
          capabilityPolicy && fn.roles.length === 1 && fn.roles[0]
            ? (ownValue(sel.infra.rolePolicies, fn.roles[0]) ??
              capabilityPolicy)
            : capabilityPolicy;
        grants.push({
          functionId: fn.id,
          selection: row.selection,
          capability: row.capability,
          purpose: row.purpose,
          ...(policyOutput ? { policyOutput } : {}),
        });
      }
      for (const binding of sel.infra.bindings.filter(
        (b) =>
          b.purpose === row.purpose &&
          (!b.capabilities || b.capabilities.includes(row.capability)) &&
          dedicatedBindingApplies(b, fn.roles),
      ))
        if (
          !bindings.some(
            (b) =>
              b.functionId === fn.id &&
              b.selection === row.selection &&
              b.binding === binding,
          )
        )
          bindings.push({
            functionId: fn.id,
            selection: row.selection,
            binding,
          });
      for (const [childPath, child] of all) {
        if (!childPath.startsWith(`${row.selection}.`)) continue;
        const childPolicies = ownValue(
          child.infra.capabilities,
          row.capability,
        );
        for (const [purpose, policyOutput] of Object.entries(
          childPolicies ?? {},
        )) {
          if (
            !grants.some(
              (g) =>
                g.functionId === fn.id &&
                g.selection === childPath &&
                g.capability === row.capability &&
                g.purpose === purpose,
            )
          )
            grants.push({
              functionId: fn.id,
              selection: childPath,
              capability: row.capability,
              purpose,
              ...(policyOutput ? { policyOutput } : {}),
            });
        }
        for (const binding of child.infra.bindings) {
          if (
            binding.capabilities &&
            !binding.capabilities.includes(row.capability)
          )
            continue;
          if (
            !bindings.some(
              (b) =>
                b.functionId === fn.id &&
                b.selection === childPath &&
                b.binding === binding,
            )
          )
            bindings.push({ functionId: fn.id, selection: childPath, binding });
        }
      }
    }
  }
  const delivered = withoutSupersededBindings(bindings, functions);
  return {
    grants,
    bindings: delivered,
    secretReads: [
      ...delivered
        .filter(
          (item) =>
            item.binding.kind === "secret" &&
            item.binding.secretDelivery !== "value",
        )
        .map((item) => ({
          functionId: item.functionId,
          selection: item.selection,
          bindingName: item.binding.name,
          identifier: item.binding.value,
        })),
      ...subjectSecretReads(stack, functions),
      ...alertSecretReads(stack, functions),
    ],
  };
}
/**
 * The secrets the erasure design reads through the platform's secret source: the suppression
 * secret and every pepper, on every function whose roles build the subject runtime (the API, both
 * consumers, and the worker's host). They are stack-level, not adapter bindings, so the platform
 * grants each function access to exactly these identifiers.
 */
function subjectSecretReads(
  stack: StackConfig,
  functions: readonly PhysicalFunction[],
): SecretReadRequirement[] {
  const config = stack.subjectIndex;
  if (!config || stack.platform.manifest.compute !== "function") return [];
  const identifiers = [
    {
      bindingName: "subjectIndex.suppression",
      identifier: config.suppressionSecretId,
    },
    ...config.peppers.map((pepper) => ({
      bindingName: `subjectIndex.pepper.${pepper.id}`,
      identifier: pepper.secretId,
    })),
  ];
  return functions
    .filter((fn) =>
      fn.roles.some(
        (role) =>
          (SUBJECT_SECRET_ROLES as readonly FunctionRole[]).includes(role) ||
          (role === "cron" && featureEnabled(stack, "erasure-cron")),
      ),
    )
    .flatMap((fn) =>
      identifiers.map((item) => ({
        functionId: fn.id,
        selection: "subjectIndex",
        ...item,
      })),
    );
}
/**
 * The secrets the notifier reads: every channel's URL reference and signing secret reference, on
 * the function that hosts the `notifier` role and on no other (egress and the channel secrets are
 * granted to it alone). They are stack-level, not adapter bindings, so the platform grants the
 * function access to exactly these identifiers.
 */
function alertSecretReads(
  stack: StackConfig,
  functions: readonly PhysicalFunction[],
): SecretReadRequirement[] {
  const channels = stack.alerts?.channels;
  if (!channels || stack.platform.manifest.compute !== "function") return [];
  const identifiers = Object.entries(channels).flatMap(([name, channel]) => [
    { bindingName: `alerts.${name}.url`, identifier: channel.urlRef },
    ...(channel.signingSecretRef
      ? [
          {
            bindingName: `alerts.${name}.signing`,
            identifier: channel.signingSecretRef,
          },
        ]
      : []),
  ]);
  return functions
    .filter((fn) => fn.roles.includes("notifier"))
    .flatMap((fn) =>
      identifiers.map((item) => ({
        functionId: fn.id,
        selection: "alerts",
        ...item,
      })),
    );
}
/** Derive the immutable inputs a platform needs, without re-running adapter schemas. */
function qualifyValue(value: InfraValue, owner: string): InfraValue {
  if (Array.isArray(value))
    return value.map((item) => qualifyValue(item, owner));
  if (!value || typeof value !== "object") return value;
  if (isOutputRef(value))
    return value.selection
      ? value
      : output(owner, value.name, ...(value.path ?? []));
  if (isInfraRef(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      qualifyValue(item, owner),
    ]),
  );
}
function deploymentFor(
  stack: StackConfig,
  functions: PhysicalFunction[],
  config: PlatformConfig,
): DeploymentView {
  const access = deriveAccessFor(stack, functions);
  const selected = selections(stack);
  const bindings = access.bindings.map((item) => ({
    ...item,
    binding: {
      ...item.binding,
      value: qualifyValue(item.binding.value, item.selection),
    },
  }));
  const view: DeploymentView = {
    functions: functions.map((fn) => ({
      ...fn,
      artifact: artifact(fn.id),
      http: (config.http ?? []).filter((role) => fn.roles.includes(role)),
      envBindings: bindings.filter(
        (item) => item.functionId === fn.id && item.binding.kind === "env",
      ),
      secretBindings: bindings.filter(
        (item) => item.functionId === fn.id && item.binding.kind === "secret",
      ),
      platformBindings: bindings.filter(
        (item) => item.functionId === fn.id && item.binding.kind === "platform",
      ),
      policies: access.grants
        .filter(
          (grant) =>
            grant.functionId === fn.id && grant.policyOutput !== undefined,
        )
        .map((grant) => ({
          ...grant,
          policyOutput:
            grant.policyOutput &&
            output(
              grant.selection,
              grant.policyOutput.name,
              ...(grant.policyOutput.path ?? []),
            ),
        }))
        // Distinct capabilities may resolve to the same adapter policy output.
        .filter(
          (grant, index, grants) =>
            grants.findIndex(
              (other) =>
                other.selection === grant.selection &&
                other.policyOutput?.name === grant.policyOutput?.name &&
                JSON.stringify(other.policyOutput?.path ?? []) ===
                  JSON.stringify(grant.policyOutput?.path ?? []),
            ) === index,
        ),
      secretReads: access.secretReads
        .filter((item) => item.functionId === fn.id)
        .map((item) => ({
          ...item,
          identifier: qualifyValue(item.identifier, item.selection),
        })),
      requiredFeatures: [
        ...new Set(
          [...access.grants, ...access.bindings]
            .filter((item) => item.functionId === fn.id)
            .flatMap(
              (item) => selected.get(item.selection)?.manifest.requires ?? [],
            ),
        ),
      ].sort(),
      ...(stack.platform.manifest.bindingAuthorization === "presence"
        ? {
            bindingGrants: access.grants
              .filter(
                (grant) =>
                  grant.functionId === fn.id &&
                  bindings.some(
                    (item) =>
                      item.functionId === fn.id &&
                      item.selection === grant.selection &&
                      provesPresence(stack.platform.manifest, item.binding) &&
                      item.binding.purpose === grant.purpose &&
                      (!item.binding.capabilities ||
                        item.binding.capabilities.includes(grant.capability)),
                  ),
              )
              .map((grant) => ({
                ...grant,
                enforcement: "whole-binding" as const,
              })),
          }
        : {}),
    })),
    triggers: [],
  };
  if (stack.platform.manifest.deliversConfigBindings) {
    const all = selections(stack);
    for (const fn of view.functions) {
      if (
        stack.platform.manifest.deliversIngestRateLimit &&
        fn.http.includes("ingest")
      ) {
        const limit = (stack.platform.config as { rateLimit?: number | null })
          .rateLimit;
        fn.envBindings.push({
          functionId: fn.id,
          selection: "platform",
          binding: {
            name: "ERRTRAQ_INGEST_RATE_LIMIT",
            kind: "env",
            purpose: "platform-config",
            value: limit === null ? "disabled" : String(limit ?? 60),
          },
        });
      }
      const needed = new Set(
        access.grants
          .filter((g) => g.functionId === fn.id)
          .map((g) => g.selection),
      );
      for (const binding of bindings)
        if (binding.functionId === fn.id) needed.add(binding.selection);
      let changed = true;
      while (changed) {
        changed = false;
        for (const path of [...needed]) {
          for (const child of all.keys())
            if (child.startsWith(`${path}.`) && !needed.has(child)) {
              needed.add(child);
              changed = true;
            }
          for (const target of Object.values(all.get(path)?.dependsOn ?? {}))
            if (!needed.has(target)) {
              needed.add(target);
              changed = true;
            }
        }
      }
      const found = new Set<string>();
      const visited = new WeakSet<object>();
      const visit = (value: unknown, selection: string) => {
        if (
          isVariableRef(value) ||
          (isEnvRef(value) && value.phase === "runtime")
        ) {
          const name = configReferenceBindingName(value);
          const label = `${name}:${isVariableRef(value) ? "variable" : "env"}:${value.name}:${isEnvRef(value) ? JSON.stringify(value.defaultValue) : ""}`;
          if (!found.has(label)) {
            found.add(label);
            fn.envBindings.push({
              functionId: fn.id,
              selection,
              binding: {
                name,
                kind: "env",
                purpose: "config",
                value: configBinding(value),
              },
            });
          }
          return;
        }
        if (value && typeof value === "object") {
          if (visited.has(value)) return;
          visited.add(value);
        }
        if (Array.isArray(value))
          for (const child of value) visit(child, selection);
        else if (value && typeof value === "object" && !isInfraRef(value))
          for (const child of Object.values(value)) visit(child, selection);
      };
      for (const path of needed) visit(all.get(path)?.config, path);
    }
  }
  const mapping = stack.queue.infra.topics;
  if (mapping) {
    const queues = new Map<
      string,
      Extract<DeploymentTrigger, { kind: "queue" }>
    >();
    for (const topic of TOPICS) {
      const contract = {
        ...TOPIC_ROUTES[topic],
        ...topicRoute(
          topic,
          stack.platform.manifest.compute,
          dedicatesArchiveRole(stack.platform.manifest),
        ),
      };
      if (!featureEnabled(stack, contract.feature, contract.milestone))
        continue;
      const route = mapping.routes[topic];
      if (!route) continue;
      const fn = functions.find((item) =>
        item.roles.includes(contract.consumer),
      );
      if (!fn) continue;
      let trigger = queues.get(route.physical);
      if (!trigger) {
        const resource =
          ownValue(stack.queue.infra.resources, route.physical) ?? null;
        trigger = {
          kind: "queue",
          functionId: fn.id,
          physical: route.physical,
          resource: qualifyValue(resource, "queue"),
          topics: [],
          settings: ownValue(mapping.settings, route.physical) ?? {},
        };
        queues.set(route.physical, trigger);
      }
      trigger.topics.push(topic);
    }
    view.triggers.push(...queues.values());
    if (
      stack.platform.manifest.compute === "function" &&
      stack.platform.manifest.bindingKinds.includes("env")
    ) {
      for (const trigger of queues.values()) {
        const name = `ERRTRAQ_QUEUE_SOURCE_${trigger.physical.toUpperCase().replaceAll("-", "_")}`;
        trigger.eventSourceBinding = name;
        const fn = view.functions.find(
          (item) => item.id === trigger.functionId,
        );
        fn?.envBindings.push({
          functionId: trigger.functionId,
          selection: "queue",
          binding: {
            name,
            kind: "env",
            purpose: trigger.physical,
            value: trigger.resource,
          },
        });
      }
    }
  }
  // D6: on a function platform with an archive the archive jobs run on the archive role (its
  // engine, lease and grants live only there). Without an archive they are not scheduled, as
  // before. Two exceptions. `erasure-worker` (M4k3): with a `subjectIndex` section it runs on the
  // `archive` role when there is an archive, and on the `cron` role (lease-only, no engine) when
  // there is none; without the section it is not scheduled on a function platform. `retention`
  // and `project-delete` (the project purge) are scheduled on every function platform: on `archive` with an archive,
  // otherwise on `cron`, where it runs the full sweep (statistics buckets, events past each
  // project's retention, and the subject-index maintenance when there is one).
  const archiveSplit =
    !!stack.archive && dedicatesArchiveRole(stack.platform.manifest);
  for (const job of CRON_JOBS) {
    if (
      job.name === "erasure-worker" &&
      stack.platform.manifest.compute === "function" &&
      !stack.subjectIndex
    )
      continue;
    if (
      (FUNCTION_CRON_JOBS.has(job.name) &&
        stack.platform.manifest.compute === "function") ||
      (!FUNCTION_CRON_JOBS.has(job.name) &&
        (stack.archive ||
          // A stack with a subject index runs the erasure worker without an archive.
          (job.name === "erasure-worker" && stack.subjectIndex) ||
          // Without an archive the cron role sweeps retention itself.
          (job.name === "retention" &&
            stack.platform.manifest.compute === "function") ||
          // Project purge needs only the active store and the blob prefixes.
          (job.name === "project-delete" &&
            stack.platform.manifest.compute === "function")))
    ) {
      const jobRole = cronJobRole(job, archiveSplit);
      const fn = functions.find((item) => item.roles.includes(jobRole));
      if (fn)
        view.triggers.push({
          kind: "cron",
          functionId: fn.id,
          name: job.name,
          schedule: job.schedule,
        });
    }
  }
  return view;
}
export function deriveDeployment(input: StackConfig): DeploymentView {
  const stack = resolveStack(input);
  const config = platformConfigSchema.parse(stack.platform.config);
  return deploymentFor(
    stack,
    physicalFunctions(config, stack.platform.manifest.compute),
    config,
  );
}
/** Access derived from core requirements, grouped by the actual physical functions. */
export function deriveAccess(input: StackConfig): {
  grants: DerivedGrant[];
  bindings: ScopedBinding[];
  secretReads: SecretReadRequirement[];
} {
  const stack = resolveStack(input);
  return deriveAccessFor(
    stack,
    physicalFunctions(
      platformConfigSchema.parse(stack.platform.config),
      stack.platform.manifest.compute,
    ),
  );
}
/** Resolve scopes for only these roles (used by role-specific runtime entrypoints). */
export function bindingsForRoles(
  input: StackConfig,
  roles: readonly FunctionRole[],
): ScopedBinding[] {
  const stack = resolveStack(input);
  return deriveAccessFor(stack, [
    { id: "runtime", roles: [...roles], settings: {} },
  ]).bindings;
}

// A resolved stack has already passed all checks, including potentially transforming
// adapter schemas. Keep its construction order alongside its identity.
const resolvedOrders = new WeakMap<StackConfig, string[]>();
const resolvedMarker: unique symbol = Symbol.for(
  "@moriyoshi/errtraq-resolved-stack",
);
export type ResolvedStack = StackConfig & { readonly [resolvedMarker]: true };

// Clone only data objects; schemas are shared, executable objects owned by adapters.
// Never freeze an input object supplied by the caller.
const READ_ONLY_CAPABILITIES = new Set([
  "read",
  "key-read",
  "project-read",
  "release-read",
  "list",
]);
const WRITE_CAPABILITY_WORDS = new Set(["write", "delete", "produce"]);
function frozenSnapshot<T>(value: T, seen = new WeakMap<object, object>()): T {
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  )
    return value;
  const previous = seen.get(value);
  if (previous) return previous as T;
  const copy: object = Array.isArray(value) ? [] : Object.create(prototype);
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) {
      Object.defineProperty(copy, key, {
        value: frozenSnapshot(descriptor.value, seen),
        enumerable: descriptor.enumerable,
        writable: false,
        configurable: false,
      });
    }
  }
  return Object.freeze(copy) as T;
}

/** Flatten all selected modules using stable, qualified selection paths. */
export function selections(stack: StackConfig): Map<string, AdapterSelection> {
  const result = new Map<string, AdapterSelection>();
  function add(path: string, selection: AdapterSelection) {
    result.set(path, selection);
    for (const [key, child] of Object.entries(selection.children ?? {}).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    ))
      add(`${path}.${key}`, child);
  }
  for (const key of [
    "platform",
    "store",
    "queue",
    "blob",
    "archive",
    "kv",
    "durableKv",
    "signer",
  ] as const) {
    const selection = stack[key];
    if (selection) add(key, selection);
  }
  return result;
}
/** Split roles use their role name as id; all remaining roles share id `shared`.
 * Roles and functions follow FUNCTION_ROLES order, independent of input order.
 * Disjoint per-role settings merge; different values for the same setting conflict.
 */
export function physicalFunctions(
  input: unknown,
  /** The platform's `compute`: a single long-lived process hosts every role, so nothing is forced out of it. */
  compute?: PlatformManifest["compute"],
): PhysicalFunction[] {
  const parsed = platformConfigSchema.safeParse(input);
  if (!parsed.success)
    throw new Error("Invalid platform function configuration");
  const config = parsed.data;
  const roles = FUNCTION_ROLES.filter((role) => config.roles.includes(role));
  const isSplit = (role: FunctionRole) =>
    config.split.includes(role) ||
    (compute !== "long-lived" && ALWAYS_SPLIT_ROLES.includes(role));
  const groups = roles
    .filter(isSplit)
    .map((role) => ({ id: role as string, roles: [role] }));
  const shared = roles.filter((role) => !isSplit(role));
  if (shared.length) groups.push({ id: "shared", roles: shared });
  return groups.map(({ id, roles: groupRoles }) => {
    const settings: FunctionSettings = {};
    const owners = new Map<string, string>();
    for (const role of groupRoles) {
      for (const [key, value] of Object.entries(
        config.settings?.[role] ?? {},
      )) {
        const previous = Object.getOwnPropertyDescriptor(settings, key)?.value;
        if (
          previous !== undefined &&
          JSON.stringify(previous) !== JSON.stringify(value)
        )
          throw new Error(
            `Conflicting ${key} settings in function ${id} between roles ${owners.get(key)} and ${role}`,
          );
        Object.defineProperty(settings, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        if (!owners.has(key)) owners.set(key, role);
      }
    }
    return { id, roles: groupRoles, settings };
  });
}
function inspect(input: unknown): {
  issues: StackValidationIssue[];
  resolved?: StackConfig;
  order?: string[];
} {
  if (typeof input === "object" && input !== null && resolvedMarker in input)
    return {
      issues: [
        {
          path: "",
          message:
            "A resolved stack copy cannot be re-parsed; use the frozen resolved stack or the original input",
        },
      ],
    };
  const tooDeep = excessiveDepth(input, "");
  if (tooDeep !== undefined)
    return {
      issues: [
        {
          path: tooDeep,
          message: `Stack exceeds maximum nesting depth ${MAX_STACK_DEPTH}`,
        },
      ],
    };
  if (
    typeof input === "object" &&
    input !== null &&
    "variables" in input &&
    typeof input.variables === "object" &&
    input.variables !== null &&
    Object.hasOwn(input.variables, "__proto__")
  )
    return {
      issues: [
        {
          path: "variables.__proto__",
          message: "Reserved identifier __proto__",
        },
      ],
    };
  const parsed = rootSchema.safeParse(input);
  if (!parsed.success)
    return {
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    };
  const stack = parsed.data as StackConfig;
  if (stack.recordMode === undefined) {
    const grouped =
      stack.platform.manifest.groupedRecordQueues?.includes(
        stack.queue.manifest.id,
      ) ?? false;
    stack.recordMode = grouped ? "grouped" : "direct";
    if (
      grouped &&
      stack.platform.config &&
      typeof stack.platform.config === "object"
    ) {
      const config = stack.platform.config as {
        roles?: string[];
        split?: string[];
      };
      stack.platform.config = {
        ...config,
        ...(Array.isArray(config.roles) && !config.roles.includes("record")
          ? { roles: [...config.roles, "record"] }
          : {}),
        ...(Array.isArray(config.split) &&
        config.split.includes("consumer") &&
        !config.split.includes("record")
          ? { split: [...config.split, "record"] }
          : {}),
      };
    }
  }
  // D6: on a function platform an archive implies the always-split `archive` role.
  if (
    stack.archive &&
    dedicatesArchiveRole(stack.platform.manifest) &&
    stack.platform.config &&
    typeof stack.platform.config === "object"
  ) {
    const config = stack.platform.config as {
      roles?: string[];
      split?: string[];
      settings?: Record<string, Record<string, unknown>>;
    };
    if (Array.isArray(config.roles) && !config.roles.includes("archive"))
      stack.platform.config = {
        ...config,
        roles: [...config.roles, "archive"],
        ...(Array.isArray(config.split) && !config.split.includes("archive")
          ? { split: [...config.split, "archive"] }
          : {}),
        settings: {
          ...config.settings,
          archive: {
            ...(stack.platform.manifest.archiveRoleSettings ??
              ARCHIVE_ROLE_DEFAULTS),
            ...config.settings?.archive,
          },
        },
      };
  }
  // M7a: a platform that can run the notifier gets the `notifier` role (always split on a
  // function platform) when the stack has alerts. A platform that cannot is rejected by
  // `validateAlerts`.
  if (
    stack.alerts &&
    stack.platform.manifest.supportsAlerts === true &&
    stack.platform.config &&
    typeof stack.platform.config === "object"
  ) {
    const config = stack.platform.config as {
      roles?: string[];
      settings?: Record<string, Record<string, unknown>>;
    };
    if (Array.isArray(config.roles) && !config.roles.includes("notifier"))
      stack.platform.config = {
        ...config,
        roles: [...config.roles, "notifier"],
        // A single-process platform has no per-role function settings.
        ...(stack.platform.manifest.compute === "function"
          ? {
              settings: {
                ...config.settings,
                notifier: {
                  ...(stack.platform.manifest.notifierRoleSettings ??
                    NOTIFIER_ROLE_DEFAULTS),
                  ...config.settings?.notifier,
                },
              },
            }
          : {}),
      };
  }
  const issues: StackValidationIssue[] = [];
  const fail = (path: string, message: string) =>
    issues.push({ path, message });
  const platformParsed = platformSchema.safeParse(stack.platform.manifest);
  if (!platformParsed.success) {
    fail("platform.manifest", "Invalid platform manifest");
    return { issues };
  }
  const platform = platformParsed.data;
  if (platform.stackNameStartsWithLetter && !/^[a-z]/.test(stack.name))
    fail(
      "name",
      `Stack name must start with a lowercase letter for platform ${platform.id}`,
    );
  if (
    platform.maxStackNameLength !== undefined &&
    stack.name.length > platform.maxStackNameLength
  )
    fail(
      "name",
      `Stack name exceeds ${platform.maxStackNameLength} characters allowed by platform ${platform.id}`,
    );
  for (const [key, provider] of Object.entries(stack.providers ?? {}))
    for (const [source, fields] of Object.entries(REQUIRED_PROVIDER_FIELDS))
      if (new RegExp(`(?:^|/)${source}$`).test(provider.source))
        for (const field of fields)
          if (!provider[field])
            fail(
              `providers.${key}.${field}`,
              `${field[0]?.toUpperCase()}${field.slice(1)} is required for the ${PROVIDER_LABELS[source] ?? source} provider`,
            );
  for (const [key, provider] of Object.entries(stack.providers ?? {}))
    if (/(?:^|\/)hashicorp\/google$/.test(provider.source))
      // Google default labels: lowercase keys and values of at most 63 characters.
      for (const [label, value] of Object.entries(provider.tags ?? {}))
        if (
          !/^[a-z][a-z0-9_-]{0,62}$/.test(label) ||
          !/^[a-z0-9_-]{0,63}$/.test(value)
        )
          fail(
            `providers.${key}.tags.${label}`,
            "Google labels need lowercase letters, digits, underscores and hyphens (keys start with a letter, at most 63 characters)",
          );
  for (const [provider, entry] of Object.entries(stack.providers ?? {}))
    for (const key of Object.keys(entry.tags ?? {}))
      if (!/^[A-Za-z0-9_./:@+ -]+$/.test(key))
        fail(
          `providers.${provider}.tags.${key}`,
          "Unsafe infrastructure object key",
        );
  if (stack.durableKv) {
    // Bindings are named by the adapter, not by the slot: two selections of one adapter family
    // would deliver the same name with different values to a function that holds both. An adapter
    // that marks its bindings `slotScoped` gets the durable ones delivered under a scoped name
    // (the selection still reads its own names); any other collision is an error.
    const kvNames = new Set(stack.kv.infra.bindings.map((b) => b.name));
    const colliding = stack.durableKv.infra.bindings.filter((b) =>
      kvNames.has(b.name),
    );
    const unscoped = colliding.find((b) => b.slotScoped !== true);
    if (unscoped)
      fail(
        "durableKv",
        `kv and durableKv both deliver binding ${unscoped.name}; select different adapters for the two groups`,
      );
    else if (colliding.length) {
      const durable = stack.durableKv;
      stack.durableKv = {
        ...durable,
        infra: {
          ...durable.infra,
          bindings: durable.infra.bindings.map((binding) =>
            binding.slotScoped === true
              ? {
                  ...binding,
                  name: durableBindingName(binding.name),
                  adapterName: binding.adapterName ?? binding.name,
                }
              : binding,
          ),
        },
      };
    }
  }
  const all = selections(stack);
  const hasValueSecrets = [...all.values()].some((selection) =>
    selection.infra.bindings.some(
      (binding) => binding.secretDelivery === "value",
    ),
  );
  const moduleNames = new Map<string, string>();
  for (const path of all.keys()) {
    const name = moduleName(path);
    const previous = moduleNames.get(name);
    if (previous) fail(path, `Module name ${name} collides with ${previous}`);
    else moduleNames.set(name, path);
  }
  const rawConfigs = new Map<string, unknown>();
  const graph = new Map<string, Set<string>>();
  const moduleGraph = new Map<string, Set<string>>();
  for (const path of all.keys()) {
    graph.set(path, new Set());
    moduleGraph.set(path, new Set());
  }
  for (const [path, sel] of all) {
    rawConfigs.set(path, sel.config);
    if (!path.includes(".") && sel.manifest.kind !== slotKind(path))
      fail(path, `Expected ${slotKind(path) ?? path} adapter`);
    for (const [key, child] of Object.entries(sel.children ?? {})) {
      const expected = ownValue(sel.manifest.childKinds, key);
      if (!expected)
        fail(
          `${path}.children.${key}`,
          "Child kind is not declared by the parent manifest",
        );
      else if (expected !== child.manifest.kind)
        fail(
          `${path}.children.${key}`,
          `Expected ${expected} child adapter, got ${child.manifest.kind}`,
        );
      if (child.manifest.kind === "platform")
        fail(`${path}.children.${key}`, "Platform adapters cannot be nested");
    }
    if (!sel.manifest.runtimes.includes(platform.runtime))
      fail(
        path,
        `Adapter ${sel.manifest.id} does not support runtime ${platform.runtime}`,
      );
    for (const [cap, schema] of Object.entries(
      requiredCapabilities[sel.manifest.kind] ?? {},
    ))
      if (!schema.safeParse(ownValue(sel.manifest.capabilities, cap)).success)
        fail(
          `${path}.manifest.capabilities.${cap}`,
          "Missing or invalid capability",
        );
    try {
      const config = sel.manifest.configSchema.safeParse(sel.config);
      if (!config.success)
        for (const i of config.error.issues)
          fail([path, "config", ...i.path].join("."), i.message);
      else {
        const tooDeep = excessiveDepth(config.data, `${path}.config`);
        if (tooDeep !== undefined)
          fail(
            tooDeep,
            `Stack exceeds maximum nesting depth ${MAX_STACK_DEPTH}`,
          );
        else sel.config = config.data;
      }
    } catch (error) {
      fail(
        `${path}.config`,
        hasValueSecrets
          ? "Config validation failed"
          : `Config validation failed: ${String(error)}`,
      );
    }
    if (
      sel.infra.module.provider !== "local" &&
      !ownValue(stack.providers, sel.provider ?? sel.infra.module.provider)
    )
      fail(`${path}.provider`, "Missing provider requirement");
    const selectedProvider = ownValue(
      stack.providers,
      sel.provider ?? sel.infra.module.provider,
    );
    if (
      sel.infra.module.provider !== "local" &&
      selectedProvider &&
      !selectedProvider.source.endsWith(`/${sel.infra.module.provider}`)
    )
      fail(
        `${path}.provider`,
        "Provider source does not match the module provider family",
      );
    if (path.includes(".")) {
      const parentKind = slotKind(path.split(".")[0] ?? "");
      const parentCapabilities = new Set(
        PORT_REQUIREMENTS.filter((row) => row.kind === parentKind).map(
          (row) => row.capability,
        ),
      );
      if (parentKind === "queue") {
        parentCapabilities.add("produce");
        parentCapabilities.add("consume");
      }
      for (const capability of Object.keys(sel.infra.capabilities))
        if (!parentCapabilities.has(capability))
          fail(
            `${path}.infra.capabilities.${capability}`,
            "Child capability has no parent-port requirement and cannot be delivered",
          );
      for (const [index, binding] of sel.infra.bindings.entries())
        for (const capability of binding.capabilities ?? [])
          if (!parentCapabilities.has(capability))
            fail(
              `${path}.infra.bindings.${index}`,
              `Child binding capability ${capability} cannot be delivered`,
            );
      for (const purpose of Object.keys(sel.infra.resources))
        if (
          !sel.infra.bindings.some((binding) => binding.purpose === purpose) &&
          !Object.values(sel.infra.capabilities).some((policies) =>
            Object.hasOwn(policies, purpose),
          )
        )
          fail(
            `${path}.infra.resources.${purpose}`,
            "Child resource has no binding or capability and cannot be delivered",
          );
      if (sel.infra.topics)
        fail(
          `${path}.infra.topics`,
          "Child topic mappings cannot be delivered",
        );
    }
    for (const [alias, target] of Object.entries(sel.dependsOn ?? {})) {
      if (!all.has(target))
        fail(`${path}.dependsOn.${alias}`, "Unknown selection");
      else graph.get(path)?.add(target);
    }
  }
  const cfg = platformConfigSchema.safeParse(stack.platform.config);
  if (!cfg.success) {
    fail("platform.config", "Invalid platform function configuration");
    return { issues };
  }
  const functions = cfg.data as PlatformConfig;
  if (
    new Set(functions.roles).size !== functions.roles.length ||
    new Set(functions.split).size !== functions.split.length
  )
    fail("platform.config.roles", "Duplicate function role");
  for (const roleName of functions.split)
    if (!functions.roles.includes(roleName))
      fail("platform.config.split", `Unknown deployed role ${roleName}`);
  if (new Set(functions.http ?? []).size !== (functions.http ?? []).length)
    fail("platform.config.http", "Duplicate HTTP role");
  for (const roleName of functions.http ?? []) {
    if (
      roleName !== "ingest" &&
      roleName !== "api" &&
      roleName !== "issuer" &&
      roleName !== "release"
    )
      fail("platform.config.http", `Role ${roleName} has no HTTP app`);
    if (!functions.roles.includes(roleName))
      fail("platform.config.http", `Platform does not deploy ${roleName}`);
  }
  for (const roleName of Object.keys(functions.settings ?? {}))
    if (!functions.roles.includes(roleName as FunctionRole))
      fail("platform.config.settings", `Unknown deployed role ${roleName}`);
  if (functions.roles.includes("archive") && !stack.archive)
    fail("platform.config.roles", "The archive role requires an archive");
  if (stack.archive && platform.supportsArchive === false)
    // A platform without an archive role says so in its manifest (every shipped platform has one since M7g2).
    fail("archive", `Platform ${platform.id} does not support an archive yet`);
  validateSubjectIndex(stack, fail);
  validateIssuer(stack, platform.supportsIssuer === true, functions, fail);
  validateRelease(platform.supportsRelease === true, stack, functions, fail);
  validateAlerts(stack, platform.supportsAlerts === true, functions, fail);
  if (
    stack.archiveRetentionDays !== undefined &&
    !stack.archive &&
    stack.platform.manifest.compute === "function"
  )
    fail("archiveRetentionDays", "archiveRetentionDays requires an archive");
  if (stack.archive && platform.archiveProblem) {
    const problem = platform.archiveProblem({
      id: stack.archive.manifest.id,
      config: stack.archive.config,
      ...(stack.archive.manifest.adapterAuthorization
        ? { authorization: stack.archive.manifest.adapterAuthorization }
        : {}),
    });
    if (problem) fail("archive", problem);
  }
  if (
    stack.archive &&
    dedicatesArchiveRole(platform) &&
    functions.roles.includes("api") &&
    !functions.split.includes("api")
  )
    // The API reads the archive through the DuckDB engine, so its function is the container
    // image; a shared function would put the image (and a cold DuckDB init) on every role in it.
    fail(
      "platform.config.split",
      "With an archive the api role must be split into its own function",
    );
  const roleExists = (r: FunctionRole, path: string) => {
    if (!functions.roles.includes(r))
      fail(path, `Platform does not deploy ${r}`);
  };
  const walkedValues = new WeakMap<object, Set<string>>();
  const missingExisting = new Set<string>();
  const failMissingExisting = (
    target: string,
    name: string,
    label: string,
    needer: string,
  ) => {
    if (missingExisting.has(label)) return;
    missingExisting.add(label);
    fail(
      `${target}.existing.${name}`,
      `Missing existing output ${label} (first needed by ${needer})`,
    );
  };
  const checkValue = (
    value: unknown,
    owner: string,
    path: string,
    allowRuntime: boolean,
    seen = new Set<object>(),
    configMode = false,
    reachable = true,
    seenOutputs = new Set<string>(),
    context: "input" | "existing" | "backend" | "other" = "other",
    sensitiveInput = false,
  ) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    )
      return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    if (typeof value !== "object" || seen.has(value)) {
      fail(path, "Invalid infrastructure value");
      return;
    }
    const walked = `${owner}|${allowRuntime}|${configMode}|${reachable}|${context}|${sensitiveInput}`;
    const walkedBefore = walkedValues.get(value);
    if (walkedBefore?.has(walked)) return;
    seen.add(value);
    const leave = () => {
      seen.delete(value);
      if (walkedBefore) walkedBefore.add(walked);
      else walkedValues.set(value, new Set([walked]));
    };
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        checkValue(
          item,
          owner,
          `${path}.${i}`,
          allowRuntime,
          seen,
          configMode,
          reachable,
          seenOutputs,
          context,
          sensitiveInput,
        );
      });
      leave();
      return;
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      fail(path, "Expected a plain serializable object");
      leave();
      return;
    }
    if (REF in value) {
      const keys = Object.keys(value).sort();
      // The one module output a platform config may carry: the signer's public key set, as the
      // `jwks` of the API's errtraq issuer (TI-c, design 7.2). It is rendered into the module input
      // only; a runtime never resolves it.
      const signerJwks =
        isOutputRef(value) &&
        owner === "platform" &&
        platform.supportsIssuer === true &&
        value.selection === "signer" &&
        /^platform\.config\.issuers\.\d+\.jwks$/.test(path);
      // The declared type of a platform infrastructure-only field (`infrastructureConfigReferences`).
      const declaredInfraType =
        owner === "platform" && path.startsWith("platform.config.")
          ? (ownValue(
              platform.infrastructureConfigReferences,
              path.slice("platform.config.".length),
            ) ??
            // `issuers.2.audience` is declared once as `issuers.audience`.
            ownValue(
              platform.infrastructureConfigReferences,
              path.slice("platform.config.".length).replace(/\.\d+(?=\.)/g, ""),
            ))
          : undefined;
      // A module output may fill such a field when its declared type is the field's type. It is
      // rendered into the platform module's input only; a runtime never resolves it.
      const infraOutput =
        isOutputRef(value) &&
        declaredInfraType !== undefined &&
        platform.infrastructureOutputReferences?.includes(
          path.slice("platform.config.".length),
        ) === true &&
        (() => {
          const actual = outputTypeAt(
            ownValue(
              all.get(value.selection ?? owner)?.infra.module.outputs,
              value.name,
            ),
            value.path,
          );
          // An unknown selection or output is reported by the output checks below.
          if (actual === undefined || actual === declaredInfraType) return true;
          fail(
            path,
            `Infrastructure config output must have type ${declaredInfraType}`,
          );
          return true;
        })();
      if (
        configMode &&
        !signerJwks &&
        !infraOutput &&
        !(
          isVariableRef(value) ||
          (isEnvRef(value) && value.phase === "runtime")
        )
      )
        fail(
          path,
          "Only runtime environment and variable references are allowed in config",
        );
      if (
        configMode &&
        (isVariableRef(value) || (isEnvRef(value) && value.phase === "runtime"))
      ) {
        const kind = isVariableRef(value) ? "variable" : "env";
        const infraType = isVariableRef(value) ? declaredInfraType : undefined;
        if (infraType && path.startsWith("platform.config.")) {
          const actualType = ownValue(stack.variables, value.name)?.type;
          if (actualType && actualType !== infraType)
            fail(
              path,
              `Infrastructure config variable must have type ${infraType}`,
            );
        } else if (!platform.configReferenceKinds?.includes(kind))
          fail(path, `Platform does not support ${kind} config references`);
      }
      if (
        isConfigBindingRef(value) &&
        keys.length === 1 &&
        keys[0] === "source" &&
        context === "input" &&
        owner === "platform" &&
        (isVariableRef(value.source) ||
          (isEnvRef(value.source) && value.source.phase === "runtime"))
      ) {
        checkValue(
          value.source,
          owner,
          `${path}.source`,
          true,
          seen,
          false,
          reachable,
          seenOutputs,
          context,
          sensitiveInput,
        );
      } else if (
        isOutputRef(value) &&
        keys.every((k) => ["name", "selection", "path"].includes(k)) &&
        typeof value.name === "string" &&
        value.name &&
        (value.selection === undefined ||
          typeof value.selection === "string") &&
        (value.path === undefined ||
          (Array.isArray(value.path) &&
            value.path.length > 0 &&
            value.path.every(
              (key) =>
                typeof key === "string" &&
                /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key),
            )))
      ) {
        const target = value.selection ?? owner;
        const selected = all.get(target);
        if (!selected) fail(path, `Unknown selection ${target}`);
        else if (!Object.hasOwn(selected.infra.module.outputs, value.name))
          fail(path, `Unknown output ${target}.${value.name}`);
        else if (
          !outputTypeAt(
            ownValue(selected.infra.module.outputs, value.name),
            value.path,
          )
        )
          fail(path, `Invalid key path in output ${target}.${value.name}`);
        else if (reachable && selected.existing) {
          const label = [target, value.name, ...(value.path ?? [])].join(".");
          if (seenOutputs.has(label)) {
            fail(path, `Existing output cycle at ${label}`);
            leave();
            return;
          }
          seenOutputs.add(label);
          let replacement: unknown = ownValue(selected.existing, value.name);
          if (replacement === undefined)
            failMissingExisting(target, value.name, label, path);
          else if (isOutputRef(replacement))
            checkValue(
              output(
                replacement.selection ?? target,
                replacement.name,
                ...(replacement.path ?? []),
                ...(value.path ?? []),
              ),
              target,
              `${path} -> ${label}`,
              false,
              seen,
              false,
              true,
              seenOutputs,
              "existing",
              false,
            );
          else {
            for (const key of value.path ?? []) {
              if (
                !replacement ||
                typeof replacement !== "object" ||
                Array.isArray(replacement) ||
                REF in replacement ||
                !Object.hasOwn(replacement, key)
              ) {
                failMissingExisting(target, value.name, label, path);
                replacement = undefined;
                break;
              }
              replacement = Object.getOwnPropertyDescriptor(
                replacement,
                key,
              )?.value;
            }
            if (replacement !== undefined)
              checkValue(
                replacement,
                target,
                `${path} -> ${label}`,
                false,
                seen,
                false,
                true,
                seenOutputs,
                "existing",
                false,
              );
          }
          seenOutputs.delete(label);
        }
        if (
          target !== owner &&
          selected &&
          (context === "input" || context === "existing")
        )
          moduleGraph.get(owner)?.add(target);
        if (target === owner && context === "existing")
          fail(path, "Existing value cannot refer to its own output");
        if (target === owner && context === "input")
          fail(path, "Module input cannot reference its own output");
      } else if (
        isArtifactRef(value) &&
        keys.length === 1 &&
        keys[0] === "functionId" &&
        typeof value.functionId === "string"
      ) {
        if (context !== "input" || owner !== "platform")
          fail(
            path,
            "Artifact references are only valid in platform module inputs",
          );
        else if (!groups.some((fn) => fn.id === value.functionId))
          fail(path, `Unknown artifact function ${value.functionId}`);
      } else if (
        isBuildValueRef(value) &&
        keys.length === 1 &&
        keys[0] === "name" &&
        value.name === "ui-shell-template-sha256"
      ) {
        if (context !== "input" || owner !== "platform")
          fail(path, "Build values are only valid in platform module inputs");
      } else if (
        isStackRef(value) &&
        keys.every((k) => ["name", "provider"].includes(k)) &&
        ["name", "region", "project", "tags", "protection"].includes(value.name)
      ) {
        if (
          (value.name === "name" || value.name === "protection") &&
          value.provider !== undefined
        )
          fail(path, "Stack name is not provider-qualified");
        if (value.name !== "name" && value.name !== "protection") {
          const provider =
            value.provider ??
            all.get(owner)?.provider ??
            all.get(owner)?.infra.module.provider;
          const entry = provider
            ? ownValue(stack.providers, provider)
            : undefined;
          if (!entry) fail(path, `Unknown provider ${provider ?? ""}`);
          else if (value.name === "region" && !entry.region)
            fail(path, `Provider ${provider} region is missing`);
          else if (value.name === "project" && !entry.project)
            fail(path, `Provider ${provider} project is missing`);
        }
      } else if (
        isVariableRef(value) &&
        keys.length === 1 &&
        keys[0] === "name" &&
        typeof value.name === "string"
      ) {
        const declaration = ownValue(stack.variables, value.name);
        if (!declaration) fail(path, `Unknown variable ${value.name}`);
        else if (
          declaration.sensitive &&
          !(context === "input" && sensitiveInput)
        )
          fail(
            path,
            "Sensitive variables require a declared sensitive module input",
          );
        else if (
          !declaration.sensitive &&
          context === "input" &&
          sensitiveInput
        )
          // A secret in a non-sensitive variable is printed in plans and may carry a default that
          // lands in the tfvars file.
          fail(
            path,
            `A sensitive module input requires a variable declared with sensitive: true (${value.name} is not)`,
          );
      } else if (
        isEnvRef(value) &&
        keys.every((k) =>
          ["name", "phase", "defaultValue", "suffix", "valueType"].includes(k),
        ) &&
        typeof value.name === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.name) &&
        ["runtime", "generate"].includes(value.phase) &&
        (value.defaultValue === undefined ||
          typeof value.defaultValue === "string") &&
        (value.suffix === undefined || typeof value.suffix === "string") &&
        (value.valueType === undefined || value.valueType === "number") &&
        (value.phase === "runtime" ||
          (value.defaultValue === undefined &&
            value.suffix === undefined &&
            value.valueType === undefined))
      ) {
        if (value.phase === "generate" && context !== "backend")
          fail(
            path,
            "Generation environment references are only allowed in backend config",
          );
        if (value.phase === "runtime" && !allowRuntime)
          fail(
            path,
            "Runtime environment reference cannot resolve during generation",
          );
      } else fail(path, "Invalid reference");
    } else {
      for (const [k, v] of Object.entries(value)) {
        if (!configMode && !/^[A-Za-z0-9_./:@+ -]+$/.test(k))
          fail(`${path}.${k}`, "Unsafe infrastructure object key");
        checkValue(
          v,
          owner,
          `${path}.${k}`,
          allowRuntime,
          seen,
          configMode,
          reachable,
          seenOutputs,
          context,
          sensitiveInput,
        );
      }
    }
    leave();
  };
  for (const [name, declaration] of Object.entries(stack.variables ?? {})) {
    if (declaration.default === undefined) continue;
    const value = declaration.default;
    if (declaration.sensitive)
      fail(
        `variables.${name}.default`,
        "Sensitive variables cannot have stack defaults",
      );
    const valid =
      declaration.type === "string"
        ? typeof value === "string"
        : declaration.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : declaration.type === "bool"
            ? typeof value === "boolean"
            : declaration.type === "string[]"
              ? Array.isArray(value) &&
                value.every((item) => typeof item === "string")
              : !!value && typeof value === "object" && !isInfraRef(value);
    if (!valid)
      fail(
        `variables.${name}.default`,
        `Invalid ${declaration.type} variable default`,
      );
    const checkLiteral = (item: InfraValue): void => {
      if (isInfraRef(item)) {
        fail(
          `variables.${name}.default`,
          "Variable defaults must be literal values",
        );
        return;
      }
      if (item && typeof item === "object")
        for (const child of Object.values(item)) checkLiteral(child);
    };
    checkLiteral(value);
  }
  if (stack.backend) {
    checkValue(
      stack.backend.config,
      "platform",
      "backend.config",
      false,
      new Set(),
      false,
      true,
      new Set(),
      "backend",
    );
    const safeBackendKeys: Record<string, readonly string[]> = {
      s3: [
        "bucket",
        "key",
        "region",
        "workspace_key_prefix",
        "use_lockfile",
        "encrypt",
        "kms_key_id",
      ],
      local: ["path", "workspace_dir"],
    };
    const allowedBackendKeys = ownValue(safeBackendKeys, stack.backend.type);
    if (!allowedBackendKeys)
      fail(
        "backend.type",
        "Unsupported backend; credentials must come from the backend environment",
      );
    for (const key of Object.keys(stack.backend.config))
      if (!allowedBackendKeys?.includes(key))
        fail(
          `backend.config.${key}`,
          "Backend setting is not permitted; credentials must come from the backend environment",
        );
    const checkBackend = (value: InfraValue, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          checkBackend(item, `${path}.${index}`);
        });
        return;
      }
      if (!value || typeof value !== "object") return;
      if (isInfraRef(value)) {
        if (
          isEnvRef(value) &&
          /SECRET|TOKEN|PASSWORD|PRIVATE|CREDENTIAL|ACCESS_KEY|API_KEY/i.test(
            value.name,
          )
        )
          fail(path, "Backend credential environment references are forbidden");
        if (!isEnvRef(value) || value.phase !== "generate")
          fail(
            path,
            "Backend config requires literals or generation environment references",
          );
        return;
      }
      for (const [key, item] of Object.entries(value))
        checkBackend(item, `${path}.${key}`);
    };
    for (const [key, value] of Object.entries(stack.backend.config)) {
      if (value !== null && typeof value === "object" && !isInfraRef(value))
        fail(
          `backend.config.${key}`,
          "Backend metadata settings must be scalar values",
        );
      checkBackend(value, `backend.config.${key}`);
    }
  }
  function existingTypeCompatible(
    value: InfraValue,
    expected: OutputType,
    owner: string,
  ): boolean {
    if (isOutputRef(value)) {
      const actual = outputTypeAt(
        ownValue(
          all.get(value.selection ?? owner)?.infra.module.outputs,
          value.name,
        ),
        value.path,
      );
      return !actual || JSON.stringify(actual) === JSON.stringify(expected);
    }
    if (typeof expected === "object") {
      if (isVariableRef(value))
        return ownValue(stack.variables, value.name)?.type === "json";
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        isInfraRef(value)
      )
        return false;
      return Object.values(value).every((item) =>
        existingTypeCompatible(item, expected.map, owner),
      );
    }
    if (isStackRef(value))
      return value.name === "tags"
        ? expected === "json"
        : expected === "string";
    if (isEnvRef(value))
      return expected === "string" || expected === "secret-ref";
    if (isVariableRef(value)) {
      const type = ownValue(stack.variables, value.name)?.type;
      return (
        !type ||
        (expected === "string" && type === "string") ||
        (expected === "string[]" && type === "string[]") ||
        (expected === "secret-ref" && type === "string") ||
        (expected === "json-document" && type === "string") ||
        (expected === "json" && type === "json")
      );
    }
    if (expected === "string" || expected === "secret-ref")
      return typeof value === "string";
    if (expected === "json-document") {
      if (typeof value !== "string") return false;
      try {
        JSON.parse(value);
        return true;
      } catch {
        return false;
      }
    }
    if (expected === "string[]")
      return (
        Array.isArray(value) && value.every((item) => typeof item === "string")
      );
    // JSON outputs use native object/array values, not encoded JSON strings.
    return !!value && typeof value === "object";
  }
  let groups: PhysicalFunction[] = [];
  try {
    groups = physicalFunctions(functions, platform.compute);
  } catch (error) {
    fail(
      "platform.config.settings",
      error instanceof Error ? error.message : String(error),
    );
  }
  // Descriptors cannot alter the data that validation subsequently relies on.
  const deployment = frozenSnapshot(deploymentFor(stack, groups, functions));
  // A per-role identity that lacks a capability its role's requirement rows need would be refused
  // by the server at runtime; refuse the stack instead. Only a function that hosts exactly that
  // role connects as the role's own identity.
  for (const [path, selection] of selections(stack))
    for (const [role, held] of Object.entries(
      selection.infra.roleCapabilities ?? {},
    )) {
      if (
        !deployment.functions.some(
          (fn) => fn.roles.length === 1 && fn.roles[0] === role,
        )
      )
        continue;
      const missing = new Set<string>();
      for (const row of accessRequirements(stack, [role as FunctionRole]))
        if (row.selection === path && !held.includes(row.capability))
          missing.add(row.capability);
      if (missing.size)
        fail(
          path,
          `The ${role} role needs ${[...missing].join(", ")} on ${path} (its requirement rows), which its own user does not grant`,
        );
    }
  const runtimeDefaults = new Map<string, string | undefined>();
  for (const fn of deployment.functions) {
    const bindingNames = new Set<string>();
    for (const item of [
      ...fn.envBindings,
      ...fn.secretBindings,
      ...fn.platformBindings,
    ]) {
      if (
        isConfigBindingRef(item.binding.value) &&
        isEnvRef(item.binding.value.source)
      ) {
        const ref = item.binding.value.source;
        const generated = `errtraq_env_${ref.name}`;
        if (Object.hasOwn(stack.variables ?? {}, generated))
          fail(
            `platform.functions.${fn.id}`,
            `Runtime environment ${ref.name} conflicts with stack variable ${generated}`,
          );
        if (
          runtimeDefaults.has(ref.name) &&
          runtimeDefaults.get(ref.name) !== ref.defaultValue
        )
          fail(
            `platform.functions.${fn.id}`,
            `Conflicting defaults for runtime environment ${ref.name}`,
          );
        runtimeDefaults.set(ref.name, ref.defaultValue);
      }
      if (bindingNames.has(item.binding.name))
        fail(
          `platform.functions.${fn.id}`,
          `Duplicate binding ${item.binding.name} in function`,
        );
      bindingNames.add(item.binding.name);
      if (
        item.selection !== "platform" &&
        platform.reservedBindings.some((pattern) =>
          pattern.endsWith("*")
            ? item.binding.name.startsWith(pattern.slice(0, -1))
            : item.binding.name === pattern,
        )
      )
        fail(
          `platform.functions.${fn.id}`,
          `Reserved binding name ${item.binding.name}`,
        );
    }
  }
  for (const [name, ref] of Object.entries(stack.outputs ?? {})) {
    checkValue(ref, "platform", `outputs.${name}`, false);
    const urlRole = /^(ingest|api)_url$/.exec(name)?.[1];
    if (urlRole && !(functions.http ?? []).includes(urlRole as FunctionRole))
      fail(
        `outputs.${name}`,
        `Output ${name} requires the ${urlRole} role in platform.config.http`,
      );
  }
  for (const [key, setting] of Object.entries(
    stack.queue.infra.topics?.settings ?? {},
  )) {
    if (
      !Object.values(stack.queue.infra.topics?.routes ?? {}).some(
        (route) => route.physical === key,
      )
    )
      fail(`queue.infra.topics.settings.${key}`, "Unknown physical queue");
    if (
      setting.extras !== undefined &&
      !platform.queueTriggerExtrasSchema?.safeParse(setting.extras).success
    )
      fail(
        `queue.infra.topics.settings.${key}.extras`,
        "Invalid or unsupported queue trigger extras",
      );
  }
  for (const trigger of deployment.triggers) {
    if (trigger.kind !== "queue") continue;
    if (trigger.eventSourceBinding) {
      const source = trigger.resource;
      const sourceType = isOutputRef(source)
        ? outputTypeAt(
            ownValue(
              all.get(source.selection ?? "queue")?.infra.module.outputs,
              source.name,
            ),
            source.path,
          )
        : undefined;
      if (!(typeof source === "string" || sourceType === "string"))
        fail(
          `queue.infra.resources.${trigger.physical}`,
          "Queue event-source binding requires a scalar string output",
        );
    }
    const setting = trigger.settings;
    if (
      platform.minQueueDlqAttempts !== undefined &&
      setting.dlq?.enabled &&
      (setting.dlq.maxReceiveCount === undefined ||
        setting.dlq.maxReceiveCount < platform.minQueueDlqAttempts)
    )
      fail(
        `queue.infra.topics.settings.${trigger.physical}.dlq.maxReceiveCount`,
        `Queue DLQ maxReceiveCount on platform ${platform.id} must be at least ${platform.minQueueDlqAttempts}, so the consumer can acknowledge missing claims before redrive`,
      );
    if (setting.dlq?.enabled && !stack.queue.manifest.capabilities.dlq)
      fail(
        `queue.infra.topics.settings.${trigger.physical}.dlq`,
        "Queue does not support a DLQ",
      );
    if (
      setting.dlq?.enabled === false &&
      setting.dlq.maxReceiveCount !== undefined
    )
      fail(
        `queue.infra.topics.settings.${trigger.physical}.dlq`,
        "Disabled DLQ cannot specify maxReceiveCount",
      );
    // A rejected platform config leaves the timeout unknown; do not cascade.
    const platformConfigRejected = issues.some((issue) =>
      issue.path.startsWith("platform.config"),
    );
    const timeout = deployment.functions.find(
      (fn) => fn.id === trigger.functionId,
    )?.settings.timeoutSec;
    const supportsVisibility =
      stack.queue.manifest.capabilities.visibilityTimeout === true;
    if (!supportsVisibility && setting.visibilityTimeoutSec !== undefined)
      fail(
        `queue.infra.topics.settings.${trigger.physical}.visibilityTimeoutSec`,
        "Queue does not support visibility timeouts",
      );
    if (
      supportsVisibility &&
      timeout !== undefined &&
      setting.visibilityTimeoutSec === undefined &&
      !platformConfigRejected
    )
      fail(
        `queue.infra.topics.settings.${trigger.physical}.visibilityTimeoutSec`,
        "Queue visibility is required when the consumer timeout is configured",
      );
    if (
      supportsVisibility &&
      setting.visibilityTimeoutSec !== undefined &&
      !platformConfigRejected
    ) {
      if (timeout === undefined)
        fail(
          `queue.infra.topics.settings.${trigger.physical}.visibilityTimeoutSec`,
          "Consumer timeout is required to validate queue visibility",
        );
      else {
        // The queue states the longest visibility (ack deadline) it can express; a consumer
        // whose timeout would need more cannot be hosted on it (Pub/Sub: 600 s, so at most 100 s).
        const maxVisibility =
          stack.queue.manifest.capabilities.maxVisibilityTimeoutSec;
        const path = `queue.infra.topics.settings.${trigger.physical}.visibilityTimeoutSec`;
        if (
          typeof maxVisibility === "number" &&
          (setting.visibilityTimeoutSec > maxVisibility ||
            timeout * QUEUE_VISIBILITY_FACTOR > maxVisibility)
        )
          fail(
            path,
            `Visibility timeout cannot exceed ${maxVisibility} seconds on this queue, so the consumer timeout must be at most ${Math.floor(maxVisibility / QUEUE_VISIBILITY_FACTOR)} seconds`,
          );
        else if (
          setting.visibilityTimeoutSec <
          timeout * QUEUE_VISIBILITY_FACTOR
        )
          fail(
            path,
            "Visibility timeout must be at least six times the consumer timeout",
          );
      }
    }
  }
  if (
    platform.authorization === "none" &&
    (platform.compute !== "long-lived" || groups.length !== 1)
  )
    fail(
      "platform.manifest.authorization",
      "No authorization requires a single long-lived process",
    );
  if (
    platform.bindingAuthorization === "presence" &&
    platform.authorization !== "bindings"
  )
    fail(
      "platform.manifest.bindingAuthorization",
      "Binding presence requires binding authorization",
    );
  if (
    platform.presenceBindingKinds &&
    platform.bindingAuthorization !== "presence"
  )
    fail(
      "platform.manifest.presenceBindingKinds",
      "Presence binding kinds require binding presence",
    );
  for (const [path, sel] of all) {
    for (const feature of sel.manifest.requires) {
      if (
        !platform.provides.includes(feature) ||
        (feature === "long-lived-process" &&
          platform.compute !== "long-lived") ||
        (feature === "shared-process-state" &&
          (platform.compute !== "long-lived" || groups.length !== 1))
      )
        fail(
          `${path}.manifest.requires`,
          `Platform does not provide ${feature}`,
        );
      // The feature needs the platform's own settings (for `vpc`, the network's subnets and
      // security groups); a literal list, a variable or a module output all count.
      else
        for (const field of platform.featureConfig?.[feature] ?? []) {
          const value = ownValue(
            stack.platform.config as Record<string, unknown>,
            field,
          );
          if (value === undefined || (Array.isArray(value) && !value.length))
            fail(
              `platform.config.${field}`,
              `${path} requires ${feature}, so ${field} must be set on the platform`,
            );
        }
    }
  }
  const names = new Map<string, string>();
  for (const [path, sel] of all) {
    // Inspect before parsing as well: a coercion or transform must not hide a
    // reference that is illegal in config.
    checkValue(
      rawConfigs.get(path),
      path,
      `${path}.config`,
      true,
      new Set(),
      true,
    );
    checkValue(sel.config, path, `${path}.config`, true, new Set(), true);
    try {
      const inputs = sel.existing
        ? {}
        : sel.infra.inputs(sel.config, deployment);
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs))
        fail(`${path}.infra.inputs`, "Expected an input record");
      else if (excessiveDepth(inputs, `${path}.infra.inputs`) !== undefined)
        fail(
          `${path}.infra.inputs`,
          `Stack exceeds maximum nesting depth ${MAX_STACK_DEPTH}`,
        );
      else
        for (const [key, value] of Object.entries(inputs))
          checkValue(
            value,
            path,
            `${path}.infra.inputs.${key}`,
            false,
            new Set(),
            false,
            true,
            new Set(),
            "input",
            sel.infra.module.sensitiveInputs?.includes(key) ?? false,
          );
    } catch (error) {
      fail(
        `${path}.infra.inputs`,
        hasValueSecrets ? "Descriptor input failed" : String(error),
      );
    }
    if (sel.existing) {
      for (const [name, val] of Object.entries(sel.existing)) {
        if (!Object.hasOwn(sel.infra.module.outputs, name))
          fail(`${path}.existing.${name}`, "Unknown existing output");
        checkValue(
          val,
          path,
          `${path}.existing.${name}`,
          false,
          new Set(),
          false,
          false,
          new Set(),
          "existing",
        );
        const expected = ownValue(sel.infra.module.outputs, name);
        if (expected && !existingTypeCompatible(val, expected, path))
          fail(
            `${path}.existing.${name}`,
            `Expected ${typeof expected === "string" ? expected : JSON.stringify(expected)} output value`,
          );
      }
    }
    for (const [i, binding] of sel.infra.bindings.entries()) {
      const loc = `${path}.infra.bindings.${i}`;
      if (binding.secretDelivery && binding.kind !== "secret")
        fail(loc, "Secret delivery is valid only on a secret binding");
      for (const capability of binding.requireScopedCapabilities ?? [])
        if (
          !Object.hasOwn(sel.infra.capabilities, capability) ||
          (binding.capabilities && !binding.capabilities.includes(capability))
        )
          fail(
            loc,
            `Scoped capability ${capability} is not delivered by this binding`,
          );
      if (!platform.bindingKinds.includes(binding.kind))
        fail(loc, `Platform does not support ${binding.kind} bindings`);
      if (
        platform.reservedBindings.some((pattern) =>
          pattern.endsWith("*")
            ? binding.name.startsWith(pattern.slice(0, -1))
            : binding.name === pattern,
        )
      )
        fail(loc, `Reserved binding name ${binding.name}`);
      if (binding.kind === "platform" && !binding.platformType)
        fail(loc, "Platform binding requires a type");
      if (binding.kind !== "platform" && binding.platformType)
        fail(loc, "Unexpected platform binding type");
      checkValue(
        binding.value,
        path,
        `${loc}.value`,
        true,
        new Set(),
        false,
        false,
      );
      if (binding.kind === "env") {
        const value = binding.value;
        const scalar =
          typeof value === "string" ||
          (isEnvRef(value) && value.valueType === undefined) ||
          (isVariableRef(value) &&
            ownValue(stack.variables, value.name)?.type === "string") ||
          (isStackRef(value) && value.name !== "tags") ||
          (isOutputRef(value) &&
            outputTypeAt(
              ownValue(
                all.get(value.selection ?? path)?.infra.module.outputs,
                value.name,
              ),
              value.path,
            ) === "string");
        if (!scalar) fail(loc, "Environment binding requires a scalar string");
      }
      if (binding.kind === "secret") {
        const value = binding.value;
        if (binding.secretDelivery === "value") {
          if (platform.valueSecrets !== "external")
            fail(
              loc,
              "Platform cannot keep secret values out of generated files",
            );
          if (
            !isEnvRef(value) ||
            value.phase !== "runtime" ||
            value.defaultValue !== undefined ||
            value.suffix !== undefined ||
            value.valueType !== undefined
          )
            fail(
              loc,
              "Value secret requires a runtime environment reference without a default",
            );
        } else if (!isOutputRef(value) && !isVariableRef(value))
          fail(loc, "Secret binding must reference a secret-store identifier");
        else if (isOutputRef(value)) {
          const target = value.selection ?? path;
          const outputType = outputTypeAt(
            ownValue(all.get(target)?.infra.module.outputs, value.name),
            value.path,
          );
          if (outputType && outputType !== "secret-ref")
            fail(loc, "Secret output must be declared as secret-ref");
        } else if (
          isVariableRef(value) &&
          (ownValue(stack.variables, value.name)?.type !== "string" ||
            ownValue(stack.variables, value.name)?.sensitive)
        )
          fail(
            loc,
            "Secret identifier variable must be a non-sensitive string",
          );
      }
      if (!Object.hasOwn(sel.infra.resources, binding.purpose))
        fail(loc, `Unknown binding purpose ${binding.purpose}`);
      for (const capability of binding.capabilities ?? [])
        if (!Object.hasOwn(sel.infra.capabilities, capability))
          fail(loc, `Unknown binding capability ${capability}`);
    }
    for (const [purpose, resource] of Object.entries(sel.infra.resources))
      checkValue(
        resource,
        path,
        `${path}.infra.resources.${purpose}`,
        false,
        new Set(),
        false,
        false,
      );
    for (const [capability, policies] of Object.entries(
      sel.infra.capabilities,
    )) {
      for (const [purpose, policy] of Object.entries(policies)) {
        const loc = `${path}.infra.capabilities.${capability}.${purpose}`;
        if (!Object.hasOwn(sel.infra.resources, purpose))
          fail(loc, "Unknown policy resource purpose");
        if (policy) {
          checkValue(policy, path, loc, false, new Set(), false, false);
          const policyType = outputTypeAt(
            ownValue(sel.infra.module.outputs, policy.name),
            policy.path,
          );
          if (
            (policy.selection ?? path) !== path ||
            policyType !== "json-document"
          )
            fail(
              loc,
              "Capability requires a declared JSON policy document output from its own module",
            );
          if (READ_ONLY_CAPABILITIES.has(capability)) {
            const names = [policy.name, ...(policy.path ?? [])]
              .flatMap((part) => part.split(/[^A-Za-z0-9]+/))
              .filter((part) => WRITE_CAPABILITY_WORDS.has(part));
            if (names.length)
              fail(
                loc,
                `Read capability ${capability} must not use the ${names[0]} policy output`,
              );
          }
        }
      }
    }
  }
  for (const row of accessRequirements(stack, functions.roles)) {
    const sel = all.get(row.selection);
    if (!sel) continue;
    const loc = `${row.selection}.infra`;
    if (!Object.hasOwn(sel.infra.capabilities, row.capability))
      fail(
        `${loc}.capabilities`,
        `Role ${row.role} requires ${row.selection} capability ${row.capability}`,
      );
    else if (
      !Object.hasOwn(
        ownValue(sel.infra.capabilities, row.capability) ?? {},
        row.purpose,
      )
    )
      fail(
        `${loc}.capabilities`,
        `Role ${row.role} requires ${row.selection} capability ${row.capability} for ${row.purpose}`,
      );
    else if (
      platform.authorization === "iam" &&
      ownValue(
        ownValue(sel.infra.capabilities, row.capability),
        row.purpose,
      ) === null &&
      // The grant is the operator's cloud IAM on the pod's workload identity (Kubernetes, K-D6).
      !(
        platform.workloadIdentity === true &&
        sel.manifest.adapterAuthorization === "workload-identity"
      ) &&
      !(
        // A capability delivered only as a secret read (the database administrator secret)
        // has no policy output; it must name itself on that secret binding.
        sel.infra.bindings.some(
          (binding) =>
            binding.kind === "secret" &&
            binding.purpose === row.purpose &&
            (binding.capabilities
              ? binding.capabilities.includes(row.capability)
              : sel.manifest.adapterAuthorization === "secret-binding"),
        )
      )
    )
      fail(
        `${loc}.capabilities`,
        `Role ${row.role} requires ${row.selection} capability ${row.capability} with an IAM policy`,
      );
    if (!Object.hasOwn(sel.infra.resources, row.purpose))
      fail(
        `${loc}.resources`,
        `Role ${row.role} requires ${row.selection} resource ${row.purpose}`,
      );
    const resource = ownValue(sel.infra.resources, row.purpose);
    if (platform.bindingAuthorization === "presence") {
      const matching = sel.infra.bindings.filter(
        (binding) =>
          provesPresence(platform, binding) &&
          binding.purpose === row.purpose &&
          (!binding.capabilities ||
            binding.capabilities.includes(row.capability)),
      );
      if (
        !matching.length &&
        !(
          row.selection === "queue" &&
          row.capability === QUEUE_CAPABILITIES.consumer
        ) &&
        // The grant is the operator's cloud IAM on the pod's workload identity (Kubernetes, K-D6):
        // there is no binding to be present.
        !(
          platform.workloadIdentity === true &&
          sel.manifest.adapterAuthorization === "workload-identity"
        )
      )
        fail(loc, `Role ${row.role} requires a binding for ${row.capability}`);
      if (
        row.requireScoped ||
        matching.some((binding) =>
          binding.requireScopedCapabilities?.includes(row.capability),
        )
      )
        fail(
          loc,
          `Role ${row.role} requires enforced scope for ${row.capability}; whole-resource binding cannot enforce it`,
        );
    }
    if (resource !== undefined)
      checkValue(
        resource,
        row.selection,
        `${loc}.resources.${row.purpose} (role ${row.role})`,
        false,
      );
    const policy = ownValue(
      ownValue(sel.infra.capabilities, row.capability),
      row.purpose,
    );
    if (platform.authorization === "iam" && policy)
      checkValue(
        policy,
        row.selection,
        `${loc}.capabilities.${row.capability}.${row.purpose} (role ${row.role})`,
        false,
      );
  }
  const derivedChildren = deriveAccessFor(stack, groups);
  for (const [path, child] of all) {
    if (!path.includes(".")) continue;
    for (const capability of Object.keys(child.infra.capabilities))
      if (
        !derivedChildren.grants.some(
          (grant) =>
            grant.selection === path && grant.capability === capability,
        )
      )
        fail(
          `${path}.infra.capabilities.${capability}`,
          "Child capability has no active parent-role requirement and cannot be delivered",
        );
    for (const [index, binding] of child.infra.bindings.entries()) {
      if (
        !derivedChildren.bindings.some(
          (item) => item.selection === path && item.binding === binding,
        )
      )
        fail(
          `${path}.infra.bindings.${index}`,
          "Child binding has no active parent-role requirement and cannot be delivered",
        );
      if (
        platform.bindingAuthorization === "presence" &&
        (binding.requireScopedCapabilities ?? []).some((capability) =>
          derivedChildren.grants.some(
            (grant) =>
              grant.selection === path && grant.capability === capability,
          ),
        )
      )
        fail(
          `${path}.infra.bindings.${index}`,
          "Child capability requires enforced scope; whole-resource binding cannot enforce it",
        );
    }
  }
  for (const grant of deriveAccessFor(stack, groups).grants) {
    if (
      grant.selection.includes(".") &&
      platform.authorization === "iam" &&
      !grant.policyOutput &&
      !(
        all.get(grant.selection)?.manifest.adapterAuthorization ===
          "secret-binding" &&
        all
          .get(grant.selection)
          ?.infra.bindings.some(
            (binding) =>
              binding.kind === "secret" &&
              binding.purpose === grant.purpose &&
              (!binding.capabilities ||
                binding.capabilities.includes(grant.capability)),
          )
      )
    )
      fail(
        `${grant.selection}.infra.capabilities.${grant.capability}.${grant.purpose}`,
        `Child capability for function ${grant.functionId} requires an IAM policy`,
      );
  }
  for (const scoped of deriveAccessFor(stack, groups).bindings) {
    checkValue(
      scoped.binding.value,
      scoped.selection,
      `${scoped.selection}.infra.bindings.${scoped.binding.name} (function ${scoped.functionId})`,
      true,
    );
    const key = `${scoped.functionId}:${scoped.binding.name}`;
    const previous = names.get(key);
    const loc = `${scoped.selection}.infra.bindings`;
    if (previous)
      fail(loc, `Duplicate binding ${scoped.binding.name} in function`);
    else names.set(key, loc);
  }
  const topics = stack.queue.infra.topics;
  if (!topics) fail("queue.infra.topics", "Queue must map core topics");
  else {
    const keys = Object.keys(topics.routes);
    for (const topic of TOPICS)
      if (
        (topic !== "record" || stack.recordMode === "grouped") &&
        !ownValue(topics.routes, topic)
      )
        fail(`queue.infra.topics.${topic}`, "Missing topic route");
    for (const key of keys)
      if (!TOPICS.includes(key as RoutedTopic))
        fail(`queue.infra.topics.${key}`, "Unknown topic");
    const physical: string[] = [];
    for (const [topic, route] of Object.entries(topics.routes)) {
      if (topic !== "record") physical.push(route.physical);
      const base = ownValue(TOPIC_ROUTES, topic);
      const contract = base && {
        ...base,
        ...topicRoute(
          topic as RoutedTopic,
          platform.compute,
          dedicatesArchiveRole(platform),
        ),
      };
      if (
        contract &&
        featureEnabled(stack, contract.feature, contract.milestone) &&
        // `validateAlerts` already rejected alerts on a platform that cannot run the notifier.
        !(topic === "notifications" && platform.supportsAlerts !== true)
      ) {
        roleExists(contract.consumer, `queue.infra.topics.${topic}.consumer`);
        for (const producer of topicProducers(
          stack,
          topic as RoutedTopic,
          contract.producers,
        ))
          roleExists(producer, `queue.infra.topics.${topic}.producer`);
      }
      if (!Object.hasOwn(stack.queue.infra.resources, route.physical))
        fail(
          `queue.infra.topics.${topic}`,
          `Unknown queue resource ${route.physical}`,
        );
      else if (
        platform.authorization !== "none" &&
        !isOutputRef(ownValue(stack.queue.infra.resources, route.physical)) &&
        !literalQueueName(
          ownValue(stack.queue.infra.resources, route.physical),
          platform.literalQueueNamePattern,
        )
      )
        fail(
          `queue.infra.topics.${topic}`,
          "Queue resource requires an output reference",
        );
      const binding = stack.queue.infra.bindings.find(
        (item) => item.name === route.producerBinding,
      );
      if (
        platform.authorization !== "none" &&
        contract &&
        featureEnabled(stack, contract.feature, contract.milestone) &&
        !binding
      )
        fail(
          `queue.infra.topics.${topic}.producerBinding`,
          "Missing producer binding",
        );
      if (
        route.producerBinding &&
        (!binding || binding.purpose !== route.physical)
      )
        fail(
          `queue.infra.topics.${topic}.producerBinding`,
          "Unknown producer binding for queue resource",
        );
      if (
        binding?.capabilities &&
        !binding.capabilities.includes(QUEUE_CAPABILITIES.producer)
      )
        fail(
          `queue.infra.topics.${topic}.producerBinding`,
          "Producer binding does not support the producer capability",
        );
      if (
        platform.authorization === "bindings" &&
        contract &&
        featureEnabled(stack, contract.feature, contract.milestone) &&
        binding?.kind !== "platform" &&
        !(
          binding &&
          (platform.presenceBindingKinds as string[] | undefined)?.includes(
            binding.kind,
          )
        )
      )
        fail(
          `queue.infra.topics.${topic}.producerBinding`,
          "Binding authorization requires a platform binding",
        );
    }
    const dedicated = dedicatesArchiveRole(platform);
    if (stack.platform.manifest.compute === "function" || dedicated) {
      // A physical queue has one event-source mapping, so every topic on it must be consumed by
      // the same function (the archive role consumes `archive.project`, D6).
      const owners = groups;
      const owner = (role: FunctionRole) =>
        owners.find((fn) => fn.roles.includes(role))?.id;
      const consumers = new Map<string, Set<string | undefined>>();
      for (const [topic, route] of Object.entries(topics.routes)) {
        const base = ownValue(TOPIC_ROUTES, topic);
        if (!base || !featureEnabled(stack, base.feature, base.milestone))
          continue;
        const set = consumers.get(route.physical) ?? new Set();
        set.add(
          owner(
            topicRoute(topic as RoutedTopic, platform.compute, dedicated)
              .consumer,
          ),
        );
        consumers.set(route.physical, set);
      }
      for (const [queue, set] of consumers)
        if (set.size > 1)
          fail(
            "queue.infra.topics",
            `Queue ${queue} carries topics consumed by different functions; use a per-topic queue`,
          );
    }
    if (topics.mode === "shared" && new Set(physical).size > 1)
      fail(
        "queue.infra.topics",
        "Shared topics must use the same physical queue",
      );
    if (
      topics.mode === "per-topic" &&
      new Set(physical).size !== physical.length
    )
      fail("queue.infra.topics", "Per-topic queues must be distinct");
  }
  if (stack.recordMode === "grouped") {
    if (!functions.roles.includes("record"))
      fail(
        "platform.config.roles",
        "Grouped recording requires the record role",
      );
    if (stack.store.manifest.capabilities.recordEvents !== true)
      fail(
        "store.capabilities.recordEvents",
        "Grouped recording requires batched recordEvents",
      );
    const route = topics?.routes.record;
    if (
      route?.grouping !== "per-key-serial" ||
      stack.queue.manifest.capabilities.grouping !== "per-key-serial"
    )
      fail(
        "queue.infra.topics.record",
        "Grouped recording requires per-key serial delivery",
      );
    if (
      route &&
      Object.entries(topics?.routes ?? {}).some(
        ([name, other]) =>
          name !== "record" && other.physical === route.physical,
      )
    )
      fail(
        "queue.infra.topics.record",
        "Record delivery requires its own physical queue",
      );
  }
  if (stack.recordMode !== "grouped" && functions.roles.includes("record"))
    fail("platform.config.roles", "The record role requires grouped recording");
  if (
    stack.queue.manifest.capabilities.delivery === "pull" &&
    platform.compute === "function"
  )
    fail("queue", "Pull-only queues require long-lived compute");
  for (const [kind, required] of Object.entries(stack.requirements ?? {})) {
    const sel = all.get(kind);
    if (!sel && Object.keys(required).length === 0)
      fail(`${kind}.capabilities`, "Unknown selection");
    for (const [cap, expected] of Object.entries(required))
      if (!sel || ownValue(sel.manifest.capabilities, cap) !== expected)
        fail(`${kind}.capabilities.${cap}`, `Requires ${String(expected)}`);
  }
  // The platform consumes these derived values and is built after all adapters.
  const access = deriveAccessFor(stack, groups);
  for (const item of [...access.grants, ...access.bindings])
    if (item.selection !== "platform")
      moduleGraph.get("platform")?.add(item.selection);
  if (topics) moduleGraph.get("platform")?.add("queue");
  for (const path of all.keys())
    if (path !== "platform") graph.get("platform")?.add(path);
  function topological(
    edges: Map<string, Set<string>>,
    label: string,
  ): string[] {
    const order: string[] = [];
    const visited = new Set<string>(),
      active = new Set<string>();
    function visit(path: string) {
      if (active.has(path)) {
        fail(path, `${label} dependency cycle`);
        return;
      }
      if (visited.has(path)) return;
      active.add(path);
      for (const dep of [...(edges.get(path) ?? [])].sort()) visit(dep);
      active.delete(path);
      visited.add(path);
      order.push(path);
    }
    for (const path of all.keys()) visit(path);
    return order;
  }
  topological(moduleGraph, "Module");
  const order = topological(graph, "Runtime");
  return { issues, resolved: stack, order };
}
/** The `kvPersistence` a KV selection declares; an adapter that says nothing is `unknown`. */
export function kvPersistenceOf(selection: AdapterSelection): KvPersistence {
  const value = ownValue(selection.manifest.capabilities, "kvPersistence");
  return value === "persistent" || value === "volatile" ? value : "unknown";
}
/**
 * Non-fatal findings of a stack, which `validateStack` does not report. Today: the durable KV
 * group (erasure suppression and drain markers, the project id counter) served by an explicit
 * `durableKv` that is volatile or declares no persistence (without `durableKv` the group is
 * served by the active store, which is always persistent), and `alerts.lastTriggered: "always"`
 * where the durable KV is reachable only from a VPC the platform attaches selectively.
 */
export function stackWarnings(input: StackConfig): StackValidationIssue[] {
  const stack = input;
  const warnings: StackValidationIssue[] = [];
  if (stack.alerts?.lastTriggered === "always" && durableKvJoinsVpc(stack))
    warnings.push({
      path: "alerts.lastTriggered",
      message:
        "alerts.lastTriggered is always, so the notifier holds the durable KV and joins the VPC: its alert webhooks then need a NAT gateway (Cloud NAT on Cloud Run with vpcEgress all-traffic) to reach the channel hosts. Use when-reachable to keep the notifier outside the VPC (the rules API then shows lastTriggered as null).",
    });
  if (
    stack.platform.manifest.releaseNeedsRole === true &&
    !(stack.platform.config as PlatformConfig | undefined)?.roles?.includes(
      "release",
    )
  )
    warnings.push({
      path: "platform.config.roles",
      message: `sourcemap uploads need the release role on platform ${stack.platform.manifest.id}: its API holds no blob write grant, so the API answers release uploads (sentry-cli sourcemaps upload) with 503 until release is added to the roles.`,
    });
  if (!stack.durableKv) return warnings;
  const persistence = kvPersistenceOf(stack.durableKv);
  if (persistence === "persistent") return warnings;
  const id = stack.durableKv.manifest.id;
  const why =
    persistence === "volatile"
      ? `${id} does not persist its data`
      : `${id} does not declare whether it persists its data`;
  return [
    ...warnings,
    {
      path: "durableKv",
      message: `the durable KV group holds the erasure suppression list and drain markers and the project id counter, and ${why}: a restart or eviction can lose them. Select a persistent backend as durableKv, or omit durableKv so the active store serves the group.`,
    },
  ];
}
export function validateStack(stack: unknown): StackValidationIssue[] {
  if (
    typeof stack === "object" &&
    stack !== null &&
    resolvedOrders.has(stack as StackConfig)
  )
    return [];
  return inspect(stack).issues;
}
/** Validates and resolves configuration defaults without resolving Terraform or runtime references. */
export function resolveStack(stack: unknown): ResolvedStack {
  if (
    typeof stack === "object" &&
    stack !== null &&
    resolvedOrders.has(stack as StackConfig)
  )
    return stack as ResolvedStack;
  const result = inspect(stack);
  if (result.issues.length || !result.resolved)
    throw new Error(
      `Invalid stack: ${result.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  const snapshot = frozenSnapshot({
    ...result.resolved,
    [resolvedMarker]: true as const,
  });
  resolvedOrders.set(snapshot, result.order ?? []);
  return snapshot;
}
/** Whether a value came out of `resolveStack` of this module instance, another copy of core, or neither. */
export function stackOrigin(
  value: unknown,
): "this-core" | "other-core" | "unresolved" {
  if (typeof value !== "object" || value === null || !(resolvedMarker in value))
    return "unresolved";
  return resolvedOrders.has(value as unknown as StackConfig)
    ? "this-core"
    : "other-core";
}
export function constructionOrder(stack: StackConfig): string[] {
  const cached = resolvedOrders.get(stack);
  if (cached) return [...cached];
  const result = inspect(stack);
  if (result.issues.length || !result.order)
    throw new Error(
      `Invalid stack: ${result.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  return result.order;
}
export function defineStack<T extends StackConfig>(
  stack: T,
): T & ResolvedStack {
  return resolveStack(stack) as T & ResolvedStack;
}

export type DerivedTrigger =
  | {
      kind: "queue";
      functionId: string;
      physical: string;
      role: FunctionRole;
      resource: InfraValue;
      topics: RoutedTopic[];
      settings: import("./stack-model.js").QueueTriggerSettings;
    }
  | {
      kind: "cron";
      functionId: string;
      name: string;
      schedule: string;
      role: FunctionRole;
    };
/** Queue and cron triggers share the same derivation as the platform deployment view. */
export function deriveTriggers(input: StackConfig): DerivedTrigger[] {
  const view = deriveDeployment(input);
  return view.triggers.map((trigger) => {
    if (trigger.kind === "queue") {
      const first = trigger.topics[0];
      if (!first) throw new Error("Queue trigger has no topics");
      return {
        ...trigger,
        role: topicRoute(
          first,
          resolveStack(input).platform.manifest.compute,
          dedicatesArchiveRole(resolveStack(input).platform.manifest),
        ).consumer,
      };
    }
    const job = CRON_JOBS.find((item) => item.name === trigger.name);
    if (!job) throw new Error(`Unknown cron job ${trigger.name}`);
    const stack = resolveStack(input);
    return {
      ...trigger,
      role: cronJobRole(
        job,
        !!stack.archive && dedicatesArchiveRole(stack.platform.manifest),
      ),
    };
  });
}

/**
 * Cross-field rules of the token issuer (TI-c). The `issuer` role and the `signer` selection exist
 * together or not at all: a role without a signer could not sign, and a signer without the role
 * would be a key (or a grant) delivered to nothing, so both are rejected rather than ignored. The
 * role is always HTTP-exposed (its own origin) and the platform must be able to run it.
 */
function validateIssuer(
  stack: StackConfig,
  platformSupportsIssuer: boolean,
  functions: PlatformConfig,
  fail: (path: string, message: string) => void,
): void {
  const role = functions.roles.includes("issuer");
  if (!role && !stack.signer) return;
  if (!platformSupportsIssuer) {
    fail(
      role ? "platform.config.roles" : "signer",
      `Platform ${stack.platform.manifest.id} does not deploy the issuer role through the stack (a standalone stack sets tokenIssuer instead)`,
    );
    return;
  }
  if (role && !stack.signer)
    fail("signer", "The issuer role requires a signer selection");
  if (!role && stack.signer)
    fail(
      "platform.config.roles",
      "A signer selection requires the issuer role",
    );
  if (role && !(functions.http ?? []).includes("issuer"))
    fail(
      "platform.config.http",
      "The issuer role serves its own origin: add issuer to http",
    );
}

/**
 * Cross-field rules of the optional `release` role (R2a): the platform must be able to run it, and
 * it is always HTTP-exposed (it serves its own origin, since sentry-cli takes a root URL only).
 */
function validateRelease(
  platformSupportsRelease: boolean,
  stack: StackConfig,
  functions: PlatformConfig,
  fail: (path: string, message: string) => void,
): void {
  if (!functions.roles.includes("release")) return;
  if (!platformSupportsRelease) {
    fail(
      "platform.config.roles",
      `Platform ${stack.platform.manifest.id} does not deploy the release role`,
    );
    return;
  }
  if (!(functions.http ?? []).includes("release"))
    fail(
      "platform.config.http",
      "The release role serves its own origin: add release to http",
    );
}

/**
 * Cross-field rules of `alerts`. Alerts need a platform that can run the notifier (rejected, not
 * ignored, where it cannot: notifications nothing delivers would be a silent degradation), the
 * `notifier` role; `features.notifications` is not a way to switch the topic on without a consumer.
 * Standalone (M7b) and the function platforms (M7d) support alerts.
 */
function validateAlerts(
  stack: StackConfig,
  platformSupportsAlerts: boolean,
  functions: PlatformConfig,
  fail: (path: string, message: string) => void,
): void {
  if (!stack.alerts) {
    if (stack.features?.notifications === true)
      fail(
        "features.notifications",
        "Notifications are produced by alerts: define the alerts section instead of the flag",
      );
    if (functions.roles.includes("notifier"))
      fail("platform.config.roles", "The notifier role requires alerts");
    return;
  }
  if (!platformSupportsAlerts) {
    fail(
      "alerts",
      `Platform ${stack.platform.manifest.id} cannot run the notifier yet`,
    );
    return;
  }
  if (!functions.roles.includes("notifier"))
    fail("platform.config.roles", "Alerts require the notifier role");
  // The notifier reads channel references through the same secret source as the subject index, so
  // the platform's `secretReference` pattern applies to them too.
  const refs: [string, string][] = [];
  for (const [name, channel] of Object.entries(stack.alerts.channels))
    for (const [field, ref] of [
      ["urlRef", channel.urlRef],
      ["signingSecretRef", channel.signingSecretRef],
    ] as const)
      if (ref !== undefined)
        refs.push([`alerts.channels.${name}.${field}`, ref]);
  checkSecretReferences(stack, refs, fail);
}
/**
 * The platform's secret source reads each reference as it understands it; one it cannot read would
 * fail at the first read, so it is rejected here. A platform without `secretReference` accepts any.
 */
function checkSecretReferences(
  stack: StackConfig,
  refs: readonly (readonly [string, string])[],
  fail: (path: string, message: string) => void,
): void {
  const manifest = stack.platform.manifest;
  const reference = manifest.secretReference;
  if (!reference) return;
  const pattern = new RegExp(reference.pattern);
  for (const [path, ref] of refs) {
    if (!pattern.test(ref))
      fail(
        path,
        `Platform ${manifest.id} reads a secret reference as ${reference.description} (got ${JSON.stringify(ref)})`,
      );
    else if (manifest.reservedBindings.includes(ref))
      fail(path, `Secret name ${ref} is reserved by the platform`);
  }
}

/** Cross-field rules of `subjectIndex` that the schema cannot express. */
function validateSubjectIndex(
  stack: StackConfig,
  fail: (path: string, message: string) => void,
): void {
  const config = stack.subjectIndex;
  if (!config) return;
  const ids = new Set<string>();
  for (const [index, pepper] of config.peppers.entries()) {
    if (ids.has(pepper.id))
      fail(`subjectIndex.peppers.${index}.id`, "Duplicate pepper id");
    ids.add(pepper.id);
  }
  checkSecretReferences(
    stack,
    [
      ["subjectIndex.suppressionSecretId", config.suppressionSecretId],
      ...config.peppers.map((pepper, index): [string, string] => [
        `subjectIndex.peppers.${index}.secretId`,
        pepper.secretId,
      ]),
    ],
    fail,
  );
  if (!ids.has(config.writePepper))
    fail("subjectIndex.writePepper", "The write pepper must be one of peppers");
  for (const [field, mode] of Object.entries(config.fields ?? {}))
    if (mode.storage === "reduced" && mode.index === "none")
      fail(
        `subjectIndex.fields.${field}`,
        "Reduced storage needs the hmac index: a digest that is not indexed cannot be matched",
      );
}
