import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AdapterSelection,
  alertsStackSchema,
  artifact,
  bindingsForRoles,
  buildValue,
  configReference,
  constructionOrder,
  defineStack,
  deployedPlan,
  deriveAccess,
  deriveDeployment,
  deriveTriggers,
  env,
  escapeTerraformLiteral,
  type FunctionRole,
  generationEnv,
  isArtifactRef,
  isEnvRef,
  isInfraRef,
  isOutputRef,
  isStackRef,
  isVariableRef,
  out,
  output,
  type PortKind,
  physicalFunctions,
  planAlerts,
  REF,
  resolveStack,
  type StackConfig,
  type SubjectIndexStackConfig,
  selections,
  stackValue,
  stackWarnings,
  terraformLiteral,
  terraformVariableType,
  validateStack,
  variable,
} from "./index.js";
import { PORT_REQUIREMENTS } from "./stack-requirements.js";

const roles = ["ingest", "api", "consumer", "cron"] as const;
const route = () => ({ physical: "shared", producerBinding: "QUEUE_URL" });
const selection = (kind: PortKind): AdapterSelection => ({
  manifest: {
    id: kind,
    kind,
    runtimes: ["node"],
    requires: [],
    configSchema: z.object({ enabled: z.boolean().default(true) }),
    capabilities:
      kind === "store"
        ? {
            textSearch: false,
            recordEvents: false,
            issueStats: true,
            tagFacets: true,
            lastSeenRangeOnOtherSort: false,
            deleteStrategy: "explicit",
          }
        : kind === "queue"
          ? {
              delivery: "push",
              grouping: "none",
              maxBytes: 100,
              delay: true,
              dlq: false,
              visibilityTimeout: true,
            }
          : {},
  },
  config: {},
  runtimeModule: `@test/${kind}`,
  infra: {
    module: {
      provider: kind === "queue" ? "local" : "aws",
      component: kind,
      outputs: { arn: "string", policy: "json-document" },
    },
    inputs: () => ({}),
    bindings:
      kind === "queue"
        ? [
            {
              name: "QUEUE_URL",
              kind: "env",
              purpose: "shared",
              value: out("arn"),
            },
          ]
        : [],
    capabilities:
      kind === "queue"
        ? {
            produce: { shared: out("policy") },
            consume: { shared: out("policy") },
          }
        : kind === "store"
          ? {
              "key-read": { primary: out("policy") },
              "project-read": { primary: out("policy") },
              "release-read": { primary: out("policy") },
              read: { primary: out("policy") },
              write: { primary: out("policy") },
              delete: { primary: out("policy") },
              "metadata-delete": { primary: out("policy") },
            }
          : kind === "blob"
            ? Object.fromEntries(
                ["read", "write", "delete", "list"].map((capability) => [
                  capability,
                  { primary: out("policy"), staging: out("policy") },
                ]),
              )
            : kind === "kv"
              ? {
                  read: { primary: out("policy") },
                  write: { primary: out("policy") },
                }
              : kind === "archive"
                ? {
                    read: { primary: out("policy") },
                    write: { primary: out("policy") },
                    delete: { primary: out("policy") },
                  }
                : {},
    resources:
      kind === "queue"
        ? { shared: out("arn") }
        : { primary: out("arn"), staging: out("arn") },
    ...(kind === "queue"
      ? {
          topics: {
            mode: "shared",
            routes: {
              ingest: route(),
              "archive.project": route(),
              notifications: route(),
            },
          },
        }
      : {}),
  },
});
function stack(): StackConfig {
  return {
    name: "test",
    providers: {
      aws: {
        source: "hashicorp/aws",
        version: "~> 6.0",
        region: "example-region",
        tags: { purpose: "test" },
      },
    },
    variables: { SECRET: { type: "string", sensitive: true } },
    platform: {
      ...selection("platform"),
      manifest: {
        ...selection("platform").manifest,
        kind: "platform",
        runtime: "node",
        compute: "function",
        provides: [],
        authorization: "iam",
        bindingKinds: ["env", "secret"],
        configReferenceKinds: ["env", "variable"],
        reservedBindings: [],
        configSchema: z
          .object({
            roles: z.array(z.enum([...roles, "archive", "notifier"])),
            split: z.array(z.enum([...roles, "archive", "notifier"])),
          })
          .passthrough(),
      },
      config: { roles: [...roles], split: [...roles] },
    },
    store: selection("store"),
    queue: selection("queue"),
    blob: selection("blob"),
    kv: selection("kv"),
  };
}
it("enforces a platform's stack-name prefix rule without changing other platforms", () => {
  const v = stack();
  v.name = "9stack";
  expect(validateStack(v).filter((issue) => issue.path === "name")).toEqual([]);
  v.platform.manifest.stackNameStartsWithLetter = true;
  expect(validateStack(v)).toContainEqual({
    path: "name",
    message: `Stack name must start with a lowercase letter for platform ${v.platform.manifest.id}`,
  });
  v.name = "a9stack";
  expect(validateStack(v).filter((issue) => issue.path === "name")).toEqual([]);
});
it("derives grouped routes and rejects unsupported stores, queues and role mappings", () => {
  const v = stack();
  v.recordMode = "grouped";
  v.platform.manifest.configSchema = z
    .object({ roles: z.array(z.string()), split: z.array(z.string()) })
    .passthrough();
  v.platform.config = {
    roles: [...roles, "record"],
    split: [...roles, "record"],
  };
  v.store.manifest.capabilities.recordEvents = true;
  v.queue.manifest.capabilities.grouping = "per-key-serial";
  v.queue.infra.resources.record_queue = out("arn");
  v.queue.infra.capabilities.produce.record_queue = out("policy");
  v.queue.infra.capabilities.consume.record_queue = out("policy");
  v.queue.infra.bindings.push({
    name: "RECORD_QUEUE",
    kind: "env",
    purpose: "record_queue",
    value: out("arn"),
  });
  const routes = topics(v).routes;
  routes.record = {
    physical: "record_queue",
    producerBinding: "RECORD_QUEUE",
    grouping: "per-key-serial",
  };
  expect(validateStack(v)).toEqual([]);
  const grants = deriveAccess(v).grants;
  expect(grants).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        functionId: "consumer",
        selection: "queue",
        capability: "produce",
        purpose: "record_queue",
      }),
      expect.objectContaining({
        functionId: "record",
        selection: "queue",
        capability: "consume",
        purpose: "record_queue",
      }),
      expect.objectContaining({
        functionId: "record",
        selection: "store",
        capability: "write",
      }),
    ]),
  );
  // Only the debug-ID owner read for symbolication, never store read or write.
  expect(
    grants
      .filter(
        (grant) =>
          grant.functionId === "consumer" && grant.selection === "store",
      )
      .map((grant) => grant.capability),
  ).toEqual(["release-read"]);
  expect(
    deriveTriggers(v).some(
      (trigger) =>
        trigger.kind === "queue" &&
        trigger.role === "record" &&
        trigger.topics.includes("record"),
    ),
  ).toBe(true);
  v.store.manifest.capabilities.recordEvents = false;
  expect(
    validateStack(v).some(
      (issue) => issue.path === "store.capabilities.recordEvents",
    ),
  ).toBe(true);
  v.store.manifest.capabilities.recordEvents = true;
  v.queue.manifest.capabilities.grouping = "none";
  expect(
    validateStack(v).some(
      (issue) => issue.path === "queue.infra.topics.record",
    ),
  ).toBe(true);
  v.queue.manifest.capabilities.grouping = "per-key-serial";
  routes.record.physical = "shared";
  expect(
    validateStack(v).some((issue) =>
      issue.message.includes("own physical queue"),
    ),
  ).toBe(true);
});
/**
 * An archive on the function-platform fixture: the archive role is added by validation, and its
 * topic needs a queue of its own (one event-source mapping serves one function).
 */
function withArchive(v: StackConfig): StackConfig {
  v.archive = selection("archive");
  v.archive.manifest.capabilities = { rowDelete: "copy-on-write" };
  const queue = v.queue.infra;
  for (const key of ["archive_project", "notifications"]) {
    queue.resources[key] = out("arn");
    queue.capabilities.produce = {
      ...queue.capabilities.produce,
      [key]: out("policy"),
    };
    queue.capabilities.consume = {
      ...queue.capabilities.consume,
      [key]: out("policy"),
    };
    queue.bindings.push({
      name: `Q_${key.toUpperCase()}`,
      kind: "env",
      purpose: key,
      value: out("arn"),
    });
  }
  const mapping = queue.topics;
  if (!mapping) throw new Error("Missing topic mapping");
  mapping.mode = "per-topic";
  mapping.routes["archive.project"] = {
    physical: "archive_project",
    producerBinding: "Q_ARCHIVE_PROJECT",
  };
  mapping.routes.notifications = {
    physical: "notifications",
    producerBinding: "Q_NOTIFICATIONS",
  };
  // Six times the archive role's default 300 s timeout.
  mapping.settings = {
    ...mapping.settings,
    archive_project: { visibilityTimeoutSec: 1800 },
  };
  return v;
}
const SUBJECT_SECTION = {
  suppressionSecretId:
    "arn:aws:secretsmanager:eu-west-1:123456789012:secret:suppress-AbCdEf",
  peppers: [
    {
      id: "p1",
      secretId:
        "arn:aws:secretsmanager:eu-west-1:123456789012:secret:pepper-1-AbCdEf",
    },
  ],
  writePepper: "p1",
};
/** A stack with a `subjectIndex` section whose blob and KV adapters offer the erasure grants. */
function withSubjectIndex(
  v: StackConfig,
  section: SubjectIndexStackConfig = SUBJECT_SECTION,
): StackConfig {
  v.subjectIndex = structuredClone(section);
  for (const capability of Object.values(v.blob.infra.capabilities))
    capability["subject-index"] = out("policy");
  v.blob.infra.resources["subject-index"] = out("arn");
  v.kv.infra.capabilities.delete = { primary: out("policy") };
  return v;
}
function topics(v: StackConfig) {
  const value = v.queue.infra.topics;
  if (!value) throw new Error("Missing topic mapping");
  return value;
}
/** M7a: alerts switch the `notifications` topic on and add the always-split notifier role. */
function withAlerts(v: StackConfig): StackConfig {
  v.platform.manifest.supportsAlerts = true;
  v.alerts = {
    channels: { ops: { type: "slack", urlRef: "errtraq/alerts/ops-url" } },
  };
  return v;
}
function keyedQueue(
  mode: "shared" | "per-topic",
  withArchiveSelected = true,
  withAlertsSelected = mode === "per-topic",
): StackConfig {
  const v = stack();
  // A shared queue cannot carry the notifier's topic: its consumer is a different function.
  if (withAlertsSelected) withAlerts(v);
  if (withArchiveSelected) withArchive(v);
  const keys =
    mode === "shared" ? ["shared"] : ["events", "archive", "notifications"];
  const physical = mode === "shared" ? ["shared", "shared", "shared"] : keys;
  const [events, archive, notifications] = physical;
  if (!events || !archive || !notifications) throw new Error("Invalid fixture");
  v.queue.infra.module.outputs = {
    queues: { map: { map: "string" } },
    policies: { map: { map: "json-document" } },
    unused: "string",
  };
  v.queue.infra.resources = Object.fromEntries(
    keys.map((key) => [key, out("queues", key, "arn")]),
  );
  v.queue.infra.capabilities = {
    produce: Object.fromEntries(
      keys.map((key) => [key, out("policies", "produce", key)]),
    ),
    consume: Object.fromEntries(
      keys.map((key) => [key, out("policies", "consume", key)]),
    ),
  };
  v.queue.infra.bindings = keys.map((key) => ({
    name: `Q_${key.toUpperCase()}`,
    kind: "env",
    purpose: key,
    capabilities: ["produce"],
    value: out("queues", key, "url"),
  }));
  v.queue.infra.topics = {
    mode,
    routes: {
      ingest: {
        physical: events,
        producerBinding: `Q_${events.toUpperCase()}`,
      },
      "archive.project": {
        physical: archive,
        producerBinding: `Q_${archive.toUpperCase()}`,
      },
      notifications: {
        physical: notifications,
        producerBinding: `Q_${notifications.toUpperCase()}`,
      },
    },
    // Six times the archive role's default 300 s timeout, and the notifier's 30 s.
    ...(mode === "per-topic" && (withArchiveSelected || withAlertsSelected)
      ? {
          settings: {
            ...(withArchiveSelected
              ? { [archive]: { visibilityTimeoutSec: 1800 } }
              : {}),
            ...(withAlertsSelected
              ? { [notifications]: { visibilityTimeoutSec: 180 } }
              : {}),
          },
        }
      : {}),
  };
  return v;
}
describe("conditional rate rejection access", () => {
  it("scopes KV grants and bindings to the roles that enforce each limit", () => {
    for (const mode of ["direct", "grouped"] as const) {
      for (const limits of ["none", "issue", "new", "both"] as const) {
        const v = stack();
        v.recordMode = mode;
        if (mode === "grouped") {
          v.platform.manifest.configSchema = z
            .object({ roles: z.array(z.string()), split: z.array(z.string()) })
            .passthrough();
          v.platform.config = {
            roles: [...roles, "record"],
            split: [...roles, "record"],
          };
          v.store.manifest.capabilities.recordEvents = true;
          v.queue.manifest.capabilities.grouping = "per-key-serial";
          v.queue.infra.resources.record_queue = out("arn");
          v.queue.infra.capabilities.produce.record_queue = out("policy");
          v.queue.infra.capabilities.consume.record_queue = out("policy");
          v.queue.infra.bindings.push({
            name: "RECORD_QUEUE",
            kind: "env",
            purpose: "record_queue",
            value: out("arn"),
          });
          topics(v).routes.record = {
            physical: "record_queue",
            producerBinding: "RECORD_QUEUE",
            grouping: "per-key-serial",
          };
        }
        v.store.infra.bindings.push({
          name: "STORE_TABLE",
          kind: "env",
          purpose: "primary",
          value: out("arn"),
        });
        v.kv.infra.bindings.push({
          name: "KV_TABLE",
          kind: "env",
          purpose: "primary",
          value: out("arn"),
        });
        v.rateRejection = {
          ...(limits === "issue" || limits === "both"
            ? { issueRateLimit: { events: 1, windowSec: 60 } }
            : {}),
          ...(limits === "new" || limits === "both"
            ? { newIssueCap: { issues: 1, windowSec: 60 } }
            : {}),
        };
        const consumer =
          limits === "issue" ||
          limits === "both" ||
          (mode === "direct" && limits === "new");
        const record =
          mode === "grouped" && (limits === "new" || limits === "both");
        const access = deriveAccess(v);
        for (const [role, expected] of [
          ["consumer", consumer],
          ["record", record],
        ] as const) {
          expect(
            access.grants
              .filter((g) => g.functionId === role && g.selection === "kv")
              .map((g) => g.capability)
              .sort(),
          ).toEqual(expected ? ["read", "write"] : []);
          expect(
            access.bindings.some(
              (b) =>
                b.functionId === role &&
                b.selection === "kv" &&
                b.binding.name === "KV_TABLE",
            ),
          ).toBe(expected);
        }
        const apiEnabled = limits !== "none";
        expect(
          access.grants
            .filter((g) => g.functionId === "api" && g.selection === "kv")
            .map((g) => g.capability),
        ).toEqual(apiEnabled ? ["read"] : []);
        expect(
          access.bindings.some(
            (b) =>
              b.functionId === "api" &&
              b.selection === "kv" &&
              b.binding.name === "KV_TABLE",
          ),
        ).toBe(apiEnabled);
        // Grouped consumers read debug-ID owners for symbolication (`release-read`) and project
        // records only for the per-issue limit; they never hold store read or write grants.
        // Direct consumers keep the full store grants.
        const storeCaps = access.grants
          .filter((g) => g.functionId === "consumer" && g.selection === "store")
          .map((g) => g.capability)
          .sort();
        const wantsProjectRead =
          mode === "grouped" && (limits === "issue" || limits === "both");
        expect(storeCaps).toEqual(
          mode === "direct"
            ? ["read", "write"]
            : wantsProjectRead
              ? ["project-read", "release-read"]
              : ["release-read"],
        );
        expect(
          access.bindings.some(
            (b) =>
              b.functionId === "consumer" &&
              b.selection === "store" &&
              b.binding.name === "STORE_TABLE",
          ),
        ).toBe(true);
        // No other role gains project-read.
        expect(
          access.grants.filter((g) => g.capability === "project-read").length,
        ).toBe(wantsProjectRead ? 1 : 0);
      }
    }
  });
});
it("requires explicit store batching and queue grouping declarations", () => {
  const v = stack();
  delete v.store.manifest.capabilities.recordEvents;
  delete v.queue.manifest.capabilities.grouping;
  const issues = validateStack(v);
  expect(issues).toContainEqual({
    path: "store.manifest.capabilities.recordEvents",
    message: "Missing or invalid capability",
  });
  expect(issues).toContainEqual({
    path: "queue.manifest.capabilities.grouping",
    message: "Missing or invalid capability",
  });
  v.store.manifest.capabilities.recordEvents = false;
  v.queue.manifest.capabilities.grouping = "none";
  expect(validateStack(v)).toEqual([]);
});
it("requires explicit statistics capability declarations", () => {
  const v = stack();
  delete v.store.manifest.capabilities.issueStats;
  delete v.store.manifest.capabilities.tagFacets;
  const issues = validateStack(v);
  expect(issues).toContainEqual({
    path: "store.manifest.capabilities.issueStats",
    message: "Missing or invalid capability",
  });
  expect(issues).toContainEqual({
    path: "store.manifest.capabilities.tagFacets",
    message: "Missing or invalid capability",
  });
});
describe("infrastructure model", () => {
  it("validates and preserves disabled rate-rejection settings", () => {
    const v = { ...stack(), rateRejection: { onKvFailure: "retry" as const } };
    const resolved = resolveStack(v);
    expect(resolved.rateRejection).toEqual({ onKvFailure: "retry" });
    expect(deployedPlan(resolved, "consumer").rateRejection).toEqual({
      onKvFailure: "retry",
    });
    expect(
      resolveStack({ ...stack(), rateRejection: {} }).rateRejection,
    ).toEqual({ onKvFailure: "allow" });
    for (const rateRejection of [
      { issueRateLimit: { events: 1, windowSec: 60 } },
      { newIssueCap: { issues: 1, windowSec: 60 } },
    ])
      expect(validateStack({ ...stack(), rateRejection })).toEqual([]);
    for (const rateRejection of [
      { issueRateLimit: { events: 0, windowSec: 60 } },
      { issueRateLimit: { events: 1, windowSec: 86401 } },
      { newIssueCap: { issues: 1.5, windowSec: 60 } },
      { onKvFailure: "ignore" },
    ])
      expect(
        validateStack({ ...stack(), rateRejection } as unknown as StackConfig)
          .length,
      ).toBeGreaterThan(0);
  });
  it("checks declared child kinds and detects colliding Terraform module names", () => {
    const v = stack();
    v.kv.manifest.childKinds = { wrong: "kv", a_b: "kv", a: "kv" };
    const wrong = selection("kv");
    wrong.manifest = v.platform.manifest;
    const a = selection("kv");
    a.manifest.childKinds = { b: "kv" };
    a.children = { b: selection("kv") };
    v.kv.children = { wrong, a_b: selection("kv"), a };
    const issues = validateStack(v);
    expect(
      issues.some((issue) =>
        issue.message.includes("Expected kv child adapter, got platform"),
      ),
    ).toBe(true);
    expect(
      issues.some((issue) =>
        issue.message.includes("Module name kv_a_b collides"),
      ),
    ).toBe(true);
    delete v.kv.manifest.childKinds.wrong;
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Child kind is not declared"),
      ),
    ).toBe(true);
  });
  it("retains literal Terraform template syntax and identifies the required escaping", () => {
    const literal = ["prefix $", "{var.value} and %{if condition}"].join("");
    expect(terraformLiteral(literal)).toEqual({
      value: literal,
      needsEscaping: true,
    });
    expect(escapeTerraformLiteral(literal)).toBe(
      "prefix $${var.value} and %%{if condition}",
    );
    expect(terraformLiteral("plain")).toEqual({
      value: "plain",
      needsEscaping: false,
    });
    const v = stack();
    v.store.infra.inputs = () => ({ literal });
    expect(validateStack(v)).toEqual([]);
  });
  it("requires native JSON objects or arrays for existing JSON outputs", () => {
    expect(terraformVariableType("json")).toBe("string");
    expect(terraformVariableType("string[]")).toBe("list(string)");
    const v = stack();
    v.blob.infra.module.outputs.document = "json";
    v.blob.existing = {
      arn: "bucket",
      policy: "{}",
      document: { Statement: [] },
    };
    expect(validateStack(v)).toEqual([]);
    v.blob.existing.document = '{"Statement":[]}';
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Expected json output value"),
      ),
    ).toBe(true);
    v.variables = {
      DOCUMENT: { type: "json", sensitive: false },
      TEXT: { type: "string", sensitive: false },
    };
    v.blob.existing.document = variable("DOCUMENT");
    expect(validateStack(v)).toEqual([]);
    v.blob.existing.document = variable("TEXT");
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Expected json output value"),
      ),
    ).toBe(true);
  });
  it("requires encoded JSON policy outputs and validates existing JSON text", () => {
    const v = stack();
    v.blob.existing = {
      arn: "bucket",
      policy: '{"Version":"2012-10-17","Statement":[]}',
    };
    expect(validateStack(v)).toEqual([]);
    v.blob.existing.policy = "not-json";
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Expected json-document"),
      ),
    ).toBe(true);
    v.blob.infra.module.outputs.policy = "string";
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("JSON policy document"),
      ),
    ).toBe(true);
    v.blob.infra.module.outputs.policy = "json";
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("JSON policy document"),
      ),
    ).toBe(true);
  });
  it("rejects unsafe infrastructure keys and provider tags", () => {
    const v = stack();
    const dangerous = ["$", "{var.attacker}"].join("");
    v.store.infra.inputs = () => ({ nested: { [dangerous]: "value" } });
    if (v.providers?.aws) v.providers.aws.tags = { [dangerous]: "value" };
    const issues = validateStack(v);
    expect(
      issues.some(
        (issue) =>
          issue.path.startsWith("store.infra.inputs") &&
          issue.message.includes("Unsafe"),
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.path.startsWith("providers.aws.tags") &&
          issue.message.includes("Unsafe"),
      ),
    ).toBe(true);
    expect(escapeTerraformLiteral(dangerous)).toBe("$${var.attacker}");
    expect(escapeTerraformLiteral("%{if enabled}")).toBe("%%{if enabled}");
  });
  it("checks AWS provider region by source and resolves selection aliases", () => {
    const v = stack();
    v.providers = {
      ...v.providers,
      aws_eu: { source: "hashicorp/aws", version: "~> 6.0" },
    };
    v.store.provider = "aws_eu";
    v.store.infra.inputs = () => ({ region: stackValue("region") });
    expect(
      validateStack(v).some(
        (issue) => issue.path === "providers.aws_eu.region",
      ),
    ).toBe(true);
    if (v.providers.aws_eu) v.providers.aws_eu.region = "eu-west-1";
    expect(validateStack(v)).toEqual([]);
    if (v.providers.aws_eu) v.providers.aws_eu.source = "other/cloudflare";
    expect(
      validateStack(v).some((issue) => issue.path === "store.provider"),
    ).toBe(true);
  });
  it("rejects a spread copy of a resolved stack without re-parsing it", () => {
    const v = stack();
    let count = 0;
    v.blob.manifest.configSchema = z.object({}).transform(() => {
      count++;
      return { transformed: true };
    });
    const resolved = resolveStack(v);
    expect(count).toBe(1);
    const copy = { ...resolved };
    expect(validateStack(copy)[0]?.message).toContain("resolved stack copy");
    expect(() => resolveStack(copy)).toThrow("resolved stack copy");
    expect(count).toBe(1);
  });
  it("rejects credentials and unknown backends in backend configuration", () => {
    const v = stack();
    v.backend = {
      type: "s3",
      config: { bucket: "bucket", key: "state", secret_key: "literal-secret" },
    };
    expect(
      validateStack(v).some(
        (issue) => issue.path === "backend.config.secret_key",
      ),
    ).toBe(true);
    v.backend.config = {
      bucket: generationEnv("AWS_SECRET_ACCESS_KEY"),
      key: "state",
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("credential environment"),
      ),
    ).toBe(true);
    v.backend.type = "custom";
    expect(
      validateStack(v).some((issue) => issue.path === "backend.type"),
    ).toBe(true);
  });
  it("keeps shared and split role identifiers stable across split changes", () => {
    const a = physicalFunctions({ roles: [...roles], split: ["ingest"] });
    const b = physicalFunctions({
      roles: [...roles],
      split: ["ingest", "cron"],
    });
    expect(a.map((fn) => fn.id)).toEqual(["ingest", "shared"]);
    expect(b.map((fn) => fn.id)).toEqual(["ingest", "cron", "shared"]);
  });
  it("activates notifications only with an alerts section", () => {
    const v = keyedQueue("per-topic", false, false);
    const queueTopics = (stack: StackConfig) =>
      deriveTriggers(stack)
        .filter((t) => t.kind === "queue")
        .map((t) => t.topics);
    expect(queueTopics(v)).toEqual([["ingest"]]);
    expect(
      deriveAccess(v).grants.some(
        (g) => g.functionId === "consumer" && g.capability === "produce",
      ),
    ).toBe(false);
    const alerted = keyedQueue("per-topic", false, true);
    expect(queueTopics(alerted)).toEqual([["ingest"], ["notifications"]]);
    expect(
      deriveAccess(alerted).grants.some(
        (g) => g.functionId === "consumer" && g.capability === "produce",
      ),
    ).toBe(true);
  });
  it("accepts typed non-sensitive variable defaults and rejects sensitive or invalid defaults", () => {
    const v = stack();
    v.variables = {
      REGION: { type: "string", sensitive: false, default: "eu-west-1" },
      DOCUMENT: {
        type: "json",
        sensitive: false,
        default: { enabled: true, items: [1, "a"] },
      },
      LIST: { type: "string[]", sensitive: false, default: ["a"] },
    };
    expect(validateStack(v)).toEqual([]);
    v.variables.SECRET = { type: "string", sensitive: true, default: "hidden" };
    v.variables.REGION = { type: "string", sensitive: false, default: 7 };
    v.variables.DOCUMENT = {
      type: "json",
      sensitive: false,
      default: { child: variable("REGION") },
    };
    const issues = validateStack(v);
    expect(
      issues.some(
        (issue) =>
          issue.path === "variables.SECRET.default" &&
          issue.message.includes("Sensitive"),
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.path === "variables.REGION.default" &&
          issue.message.includes("Invalid"),
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.path === "variables.DOCUMENT.default" &&
          issue.message.includes("literal"),
      ),
    ).toBe(true);
  });
  it("requires a string event-source output and catches generated binding collisions", () => {
    const v = stack();
    v.queue.infra.module.outputs.bad = "json";
    v.queue.infra.resources.shared = out("bad");
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("event-source binding requires"),
      ),
    ).toBe(true);
    v.queue.infra.resources.shared = out("arn");
    v.store.infra.bindings = [
      {
        name: "ERRTRAQ_QUEUE_SOURCE_SHARED",
        kind: "env",
        purpose: "primary",
        value: out("arn"),
      },
    ];
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Duplicate binding ERRTRAQ_QUEUE_SOURCE_SHARED"),
      ),
    ).toBe(true);
  });
  it("reports excessive nesting in config, selections, and computed inputs", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 50000; i++) deep = [deep];
    const config = stack();
    config.store.config = deep;
    expect(
      validateStack(config).some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
    const computed = stack();
    computed.store.infra.inputs = () => ({ deep: deep as never });
    expect(
      validateStack(computed).some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
    let child = selection("kv");
    for (let i = 0; i < 5000; i++)
      child = { ...selection("kv"), children: { nested: child } };
    const nested = stack();
    nested.kv.children = { nested: child };
    expect(
      validateStack(nested).some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
  });
  it("passes the derived deployment view to platform inputs", () => {
    const v = keyedQueue("shared", false);
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      http: ["ingest", "api"],
      settings: { consumer: { timeoutSec: 30 } },
    };
    v.queue.manifest.capabilities.dlq = true;
    topics(v).settings = {
      shared: {
        batchSize: 10,
        maxConcurrency: 3,
        visibilityTimeoutSec: 180,
        dlq: { enabled: true, maxReceiveCount: 4 },
      },
    };
    v.store.infra.module.outputs.secret = "secret-ref";
    v.store.infra.bindings = [
      { name: "DB", kind: "env", purpose: "primary", value: out("arn") },
      {
        name: "SECRET",
        kind: "secret",
        purpose: "primary",
        value: out("secret"),
      },
    ];
    let observed: ReturnType<typeof deriveDeployment> | undefined;
    v.platform.infra.inputs = (_config, view) => {
      observed = view;
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.isFrozen(view.functions)).toBe(true);
      const ingest = view.functions.find((fn) => fn.id === "ingest");
      if (!ingest) throw new Error("Missing ingest function");
      return { artifact: ingest.artifact };
    };
    const resolved = resolveStack(v);
    const view = deriveDeployment(resolved);
    expect(observed).toEqual(view);
    const ingest = view.functions.find((fn) => fn.id === "ingest");
    expect(ingest?.http).toEqual(["ingest"]);
    expect(isArtifactRef(ingest?.artifact)).toBe(true);
    expect(ingest?.envBindings.some((item) => item.binding.name === "DB")).toBe(
      true,
    );
    expect(
      ingest?.envBindings.find((item) => item.binding.name === "DB")?.binding
        .value,
    ).toEqual(output("store", "arn"));
    expect(
      ingest?.secretBindings.some((item) => item.binding.name === "SECRET"),
    ).toBe(true);
    expect(
      ingest?.secretReads.some((item) => item.bindingName === "SECRET"),
    ).toBe(true);
    expect(
      ingest?.policies.some(
        (grant) => grant.policyOutput?.selection === "store",
      ),
    ).toBe(true);
    expect(
      view.triggers.find((trigger) => trigger.kind === "queue"),
    ).toMatchObject({
      functionId: "consumer",
      resource: output("queue", "queues", "shared", "arn"),
      settings: { batchSize: 10, maxConcurrency: 3, visibilityTimeoutSec: 180 },
    });
    expect(
      view.triggers.filter((trigger) => trigger.kind === "cron"),
    ).toHaveLength(4);
    expect(
      view.triggers
        .filter((trigger) => trigger.kind === "cron")
        .every((trigger) => trigger.functionId === "cron"),
    ).toBe(true);
  });
  it("validates HTTP exposure and deployed stack output references", () => {
    const v = stack();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      http: ["ingest", "api"],
    };
    v.outputs = { ingest_url: output("platform", "arn") };
    expect(validateStack(v)).toEqual([]);
    v.platform.existing = {};
    expect(
      validateStack(v).some(
        (issue) =>
          issue.path === "platform.existing.arn" &&
          issue.message.includes("Missing existing output"),
      ),
    ).toBe(true);
    delete v.platform.existing;
    v.outputs.ingest_url = output("platform", "missing");
    expect(
      validateStack(v).some(
        (issue) =>
          issue.path === "outputs.ingest_url" &&
          issue.message.includes("Unknown output"),
      ),
    ).toBe(true);
    v.outputs.ingest_url = output("platform", "arn");
    v.platform.config = {
      roles: ["ingest", "consumer", "cron"],
      split: ["ingest", "consumer", "cron"],
      http: ["api", "consumer"],
    };
    const issues = validateStack(v);
    expect(
      issues.some((issue) => issue.message.includes("does not deploy api")),
    ).toBe(true);
    expect(
      issues.some((issue) =>
        issue.message.includes("consumer has no HTTP app"),
      ),
    ).toBe(true);
    v.platform.config = {
      roles: [...roles],
      split: [],
      http: ["ingest", "ingest"],
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Duplicate HTTP"),
      ),
    ).toBe(true);
  });
  it("restricts build artifact references to deployed platform inputs", () => {
    const v = stack();
    v.platform.infra.inputs = () => ({ bundle: artifact("missing") });
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Unknown artifact function missing"),
      ),
    ).toBe(true);
    v.platform.infra.inputs = () => ({});
    v.store.infra.inputs = () => ({ bundle: artifact("ingest") });
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("only valid in platform module inputs"),
      ),
    ).toBe(true);
  });
  it("restricts build values to platform inputs", () => {
    const v = stack();
    v.platform.infra.inputs = () => ({
      sha: buildValue("ui-shell-template-sha256"),
    });
    expect(validateStack(v)).toEqual([]);
    v.platform.infra.inputs = () => ({});
    v.store.infra.inputs = () => ({
      sha: buildValue("ui-shell-template-sha256"),
    });
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Build values are only valid"),
      ),
    ).toBe(true);
  });
  it("enforces queue visibility, trigger limits and DLQ support", () => {
    const v = stack();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { consumer: { timeoutSec: 30 } },
    };
    v.queue.manifest.capabilities.dlq = true;
    topics(v).settings = {
      shared: {
        visibilityTimeoutSec: 180,
        batchSize: 1,
        maxConcurrency: 1,
        dlq: { enabled: true, maxReceiveCount: 3 },
      },
    };
    expect(validateStack(v)).toEqual([]);
    topics(v).settings = {};
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Queue visibility is required"),
      ),
    ).toBe(true);
    topics(v).settings = { shared: { visibilityTimeoutSec: 179 } };
    expect(
      validateStack(v).some((issue) => issue.message.includes("six times")),
    ).toBe(true);
    v.platform.config = { roles: [...roles], split: [...roles] };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Consumer timeout is required"),
      ),
    ).toBe(true);
    topics(v).settings = { shared: { batchSize: 0 } };
    expect(validateStack(v).length).toBeGreaterThan(0);
    topics(v).settings = { shared: { maxConcurrency: 0 } };
    expect(validateStack(v).length).toBeGreaterThan(0);
    topics(v).settings = { shared: { dlq: { enabled: true } } };
    v.queue.manifest.capabilities.dlq = false;
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("does not support a DLQ"),
      ),
    ).toBe(true);
    topics(v).settings = { missing: { batchSize: 1 } };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Unknown physical queue"),
      ),
    ).toBe(true);
  });
  it("requires visibility timing only for queues that support it", () => {
    const v = stack();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { consumer: { timeoutSec: 30 } },
    };
    v.queue.manifest.capabilities.visibilityTimeout = false;
    expect(validateStack(v)).toEqual([]);
    topics(v).settings = { shared: { visibilityTimeoutSec: 180 } };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("does not support visibility timeouts"),
      ),
    ).toBe(true);
  });
  it("preserves platform-owned per-function settings accepted by a Workers schema", () => {
    const v = stack();
    for (const selection of selections(v).values())
      selection.manifest.runtimes = ["workers"];
    v.platform.manifest.runtime = "workers";
    v.platform.manifest.configSchema = z.object({
      roles: z.array(z.enum(roles)),
      split: z.array(z.enum(roles)),
      settings: z.partialRecord(
        z.enum(roles),
        z.object({ cpuMs: z.number().int().positive() }),
      ),
    });
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { consumer: { cpuMs: 50 } },
    };
    expect(validateStack(v)).toEqual([]);
    expect(
      deriveDeployment(v).functions.find((fn) => fn.id === "consumer")?.settings
        .cpuMs,
    ).toBe(50);
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { consumer: { cpuMs: "invalid" } },
    };
    expect(
      validateStack(v).some((issue) =>
        issue.path.includes("platform.config.settings"),
      ),
    ).toBe(true);
  });
  it("derives per-resource queue policies and triggers in per-topic and shared modes", () => {
    const v = keyedQueue("per-topic");
    expect(validateStack(v)).toEqual([]);
    expect(deriveTriggers(v).filter((t) => t.kind === "queue")).toHaveLength(3);
    const grants = deriveAccess(v).grants.filter(
      (g) => g.selection === "queue",
    );
    expect(
      grants.filter(
        (g) => g.functionId === "ingest" && g.capability === "produce",
      ),
    ).toEqual([
      {
        functionId: "ingest",
        selection: "queue",
        capability: "produce",
        purpose: "events",
        policyOutput: out("policies", "produce", "events"),
      },
    ]);
    expect(
      grants
        .filter(
          (g) => g.functionId === "consumer" && g.capability === "consume",
        )
        .map((g) => g.policyOutput),
    ).toEqual([out("policies", "consume", "events")]);
    // The notifier is its own function: it consumes `notifications`, and the consumer (direct
    // mode) produces on it.
    expect(
      grants
        .filter((g) => g.functionId === "notifier")
        .map((g) => [g.capability, g.purpose]),
    ).toEqual([["consume", "notifications"]]);
    expect(
      grants.some(
        (g) =>
          g.functionId === "consumer" &&
          g.capability === "produce" &&
          g.purpose === "notifications",
      ),
    ).toBe(true);
    // The archive role consumes (and, for the planner and continuations, produces) archive.project.
    expect(
      grants
        .filter((g) => g.functionId === "archive")
        .map((g) => [g.capability, g.purpose]),
    ).toEqual([
      ["produce", "archive"],
      ["consume", "archive"],
    ]);
    const shared = keyedQueue("shared", false);
    expect(validateStack(shared)).toEqual([]);
    expect(
      deriveTriggers(shared).filter((t) => t.kind === "queue"),
    ).toHaveLength(1);
  });
  it("rejects a shared queue that carries archive.project on a function platform", () => {
    expect(validateStack(keyedQueue("shared"))).toContainEqual({
      path: "queue.infra.topics",
      message:
        "Queue shared carries topics consumed by different functions; use a per-topic queue",
    });
  });
  it("grants the cron role one primary blob write for its cursor and none of the archive grants", () => {
    const v = keyedQueue("shared", false);
    v.blob.infra.module.outputs.policies = { map: { map: "json-document" } };
    for (const [capability, policies] of Object.entries(
      v.blob.infra.capabilities,
    )) {
      policies.primary = out("policies", capability, "primary");
      delete policies.staging;
    }
    const grants = deriveAccess(v).grants.filter(
      (g) => g.selection === "blob" && g.functionId === "cron",
    );
    expect(
      grants
        .filter((g) => g.capability === "write")
        .map((g) => [g.purpose, g.policyOutput]),
    ).toEqual([["primary", out("policies", "write", "primary")]]);
    expect(
      grants.some(
        (g) =>
          g.capability === "delete" &&
          g.purpose === "primary" &&
          JSON.stringify(g.policyOutput?.path) ===
            JSON.stringify(["delete", "primary"]),
      ),
    ).toBe(true);
  });
  it("moves the cron cursor to a declared cron blob purpose and drops the primary blob write", () => {
    const v = keyedQueue("shared", false);
    for (const policies of Object.values(v.blob.infra.capabilities)) {
      policies.primary = out("policy");
      policies.cron = out("policy");
      delete policies.staging;
    }
    v.blob.infra.resources.cron = out("arn");
    expect(validateStack(v)).toEqual([]);
    const cron = deriveAccess(v)
      .grants.filter((g) => g.selection === "blob" && g.functionId === "cron")
      .map((g) => `${g.capability}.${g.purpose}`)
      .sort();
    expect(cron).toEqual([
      "delete.cron",
      "delete.primary",
      "list.primary",
      "read.cron",
      "read.primary",
      "write.cron",
    ]);
    // Only the cron role holds the purpose; the other roles' primary grants are untouched.
    const others = deriveAccess(v).grants.filter(
      (g) => g.selection === "blob" && g.functionId !== "cron",
    );
    expect(others.some((g) => g.purpose === "cron")).toBe(false);
    expect(
      others.some((g) => g.capability === "write" && g.purpose === "primary"),
    ).toBe(true);
  });
  it("gives cron a declared bundle-cleanup store capability instead of the generic write and metadata-delete", () => {
    const v = keyedQueue("shared", false);
    const cronStore = (stack: StackConfig) =>
      deriveAccess(stack)
        .grants.filter(
          (g) => g.selection === "store" && g.functionId === "cron",
        )
        .map((g) => g.capability)
        .sort();
    // Without the capability every generic row stays (the read, write and metadata-delete the job
    // needs), plus the retention sweep's delete.
    expect(cronStore(v)).toEqual(
      ["delete", "metadata-delete", "read", "write"].sort(),
    );
    v.store.infra.capabilities["bundle-cleanup"] = { primary: out("policy") };
    expect(validateStack(v)).toEqual([]);
    // `project-delete` has no scoped capability in this store, so its generic rows (read, write,
    // delete, metadata-delete) come back; bundle cleanup itself still asks for its own capability.
    expect(cronStore(v)).toEqual(
      ["bundle-cleanup", "delete", "metadata-delete", "read", "write"].sort(),
    );
    v.store.infra.capabilities["project-purge"] = { primary: out("policy") };
    expect(validateStack(v)).toEqual([]);
    // With both scoped capabilities: the retention sweep's read and delete (the erasure worker's
    // write is absent) and the two capabilities; no generic write or metadata-delete.
    expect(cronStore(v)).toEqual(
      ["bundle-cleanup", "delete", "project-purge", "read"].sort(),
    );
    // The other roles are unaffected.
    const api = deriveAccess(v)
      .grants.filter((g) => g.selection === "store" && g.functionId === "api")
      .map((g) => g.capability);
    expect(api).toEqual(expect.arrayContaining(["write", "metadata-delete"]));
    expect(api).not.toContain("bundle-cleanup");
  });
  it("requires only reachable existing outputs and map keys, naming the requesting role", () => {
    const v = keyedQueue("per-topic");
    v.queue.existing = {
      queues: {
        events: { arn: "a", url: "a" },
        archive: { arn: "b", url: "b" },
        notifications: { arn: "c", url: "c" },
      },
      policies: {
        produce: { events: "{}", archive: "{}", notifications: "{}" },
        consume: { events: "{}", archive: "{}", notifications: "{}" },
      },
    };
    expect(validateStack(v)).toEqual([]);
    const completeQueues = v.queue.existing.queues;
    v.queue.existing.queues = {
      events: { arn: "a" },
      archive: { arn: "b", url: "b" },
      notifications: { arn: "c", url: "c" },
    };
    expect(
      validateStack(v).some(
        (issue) =>
          issue.message.includes("queue.queues.events.url") &&
          issue.message.includes("function ingest"),
      ),
    ).toBe(true);
    v.queue.existing.queues = completeQueues;
    v.queue.existing.policies = {
      produce: { archive: "{}", notifications: "{}" },
      consume: { events: "{}", archive: "{}", notifications: "{}" },
    };
    expect(
      validateStack(v).some(
        (issue) =>
          issue.message.includes("queue.policies.produce.events") &&
          issue.message.includes("role ingest"),
      ),
    ).toBe(true);
  });
  it("rejects invalid output key paths and non-identifier physical keys", () => {
    const v = keyedQueue("per-topic");
    v.queue.infra.resources.events = out("queues", "events", "arn", "extra");
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Invalid key path"),
      ),
    ).toBe(true);
    v.queue.infra.resources.events = out("queues", "archive.project", "arn");
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Invalid reference"),
      ),
    ).toBe(true);
    topics(v).routes.ingest.physical = "archive.project";
    expect(
      validateStack(v).some((issue) => issue.path.includes("physical")),
    ).toBe(true);
  });
  it("does not parse transformed configuration a second time", () => {
    const v = stack();
    v.blob.manifest.configSchema = z.object({
      n: z.string().transform(Number),
    });
    v.blob.config = { n: "5" };
    const resolved = resolveStack(v);
    expect(resolved.blob.config).toEqual({ n: 5 });
    expect(resolveStack(resolved)).toBe(resolved);
    expect(constructionOrder(resolved)).toContain("blob");
    expect(deriveTriggers(resolved)).toHaveLength(5);
    expect(validateStack(resolved)).toEqual([]);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.blob.config)).toBe(true);
    expect(Object.isFrozen(resolved.queue.infra.topics?.routes.ingest)).toBe(
      true,
    );
    expect(() =>
      Object.assign(resolved.blob.config as object, { n: 9 }),
    ).toThrow();
    expect(v.blob.config).toEqual({ n: "5" });
    expect(Object.isFrozen(v.blob.config)).toBe(false);
  });
  it("distinguishes all reference types from ordinary kind-bearing data", () => {
    expect(REF).toBe(Symbol.for("@moriyoshi/errtraq-infra-reference"));
    expect(isOutputRef(out("id"))).toBe(true);
    expect(isStackRef(stackValue("name"))).toBe(true);
    expect(isEnvRef(env("TOKEN"))).toBe(true);
    expect(isVariableRef(variable("SECRET"))).toBe(true);
    expect(isInfraRef({ kind: "output", name: "id" })).toBe(false);
  });
  it("allows runtime and variable config references but rejects generation and output references even with permissive schemas", () => {
    const v = stack();
    v.store.manifest.configSchema = z.object({
      path: configReference(z.string()),
    });
    v.store.config = { path: env("DATA") };
    expect(validateStack(v)).toEqual([]);
    v.variables = {
      ...v.variables,
      PUBLIC: { type: "string", sensitive: false },
    };
    v.store.config = { path: variable("PUBLIC") };
    expect(validateStack(v)).toEqual([]);
    v.store.config = { path: generationEnv("DATA") };
    expect(validateStack(v).length).toBeGreaterThan(0);
    v.store.manifest.configSchema = z.any();
    for (const ref of [
      generationEnv("DATA"),
      output("blob", "arn"),
      stackValue("name"),
    ]) {
      v.store.config = { nested: ref };
      expect(
        validateStack(v).some((issue) =>
          issue.message.includes("Only runtime environment"),
        ),
      ).toBe(true);
    }
    v.store.manifest.configSchema = z.object({ nested: z.coerce.string() });
    v.store.config = { nested: output("blob", "arn") };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Only runtime environment"),
      ),
    ).toBe(true);
  });
  it("resolves provider values against the owner or an explicit provider", () => {
    const v = stack();
    v.providers = {
      ...v.providers,
      cloudflare: {
        source: "cloudflare/cloudflare",
        version: "~> 5",
        tags: { region: "other" },
      },
    };
    v.store.infra.inputs = () => ({
      region: stackValue("region"),
      tags: stackValue("tags", "cloudflare"),
    });
    expect(validateStack(v)).toEqual([]);
    v.store.infra.inputs = () => ({
      region: stackValue("region", "cloudflare"),
      tags: stackValue("tags", "missing"),
    });
    const issues = validateStack(v);
    expect(issues.some((i) => i.message.includes("region is missing"))).toBe(
      true,
    );
    expect(
      issues.some((i) => i.message.includes("Unknown provider missing")),
    ).toBe(true);
  });
  it("validates and resolves adapter defaults without resolving refs", () => {
    const v = stack();
    v.store.infra.inputs = () => ({
      region: stackValue("region"),
      secret: variable("SECRET"),
    });
    v.store.infra.module.sensitiveInputs = ["secret"];
    v.store.infra.bindings = [
      {
        name: "TOKEN",
        kind: "secret",
        purpose: "primary",
        value: variable("IDENTIFIER"),
      },
    ];
    v.variables = {
      ...v.variables,
      IDENTIFIER: { type: "string", sensitive: false },
    };
    expect(validateStack(v)).toEqual([]);
    expect(resolveStack(v).store.config).toEqual({ enabled: true });
    expect(defineStack(v).store.infra.bindings[0]?.value).toEqual(
      variable("IDENTIFIER"),
    );
  });
  it("rejects a non-sensitive variable behind a sensitive module input", () => {
    const v = stack();
    v.store.infra.inputs = () => ({
      region: stackValue("region"),
      secret: variable("PLAIN"),
    });
    v.store.infra.module.sensitiveInputs = ["secret"];
    v.variables = {
      ...v.variables,
      PLAIN: { type: "string", sensitive: false },
    };
    expect(
      validateStack(v).some((i) =>
        i.message.includes(
          "A sensitive module input requires a variable declared with sensitive: true (PLAIN is not)",
        ),
      ),
    ).toBe(true);
    v.variables = {
      ...v.variables,
      PLAIN: { type: "string", sensitive: true },
    };
    expect(validateStack(v)).toEqual([]);
  });
  it("rejects dangling selections, outputs, variables and runtime refs in module inputs", () => {
    const v = stack();
    v.store.infra.inputs = () => ({
      a: output("missing", "arn"),
      b: output("blob", "missing"),
      c: variable("MISSING"),
      d: env("TOKEN"),
    });
    expect(
      validateStack(v).filter((x) => x.path.includes("inputs")),
    ).toHaveLength(4);
  });
  it("rejects undeclared variable and provider names inherited from Object.prototype", () => {
    const v = stack();
    v.store.infra.inputs = () => ({ value: variable("constructor") });
    v.store.infra.module.provider = "constructor";
    const issues = validateStack(v);
    expect(
      issues.some((issue) => issue.message === "Unknown variable constructor"),
    ).toBe(true);
    expect(
      issues.some((issue) => issue.message === "Missing provider requirement"),
    ).toBe(true);
  });
  it("allows ordinary kind fields in adapter configuration while checking tagged refs", () => {
    const v = stack();
    v.store.manifest.configSchema = z.object({
      kind: z.literal("custom"),
      nested: z.unknown(),
    });
    v.store.config = { kind: "custom", nested: env("TOKEN") };
    expect(validateStack(v)).toEqual([]);
    v.store.config = {
      kind: "custom",
      nested: output("missing", "missing"),
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Only runtime environment"),
      ),
    ).toBe(true);
  });
  it("rejects malformed references and missing stack region", () => {
    const v = stack();
    if (v.providers?.aws) delete v.providers.aws.region;
    v.store.infra.inputs = () => ({
      a: Object.defineProperty(out("x"), REF, { value: "outptu" }),
      b: stackValue("region"),
    });
    expect(
      validateStack(v).filter((x) => x.path.includes("inputs")),
    ).toHaveLength(2);
  });
  it("substitutes reachable existing outputs", () => {
    const v = stack();
    v.blob.existing = { arn: "external" };
    v.store.infra.inputs = () => ({ bucket: output("blob", "arn") });
    expect(
      validateStack(v).some((x) =>
        x.message.includes("Missing existing output blob.policy"),
      ),
    ).toBe(true);
    v.blob.existing.policy = "{}";
    expect(validateStack(v)).toEqual([]);
    v.blob.existing.arn = out("arn");
    expect(validateStack(v).some((x) => x.message.includes("own output"))).toBe(
      true,
    );
  });
  it("rejects unknown existing output names", () => {
    const v = stack();
    v.blob.existing = { arn: "a", policy: "{}", typo: "x" };
    expect(validateStack(v).some((x) => x.path === "blob.existing.typo")).toBe(
      true,
    );
  });
  it("checks existing replacement types and typed variable references", () => {
    const v = stack();
    v.blob.existing = { arn: 42, policy: "{}" };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Expected string output"),
      ),
    ).toBe(true);
    v.variables = { LIST: { type: "string[]", sensitive: false } };
    v.blob.existing.arn = variable("LIST");
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Expected string output"),
      ),
    ).toBe(true);
    v.blob.existing.arn = "external";
    expect(validateStack(v)).toEqual([]);
  });
  it("derives binding scopes and detects duplicate names within a physical function", () => {
    const v = stack();
    v.store.infra.bindings = [
      { name: "DB", kind: "env", purpose: "primary", value: "db" },
    ];
    expect(
      bindingsForRoles(v, ["ingest"]).some((x) => x.binding.name === "DB"),
    ).toBe(true);
    // The cron role holds store access for bundle-cleanup.
    expect(
      bindingsForRoles(v, ["cron"]).some((x) => x.binding.name === "DB"),
    ).toBe(true);
    v.blob.infra.bindings = [
      { name: "DB", kind: "env", purpose: "primary", value: "blob" },
    ];
    expect(
      validateStack(v).some((x) => x.message.includes("Duplicate binding")),
    ).toBe(true);
  });
  it("validates typed platform bindings and resource purposes", () => {
    const v = stack();
    v.store.infra.bindings = [
      { name: "R2", kind: "platform", purpose: "missing", value: "bucket" },
    ];
    expect(
      validateStack(v).some((x) => x.message.includes("requires a type")),
    ).toBe(true);
    expect(
      validateStack(v).some((x) =>
        x.message.includes("Unknown binding purpose"),
      ),
    ).toBe(true);
  });
  it("requires secret bindings to use sensitive or runtime references", () => {
    const v = stack();
    v.store.infra.bindings = [
      {
        name: "SECRET",
        kind: "secret",
        purpose: "primary",
        value: "plaintext",
      },
    ];
    expect(
      validateStack(v).some((x) =>
        x.message.includes(
          "Secret binding must reference a secret-store identifier",
        ),
      ),
    ).toBe(true);
    v.variables = { PUBLIC: { type: "string", sensitive: false } };
    v.store.infra.bindings[0] = {
      name: "SECRET",
      kind: "secret",
      purpose: "primary",
      value: variable("PUBLIC"),
    };
    expect(validateStack(v)).toEqual([]);
  });
  it("requires secret output references to be declared as such", () => {
    const v = stack();
    v.store.infra.bindings = [
      { name: "SECRET", kind: "secret", purpose: "primary", value: out("arn") },
    ];
    expect(validateStack(v).some((x) => x.message.includes("secret-ref"))).toBe(
      true,
    );
    v.store.infra.module.outputs.secret_id = "secret-ref";
    v.store.infra.bindings[0] = {
      name: "SECRET",
      kind: "secret",
      purpose: "primary",
      value: out("secret_id"),
    };
    expect(validateStack(v)).toEqual([]);
  });
  it("derives secret-read requirements only for functions receiving identifiers", () => {
    const v = stack();
    v.variables = { ID: { type: "string", sensitive: false } };
    v.store.infra.bindings = [
      {
        name: "SECRET_ID",
        kind: "secret",
        purpose: "primary",
        capabilities: ["write"],
        value: variable("ID"),
      },
    ];
    const requirements = deriveAccess(v).secretReads;
    expect(requirements.map((r) => r.functionId).sort()).toEqual([
      "api",
      "consumer",
      "cron",
    ]);
    expect(requirements.every((r) => r.bindingName === "SECRET_ID")).toBe(true);
    expect(requirements[0]?.identifier).toEqual(variable("ID"));
    v.variables.ID = { type: "string", sensitive: true };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("non-sensitive string"),
      ),
    ).toBe(true);
    v.store.infra.bindings[0] = {
      name: "SECRET_ID",
      kind: "secret",
      purpose: "primary",
      value: env("SECRET"),
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("secret-store identifier"),
      ),
    ).toBe(true);
  });
  it("limits sensitive variables and generation environment references to their declared contexts", () => {
    const v = stack();
    v.store.infra.inputs = () => ({
      credentials: { token: variable("SECRET") },
    });
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Sensitive variables require"),
      ),
    ).toBe(true);
    v.store.infra.module.sensitiveInputs = ["credentials"];
    expect(validateStack(v)).toEqual([]);
    v.store.infra.inputs = () => ({ credentials: generationEnv("PASSWORD") });
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Generation environment references"),
      ),
    ).toBe(true);
    v.store.infra.inputs = () => ({});
    v.store.infra.bindings = [
      {
        name: "BAD",
        kind: "env",
        purpose: "primary",
        value: variable("SECRET"),
      },
    ];
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Sensitive variables require"),
      ),
    ).toBe(true);
    v.store.infra.bindings[0] = {
      name: "BAD",
      kind: "env",
      purpose: "primary",
      value: generationEnv("PASSWORD"),
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Generation environment references"),
      ),
    ).toBe(true);
    v.store.infra.bindings = [];
    v.backend = { type: "s3", config: { bucket: generationEnv("BUCKET") } };
    expect(validateStack(v)).toEqual([]);
  });
  it("validates required capabilities and derives policies for each physical function", () => {
    const v = stack();
    delete v.store.infra.capabilities["key-read"];
    expect(
      validateStack(v).some((x) =>
        x.message.includes("Role ingest requires store capability key-read"),
      ),
    ).toBe(true);
    v.store.infra.capabilities["key-read"] = { primary: out("policy") };
    const access = deriveAccess(v);
    expect(access.grants).toContainEqual({
      functionId: "ingest",
      selection: "store",
      capability: "key-read",
      purpose: "primary",
      policyOutput: out("policy"),
    });
    expect(
      access.grants.some(
        (x) =>
          x.functionId === "ingest" &&
          x.selection === "store" &&
          x.capability === "write",
      ),
    ).toBe(false);
  });
  it("deduplicates policy outputs shared by different capabilities while retaining grants", () => {
    const v = stack();
    v.store.infra.capabilities.write = { primary: out("policy") };
    v.store.infra.capabilities["metadata-delete"] = { primary: out("policy") };
    const grants = deriveAccess(v).grants.filter(
      (g) => g.functionId === "api" && g.selection === "store",
    );
    expect(grants.map((g) => g.capability)).toEqual(
      expect.arrayContaining(["write", "metadata-delete"]),
    );
    const policies =
      deriveDeployment(resolveStack(v))
        .functions.find((fn) => fn.id === "api")
        ?.policies.filter(
          (g) => g.selection === "store" && g.policyOutput?.name === "policy",
        ) ?? [];
    expect(policies).toHaveLength(1);
  });
  it("records planned bundle requirements without granting unavailable erasure access", () => {
    expect(PORT_REQUIREMENTS).toContainEqual({
      kind: "store",
      role: "api",
      capability: "metadata-delete",
      purpose: "primary",
    });
    const v = stack();
    withArchive(v);
    const grants = deriveAccess(v).grants;
    expect(
      grants.some(
        (g) =>
          g.functionId === "api" &&
          g.selection === "store" &&
          g.capability === "metadata-delete",
      ),
    ).toBe(true);
    expect(
      grants.some(
        (g) =>
          g.functionId === "api" &&
          g.selection === "kv" &&
          g.capability === "write",
      ),
    ).toBe(false);
  });
  it("moves the archive grants to the archive role and keeps them off consumer and cron", () => {
    const v = stack();
    expect(deriveAccess(v).grants.some((g) => g.selection === "archive")).toBe(
      false,
    );
    withArchive(v);
    expect(validateStack(v)).toEqual([]);
    const access = deriveAccess(v);
    const byFunction = (id: string) =>
      access.grants
        .filter((g) => g.functionId === id)
        .map((g) => `${g.selection}:${g.capability}:${g.purpose}`);
    expect(byFunction("archive").sort()).toEqual(
      [
        ...["read", "write", "delete"].flatMap((capability) => [
          `store:${capability}:primary`,
          `archive:${capability}:primary`,
        ]),
        ...["read", "write", "delete", "list"].map(
          (capability) => `blob:${capability}:primary`,
        ),
        // `project-delete` runs here; this store declares no `project-purge`, so the generic row.
        "store:metadata-delete:primary",
        "queue:produce:archive_project",
        "queue:consume:archive_project",
      ].sort(),
    );
    expect(byFunction("api")).toContain("archive:read:primary");
    expect(byFunction("api")).not.toContain("archive:write:primary");
    for (const id of ["consumer", "cron", "ingest"])
      expect(byFunction(id).some((g) => g.startsWith("archive:"))).toBe(false);
    // No staging purpose and no KV access for the archive any more (D5).
    expect(access.grants.some((g) => g.purpose === "staging")).toBe(false);
    expect(byFunction("archive").some((g) => g.startsWith("kv:"))).toBe(false);
    // The planner produces on the archive role; the consumer neither produces nor consumes it.
    expect(byFunction("consumer")).not.toContain(
      "queue:produce:archive_project",
    );
    expect(byFunction("cron")).not.toContain("queue:produce:archive_project");
    delete v.blob.infra.capabilities.list;
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Role archive requires blob capability list"),
      ),
    ).toBe(true);
  });
  it("adds the archive role with its defaults and rejects it without an archive", () => {
    const v = withArchive(stack());
    const resolved = resolveStack(v);
    expect(
      physicalFunctions(resolved.platform.config).find(
        (fn) => fn.id === "archive",
      ),
    ).toEqual({
      id: "archive",
      roles: ["archive"],
      settings: { timeoutSec: 300, memoryMb: 1024 },
    });
    const w = stack();
    (w.platform.config as { roles: string[] }).roles.push("archive");
    expect(validateStack(w)).toContainEqual({
      path: "platform.config.roles",
      message: "The archive role requires an archive",
    });
  });
  it("requires the api role to be split from shared functions when an archive is selected", () => {
    const v = withArchive(stack());
    (v.platform.config as { split: string[] }).split = ["ingest", "consumer"];
    expect(validateStack(v)).toContainEqual({
      path: "platform.config.split",
      message:
        "With an archive the api role must be split into its own function",
    });
  });
  it("accepts archiveRetentionDays only with an archive and carries it into the deployed plan", () => {
    const v = stack();
    v.archiveRetentionDays = 365;
    expect(validateStack(v)).toContainEqual({
      path: "archiveRetentionDays",
      message: "archiveRetentionDays requires an archive",
    });
    const w = withArchive(stack());
    w.archiveRetentionDays = 365;
    expect(validateStack(w)).toEqual([]);
    expect(deployedPlan(w, "archive").archiveRetentionDays).toBe(365);
    // Every function of an archive stack knows it, the cron function included: its jobs follow.
    expect(deployedPlan(w, "cron").archive).toBe(true);
    expect(deployedPlan(stack(), "cron").archive).toBeUndefined();
  });
  describe("erasure rows (M4k3)", () => {
    const grantsOf = (v: StackConfig, functionId: string) =>
      deriveAccess(v)
        .grants.filter((grant) => grant.functionId === functionId)
        .map(
          (grant) => `${grant.selection}.${grant.capability}.${grant.purpose}`,
        );
    it("grants the purge host erasure prefix listing and deletion even without a subject index", () => {
      for (const archive of [false, true]) {
        const v = withSubjectIndex(archive ? withArchive(stack()) : stack());
        delete v.subjectIndex;
        expect(validateStack(v)).toEqual([]);
        const host = archive ? "archive" : "cron";
        expect(grantsOf(v, host)).toEqual(
          expect.arrayContaining([
            "blob.list.subject-index",
            "blob.delete.subject-index",
          ]),
        );
        expect(grantsOf(v, host)).not.toContain("blob.write.subject-index");
        expect(grantsOf(v, archive ? "cron" : "api")).not.toContain(
          "blob.list.subject-index",
        );
      }
    });
    it("grants suppression KV and the subject index blobs only with a subject index", () => {
      const without = stack();
      expect(grantsOf(without, "api")).not.toContain("kv.write.primary");
      expect(
        deriveAccess(without).grants.some(
          (grant) => grant.purpose === "subject-index",
        ),
      ).toBe(false);
      const v = withSubjectIndex(stack());
      expect(validateStack(v)).toEqual([]);
      // The durable group (the suppression list) is served by the store's KV facet, so the rows
      // are store grants and the volatile `kv` gains none of them.
      expect(grantsOf(v, "api")).toEqual(
        expect.arrayContaining(["store.read.primary", "store.write.primary"]),
      );
      expect(grantsOf(v, "api")).not.toContain("kv.write.primary");
      expect(grantsOf(v, "api")).not.toContain("blob.write.subject-index");
      // The direct consumer appends index entries, reads the suppression list and deletes the
      // committed event of a suppressed delivery; it never writes the list.
      expect(grantsOf(v, "consumer")).toEqual(
        expect.arrayContaining([
          "store.read.primary",
          "blob.write.subject-index",
          "store.delete.primary",
        ]),
      );
      expect(grantsOf(v, "consumer")).not.toContain("kv.write.primary");
      expect(grantsOf(v, "consumer")).not.toContain("blob.read.subject-index");
      expect(grantsOf(v, "ingest")).not.toContain("blob.write.subject-index");
    });
    it("lets the cron role host the erasure worker only without an archive", () => {
      const v = withSubjectIndex(stack());
      expect(grantsOf(v, "cron")).toEqual(
        expect.arrayContaining([
          "store.metadata-delete.primary",
          "store.delete.primary",
          ...["read", "write", "delete", "list"].map(
            (capability) => `blob.${capability}.subject-index`,
          ),
        ]),
      );
      expect(
        deriveDeployment(v).triggers.filter(
          (trigger) =>
            trigger.kind === "cron" && trigger.name === "erasure-worker",
        ),
      ).toEqual([
        {
          kind: "cron",
          functionId: "cron",
          name: "erasure-worker",
          schedule: "*/5 * * * *",
        },
      ]);
      // Without the section the job stays unscheduled on a function platform.
      expect(
        deriveDeployment(stack()).triggers.some(
          (trigger) =>
            trigger.kind === "cron" && trigger.name === "erasure-worker",
        ),
      ).toBe(false);
    });
    it("schedules the housekeeping job on cron without an archive, whatever else the stack has", () => {
      const retention = (v: Parameters<typeof deriveDeployment>[0]) =>
        deriveDeployment(v).triggers.filter(
          (trigger) => trigger.kind === "cron" && trigger.name === "retention",
        );
      expect(retention(withSubjectIndex(stack()))).toEqual([
        {
          kind: "cron",
          functionId: "cron",
          name: "retention",
          schedule: "15 * * * *",
        },
      ]);
      // Without the section it is scheduled all the same (the full sweep); with an archive the
      // archive role owns it.
      expect(retention(stack())).toEqual([
        {
          kind: "cron",
          functionId: "cron",
          name: "retention",
          schedule: "15 * * * *",
        },
      ]);
      expect(retention(withArchive(stack()))).toEqual([
        expect.objectContaining({ functionId: "archive" }),
      ]);
      expect(retention(withSubjectIndex(withArchive(stack())))).toEqual([
        expect.objectContaining({ functionId: "archive" }),
      ]);
    });
    it("grants the cron role store delete for the retention sweep only without an archive", () => {
      expect(grantsOf(stack(), "cron")).toContain("store.delete.primary");
      expect(grantsOf(withArchive(stack()), "cron")).not.toContain(
        "store.delete.primary",
      );
      // The overflow payloads the sweep deletes ride on the blob delete the cron role holds already.
      expect(grantsOf(stack(), "cron")).toContain("blob.delete.primary");
    });
    it("moves the erasure worker to the archive role when an archive is selected", () => {
      const v = withSubjectIndex(withArchive(stack()));
      expect(validateStack(v)).toEqual([]);
      const worker = deriveDeployment(v).triggers.filter(
        (trigger) =>
          trigger.kind === "cron" && trigger.name === "erasure-worker",
      );
      expect(worker).toEqual([
        expect.objectContaining({ functionId: "archive" }),
      ]);
      expect(grantsOf(v, "archive")).toEqual(
        expect.arrayContaining([
          "store.read.primary",
          "store.write.primary",
          "store.metadata-delete.primary",
          "blob.list.subject-index",
        ]),
      );
      // The cron role no longer hosts it and holds no erasure grants.
      expect(grantsOf(v, "cron")).not.toContain("blob.write.subject-index");
    });
    it("grants the suppression secret and every pepper to the roles that build the runtime", () => {
      const v = withSubjectIndex(stack());
      const reads = deriveAccess(v).secretReads.filter(
        (read) => read.selection === "subjectIndex",
      );
      expect(new Set(reads.map((read) => read.functionId))).toEqual(
        new Set(["api", "consumer", "cron"]),
      );
      const forApi = reads
        .filter((read) => read.functionId === "api")
        .map((read) => read.identifier);
      expect(forApi).toEqual([
        SUBJECT_SECTION.suppressionSecretId,
        SUBJECT_SECTION.peppers[0]?.secretId,
      ]);
      expect(
        deriveDeployment(v).functions.find((fn) => fn.id === "ingest")
          ?.secretReads,
      ).toEqual([]);
    });
  });
  it("validates the subject index section and carries it into the deployed plan", () => {
    const section = {
      suppressionSecretId: "ERASURE_SECRET",
      peppers: [{ id: "p1", secretId: "PEPPER_1" }],
      writePepper: "p1",
    };
    const ok = withSubjectIndex(stack(), section);
    expect(validateStack(ok)).toEqual([]);
    expect(deployedPlan(resolveStack(ok), "consumer").subjectIndex).toEqual(
      section,
    );
    expect(
      validateStack({
        ...stack(),
        subjectIndex: { ...section, writePepper: "p2" },
      }),
    ).toContainEqual({
      path: "subjectIndex.writePepper",
      message: "The write pepper must be one of peppers",
    });
    expect(
      validateStack({
        ...stack(),
        subjectIndex: {
          ...section,
          peppers: [...section.peppers, { id: "p1", secretId: "PEPPER_2" }],
        },
      }),
    ).toContainEqual({
      path: "subjectIndex.peppers.1.id",
      message: "Duplicate pepper id",
    });
    expect(
      validateStack({
        ...stack(),
        subjectIndex: {
          ...section,
          fields: { email: { index: "none", storage: "reduced" } },
        },
      }),
    ).toContainEqual({
      path: "subjectIndex.fields.email",
      message:
        "Reduced storage needs the hmac index: a digest that is not indexed cannot be matched",
    });
  });
  it("merges shared-function grants and requires an IAM policy when appropriate", () => {
    const v = stack();
    (v.platform.config as { split: string[] }).split = [];
    const grants = deriveAccess(v).grants.filter(
      (item) => item.selection === "store" && item.capability === "read",
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]?.functionId).toBe("shared");
    v.store.infra.capabilities["key-read"] = { primary: null };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes(
          "Role ingest requires store capability key-read with an IAM policy",
        ),
      ),
    ).toBe(true);
  });
  it("requires topic coverage and the core-owned consumer role", () => {
    const v = stack();
    delete (
      topics(v).routes as Partial<
        typeof v.queue.infra.topics extends never
          ? never
          : Record<string, unknown>
      >
    ).ingest;
    expect(
      validateStack(v).some((x) => x.message.includes("Missing topic")),
    ).toBe(true);
    const x = stack();
    (x.platform.config as { roles: string[] }).roles = [
      "ingest",
      "api",
      "cron",
    ];
    expect(
      validateStack(x).some((i) =>
        i.message.includes("does not deploy consumer"),
      ),
    ).toBe(true);
  });
  it("rejects undeclared producer binding names even for local queues", () => {
    const v = stack();
    topics(v).routes.ingest.producerBinding = "MISSING";
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Unknown producer binding"),
      ),
    ).toBe(true);
  });
  it("requires queue capabilities from the core topic routes", () => {
    const v = stack();
    delete topics(v).routes.ingest.producerBinding;
    expect(
      validateStack(v).some((i) =>
        i.message.includes("Missing producer binding"),
      ),
    ).toBe(true);
    topics(v).routes.ingest.producerBinding = "QUEUE_URL";
    delete v.queue.infra.capabilities.produce;
    expect(
      validateStack(v).some((i) =>
        i.message.includes("Role ingest requires queue capability produce"),
      ),
    ).toBe(true);
    v.queue.infra.capabilities.produce = { shared: out("policy") };
    delete v.queue.infra.capabilities.consume;
    expect(
      validateStack(v).some((i) =>
        i.message.includes("Role consumer requires queue capability consume"),
      ),
    ).toBe(true);
  });
  it("requires a declared resource for each queue route", () => {
    const v = stack();
    delete v.queue.infra.resources.shared;
    expect(
      validateStack(v).some((i) =>
        i.message.includes("Unknown queue resource"),
      ),
    ).toBe(true);
  });
  it("rejects undefined or non-policy-typed capability outputs and self-output inputs", () => {
    const v = stack();
    v.store.infra.module.outputs.invalidPolicy = "string[]";
    v.store.infra.capabilities = { read: { primary: out("invalidPolicy") } };
    v.store.infra.inputs = () => ({ self: out("arn") });
    expect(
      validateStack(v).some((issue) => issue.message.includes("JSON policy")),
    ).toBe(true);
    expect(
      validateStack(v).some((issue) => issue.message.includes("own output")),
    ).toBe(true);
  });
  it("validates physical shared and per-topic mapping", () => {
    const v = stack();
    topics(v).routes.ingest.physical = "different";
    expect(
      validateStack(v).some((x) => x.message.includes("same physical")),
    ).toBe(true);
    const n = stack();
    topics(n).mode = "per-topic";
    expect(validateStack(n).some((x) => x.message.includes("distinct"))).toBe(
      true,
    );
    topics(n).routes.ingest.physical = "one";
    topics(n).routes["archive.project"].physical = "two";
    topics(n).routes.notifications.physical = "three";
    n.queue.infra.capabilities = {
      produce: { one: out("policy"), two: out("policy"), three: out("policy") },
      consume: { one: out("policy"), two: out("policy"), three: out("policy") },
    };
    n.queue.infra.resources = {
      one: out("arn"),
      two: out("arn"),
      three: out("arn"),
    };
    for (const route of Object.values(topics(n).routes))
      delete route.producerBinding;
    topics(n).routes.ingest.producerBinding = "ONE";
    topics(n).routes.notifications.producerBinding = "THREE";
    n.queue.infra.bindings = [
      {
        name: "ONE",
        kind: "env",
        purpose: "one",
        capabilities: ["produce"],
        value: out("arn"),
      },
      {
        name: "THREE",
        kind: "env",
        purpose: "three",
        capabilities: ["produce"],
        value: out("arn"),
      },
    ];
    expect(validateStack(n)).toEqual([]);
  });
  it("does not give a queue producer binding to a role that only consumes that queue", () => {
    const v = stack();
    topics(v).mode = "per-topic";
    topics(v).routes.ingest = { physical: "events", producerBinding: "EVENTS" };
    topics(v).routes["archive.project"] = { physical: "archive" };
    topics(v).routes.notifications = {
      physical: "notifications",
      producerBinding: "NOTIFICATIONS",
    };
    v.queue.infra.capabilities = {
      produce: {
        events: out("policy"),
        archive: out("policy"),
        notifications: out("policy"),
      },
      consume: {
        events: out("policy"),
        archive: out("policy"),
        notifications: out("policy"),
      },
    };
    v.queue.infra.resources = {
      events: out("arn"),
      archive: out("arn"),
      notifications: out("arn"),
    };
    v.queue.infra.bindings = [
      {
        name: "EVENTS",
        kind: "env",
        purpose: "events",
        capabilities: ["produce"],
        value: out("arn"),
      },
      {
        name: "NOTIFICATIONS",
        kind: "env",
        purpose: "notifications",
        capabilities: ["produce"],
        value: out("arn"),
      },
    ];
    expect(
      bindingsForRoles(v, ["ingest"]).some(
        (item) => item.binding.name === "EVENTS",
      ),
    ).toBe(true);
    expect(
      bindingsForRoles(v, ["consumer"]).some(
        (item) => item.binding.name === "EVENTS",
      ),
    ).toBe(false);
    v.queue.infra.bindings[0] = {
      name: "EVENTS",
      kind: "env",
      purpose: "events",
      capabilities: ["consume"],
      value: out("arn"),
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Producer binding does not support"),
      ),
    ).toBe(true);
  });
  it("derives one shared queue trigger and named cron triggers", () => {
    const v = stack();
    expect(deriveTriggers(v)).toEqual([
      {
        kind: "queue",
        functionId: "consumer",
        physical: "shared",
        eventSourceBinding: "ERRTRAQ_QUEUE_SOURCE_SHARED",
        role: "consumer",
        resource: output("queue", "arn"),
        settings: {},
        topics: ["ingest"],
      },
      {
        kind: "cron",
        functionId: "cron",
        role: "cron",
        name: "staged-recovery",
        schedule: "*/5 * * * *",
      },
      {
        kind: "cron",
        functionId: "cron",
        role: "cron",
        name: "bundle-cleanup",
        schedule: "*/15 * * * *",
      },
      {
        kind: "cron",
        functionId: "cron",
        role: "cron",
        name: "retention",
        schedule: "15 * * * *",
      },
      {
        kind: "cron",
        functionId: "cron",
        role: "cron",
        name: "project-delete",
        schedule: "*/5 * * * *",
      },
    ]);
    withArchive(v);
    const queues = deriveTriggers(v).filter((t) => t.kind === "queue");
    expect(queues).toMatchObject([
      { topics: ["ingest"], functionId: "consumer", role: "consumer" },
      {
        topics: ["archive.project"],
        physical: "archive_project",
        functionId: "archive",
        role: "archive",
      },
    ]);
  });
  it("derives all core cron jobs when the archive and cron role are selected", () => {
    const v = stack();
    expect(
      deriveTriggers(v).filter((trigger) => trigger.kind === "cron"),
    ).toHaveLength(4);
    withArchive(v);
    expect(
      deriveTriggers(v).filter((trigger) => trigger.kind === "cron"),
    ).toHaveLength(5);
    // D6: the archive jobs run on the archive role; retention and recovery stay put without one.
    expect(
      Object.fromEntries(
        deriveTriggers(v)
          .filter((trigger) => trigger.kind === "cron")
          .map((trigger) => [trigger.name, trigger.functionId]),
      ),
    ).toEqual({
      "staged-recovery": "cron",
      "bundle-cleanup": "cron",
      "archive-planner": "archive",
      retention: "archive",
      "project-delete": "archive",
    });
    (v.platform.config as { roles: string[] }).roles = [
      "ingest",
      "api",
      "consumer",
    ];
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("does not deploy cron"),
      ),
    ).toBe(true);
  });
  it("derives split groups and validates role settings", () => {
    const v = stack();
    expect(physicalFunctions({ roles: [...roles], split: ["ingest"] })).toEqual(
      [
        { id: "ingest", roles: ["ingest"], settings: {} },
        { id: "shared", roles: ["api", "consumer", "cron"], settings: {} },
      ],
    );
    (v.platform.config as { split: string[] }).split = ["api", "api"];
    expect(validateStack(v).some((x) => x.message.includes("Duplicate"))).toBe(
      true,
    );
  });
  it("derives stable physical ids and merges compatible settings", () => {
    const a = {
      roles: [...roles],
      split: ["consumer", "ingest"] as (typeof roles)[number][],

      settings: { api: { memoryMb: 512 }, cron: { timeoutSec: 30 } },
    };
    const b = {
      ...a,
      roles: [...a.roles].reverse(),
      split: [...a.split].reverse(),
    };
    expect(physicalFunctions(a)).toEqual(physicalFunctions(b));
    expect(physicalFunctions(a)).toEqual([
      { id: "ingest", roles: ["ingest"], settings: {} },
      { id: "consumer", roles: ["consumer"], settings: {} },
      {
        id: "shared",
        roles: ["api", "cron"],
        settings: { memoryMb: 512, timeoutSec: 30 },
      },
    ]);
    const v = stack();
    v.platform.config = {
      roles: [...roles],
      split: [],

      settings: { ingest: { memoryMb: 128 }, api: { memoryMb: 1024 } },
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Conflicting memoryMb"),
      ),
    ).toBe(true);
  });
  it("rejects out-of-range common function settings", () => {
    for (const settings of [
      { memoryMb: 1 },
      { memoryMb: 1048577 },
      { timeoutSec: 0 },
      { timeoutSec: 100000 },
    ]) {
      const v = stack();
      v.platform.config = {
        roles: [...roles],
        split: [],

        settings: { consumer: settings },
      };
      expect(
        validateStack(v).some((issue) => issue.path === "platform.config"),
      ).toBe(true);
    }
  });
  it("enforces platform authorization, supported binding kinds and reserved names", () => {
    const v = stack();
    v.platform.manifest.authorization = "bindings";
    v.platform.manifest.bindingKinds = ["platform"];
    v.queue.infra.bindings = [
      {
        name: "QUEUE",
        kind: "platform",
        platformType: "queue",
        purpose: "shared",
        value: out("arn"),
      },
    ];
    v.queue.infra.capabilities = {
      produce: { shared: null },
      consume: { shared: null },
    };
    for (const route of Object.values(topics(v).routes))
      route.producerBinding = "QUEUE";
    expect(validateStack(v)).toEqual([]);
    v.platform.manifest.bindingKinds = ["env"];
    expect(
      validateStack(v).some((i) =>
        i.message.includes("does not support platform"),
      ),
    ).toBe(true);
    v.platform.manifest.bindingKinds = ["platform"];
    v.platform.manifest.reservedBindings = ["QUEUE", "AWS_LAMBDA_*"];
    expect(
      validateStack(v).some((i) =>
        i.message.includes("Reserved binding name QUEUE"),
      ),
    ).toBe(true);
    const binding = v.queue.infra.bindings[0];
    if (!binding) throw new Error("Missing queue binding");
    binding.name = "AWS_LAMBDA_CUSTOM";
    expect(
      validateStack(v).some((i) =>
        i.message.includes("Reserved binding name AWS_LAMBDA_CUSTOM"),
      ),
    ).toBe(true);
    v.platform.manifest.authorization = "iam";
    expect(
      validateStack(v).some((i) => i.message.includes("with an IAM policy")),
    ).toBe(true);
    v.platform.manifest.authorization = "none";
    expect(
      validateStack(v).some((i) =>
        i.message.includes("single long-lived process"),
      ),
    ).toBe(true);
  });
  it("accepts only scalar strings in environment bindings", () => {
    const v = stack();
    v.store.infra.module.outputs.list = "string[]";
    v.store.infra.module.outputs.json = "json";
    for (const value of [
      out("list"),
      out("json"),
      ["x"],
      { nested: "x" },
      2,
      env("PORT", { valueType: "number" }),
    ]) {
      v.store.infra.bindings = [
        { name: "VALUE", kind: "env", purpose: "primary", value },
      ];
      expect(
        validateStack(v).some((i) => i.message.includes("scalar string")),
      ).toBe(true);
    }
    v.store.infra.bindings = [
      { name: "VALUE", kind: "env", purpose: "primary", value: out("arn") },
    ];
    expect(validateStack(v)).toEqual([]);
  });
  it("delivers archive child bindings, secrets and capability grants to parent users", () => {
    const v = stack();
    withArchive(v);
    const archive = v.archive;
    if (!archive) throw new Error("Missing archive");
    archive.manifest.childKinds = { catalog: "catalog", engine: "engine" };
    const catalog = selection("catalog");
    catalog.infra.module.outputs.secret = "secret-ref";
    catalog.infra.resources = { primary: out("arn") };
    catalog.infra.capabilities = {
      read: { primary: out("policy") },
      write: { primary: out("policy") },
    };
    catalog.infra.bindings = [
      {
        name: "CATALOG_ENDPOINT",
        kind: "env",
        purpose: "primary",
        value: out("arn"),
      },
      {
        name: "CATALOG_SECRET",
        kind: "secret",
        purpose: "primary",
        value: out("secret"),
      },
    ];
    const engine = selection("engine");
    engine.infra.resources = { primary: out("arn") };
    engine.infra.capabilities = { write: { primary: out("policy") } };
    engine.infra.bindings = [
      {
        name: "ENGINE_WRITE",
        kind: "env",
        purpose: "primary",
        capabilities: ["write"],
        value: out("arn"),
      },
    ];
    archive.children = { catalog, engine };
    expect(validateStack(v)).toEqual([]);
    const view = deriveDeployment(v);
    const api = view.functions.find((fn) => fn.id === "api");
    const consumer = view.functions.find((fn) => fn.id === "archive");
    expect(api?.envBindings.map((item) => item.binding.name)).toContain(
      "CATALOG_ENDPOINT",
    );
    expect(api?.envBindings.map((item) => item.binding.name)).not.toContain(
      "ENGINE_WRITE",
    );
    expect(consumer?.envBindings.map((item) => item.binding.name)).toContain(
      "ENGINE_WRITE",
    );
    expect(api?.secretReads).toContainEqual({
      functionId: "api",
      selection: "archive.catalog",
      bindingName: "CATALOG_SECRET",
      identifier: output("archive.catalog", "secret"),
    });
    expect(
      api?.policies.some(
        (grant) =>
          grant.selection === "archive.catalog" && grant.capability === "read",
      ),
    ).toBe(true);
    expect(
      api?.policies.some(
        (grant) =>
          grant.selection === "archive.catalog" && grant.capability === "write",
      ),
    ).toBe(false);
    expect(
      consumer?.policies.some(
        (grant) =>
          grant.selection === "archive.engine" && grant.capability === "write",
      ),
    ).toBe(true);
    engine.infra.capabilities = { unsupported: { primary: out("policy") } };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("cannot be delivered"),
      ),
    ).toBe(true);
    engine.infra.capabilities = {};
    engine.infra.bindings = [];
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("resource has no binding"),
      ),
    ).toBe(true);
  });
  it("traverses nested adapters and orders dependencies", () => {
    const v = stack();
    withArchive(v);
    const archive = v.archive;
    if (!archive) throw new Error("Missing archive");
    archive.manifest.childKinds = { catalog: "catalog", engine: "engine" };
    archive.children = {
      catalog: selection("catalog"),
      engine: selection("engine"),
    };
    for (const child of Object.values(archive.children))
      child.infra.resources = {};
    archive.dependsOn = { catalog: "archive.catalog", blob: "blob" };
    expect([...selections(v).keys()]).toContain("archive.catalog");
    const order = constructionOrder(v);
    expect(order.indexOf("archive.catalog")).toBeLessThan(
      order.indexOf("archive"),
    );
    expect(order.indexOf("blob")).toBeLessThan(order.indexOf("archive"));
  });
  it("rejects dangling dependencies and cycles in each dependency graph", () => {
    const v = stack();
    v.store.dependsOn = { foo: "missing", blob: "blob" };
    v.blob.dependsOn = { store: "store" };
    expect(
      validateStack(v).some((x) => x.message.includes("Unknown selection")),
    ).toBe(true);
    expect(
      validateStack(v).some((x) =>
        x.message.includes("Runtime dependency cycle"),
      ),
    ).toBe(true);
    const modules = stack();
    modules.store.infra.inputs = () => ({ other: output("blob", "arn") });
    modules.blob.infra.inputs = () => ({ other: output("store", "arn") });
    expect(
      validateStack(modules).some((x) =>
        x.message.includes("Module dependency cycle"),
      ),
    ).toBe(true);
    const independent = stack();
    independent.store.dependsOn = { blob: "blob" };
    independent.blob.infra.inputs = () => ({ other: output("store", "arn") });
    expect(validateStack(independent)).toEqual([]);
  });
  it("derives platform graph edges and constructs the platform last", () => {
    const v = stack();
    expect(constructionOrder(v).at(-1)).toBe("platform");
    v.queue.infra.inputs = () => ({ platform: output("platform", "arn") });
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Module dependency cycle"),
      ),
    ).toBe(true);
  });
  it("does not interpret a child selection named existing as an existing-value context", () => {
    const v = stack();
    const child = selection("kv");
    child.infra.bindings = [
      { name: "CHILD", kind: "env", purpose: "primary", value: out("arn") },
    ];
    delete child.infra.resources.staging;
    v.kv.manifest.childKinds = { existing: "kv" };
    v.kv.children = { existing: child };
    expect(validateStack(v)).toEqual([]);
  });
  it("rejects removed module versions and cron lists", () => {
    const v = stack();
    expect(
      validateStack({
        ...v,
        platform: {
          ...v.platform,
          config: { roles: [...roles], split: [], cron: [] },
        },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      validateStack({
        ...v,
        blob: {
          ...v.blob,
          infra: {
            ...v.blob.infra,
            module: { ...v.blob.infra.module, version: "1" },
          },
        },
      }).length,
    ).toBeGreaterThan(0);
  });
  it("restricts backend configuration to generation-time values", () => {
    const v = stack();
    v.backend = {
      type: "s3",
      config: { bucket: output("blob", "arn"), key: variable("SECRET") },
    };
    expect(
      validateStack(v).filter((x) =>
        x.message.includes("Backend config requires"),
      ),
    ).toHaveLength(2);
    v.backend.config = {
      bucket: generationEnv("BACKEND_BUCKET"),
      key: "state.tfstate",
    };
    expect(validateStack(v)).toEqual([]);
  });
  it("requires provider metadata and enforces runtime and capabilities", () => {
    const v = stack();
    delete v.providers;
    v.kv.manifest.runtimes = ["worker"];
    v.requirements = { store: { textSearch: true } };
    expect(validateStack(v).some((x) => x.message.includes("provider"))).toBe(
      true,
    );
    expect(validateStack(v).some((x) => x.message.includes("runtime"))).toBe(
      true,
    );
    expect(validateStack(v).some((x) => x.message.includes("Requires"))).toBe(
      true,
    );
  });
  it("rejects requirements for unknown selection paths", () => {
    const v = stack();
    v.requirements = { missing: {} };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("Unknown selection"),
      ),
    ).toBe(true);
  });
  it("rejects pull-only queues on function platforms", () => {
    const v = stack();
    v.queue.manifest.capabilities.delivery = "pull";
    expect(validateStack(v).some((x) => x.message.includes("Pull-only"))).toBe(
      true,
    );
    v.platform.manifest.compute = "long-lived";
    expect(validateStack(v)).toEqual([]);
  });
  it("rejects unknown fields, bad configs and throwing schemas", () => {
    const v = stack();
    v.blob.manifest.configSchema = z.any().transform(() => {
      throw new Error("bad");
    });
    expect(validateStack(v).some((x) => x.path === "blob.config")).toBe(true);
    expect(validateStack({ ...stack(), typo: true }).length).toBeGreaterThan(0);
  });
  it("validates deeply shared sub-objects in bounded time and still detects cycles", () => {
    const v = stack();
    let shared: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 25; i++) shared = { a: shared, b: shared };
    v.platform.config = { roles: [...roles], split: [...roles], extra: shared };
    const started = Date.now();
    validateStack(v);
    expect(Date.now() - started).toBeLessThan(1000);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const w = stack();
    w.platform.config = { roles: [...roles], split: [...roles], extra: cyclic };
    expect(validateStack(w).length).toBeGreaterThan(0);
  });
  it("rejects read grants that use write-class policy outputs", () => {
    const v = stack();
    v.store.infra.module.outputs = {
      arn: "string",
      policies: { map: { map: "json-document" } },
    };
    v.store.infra.capabilities = {
      "key-read": { primary: out("policies", "read", "primary") },
      "project-read": { primary: out("policies", "write", "primary") },
      read: { primary: out("policies", "write", "primary") },
      write: { primary: out("policies", "write", "primary") },
      delete: { primary: out("policies", "delete", "primary") },
      "metadata-delete": { primary: out("policies", "write", "primary") },
    };
    const issues = validateStack(v);
    expect(issues.map((x) => [x.path, x.message])).toEqual([
      [
        "store.infra.capabilities.project-read.primary",
        "Read capability project-read must not use the write policy output",
      ],
      [
        "store.infra.capabilities.read.primary",
        "Read capability read must not use the write policy output",
      ],
    ]);
  });
  it("rejects url outputs for roles without an HTTP app", () => {
    const v = stack();
    v.platform.manifest.configSchema = z
      .object({
        roles: z.array(z.enum(roles)),
        split: z.array(z.enum(roles)),
        http: z.array(z.enum(["ingest", "api"])).optional(),
      })
      .passthrough();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      http: ["ingest"],
    };
    v.outputs = {
      ingest_url: output("platform", "arn"),
      api_url: output("platform", "arn"),
    };
    expect(validateStack(v).map((x) => [x.path, x.message])).toEqual([
      [
        "outputs.api_url",
        "Output api_url requires the api role in platform.config.http",
      ],
    ]);
  });
  it("reports a missing existing key once at the existing output", () => {
    const v = stack();
    v.store.infra.module.outputs = {
      arn: "string",
      policies: { map: { map: "json-document" } },
    };
    v.store.existing = { arn: "a", policies: { read: { primary: "{}" } } };
    v.platform.infra.inputs = () => ({
      a: output("store", "policies", "write", "primary"),
      b: output("store", "policies", "write", "primary"),
      c: { d: output("store", "policies", "write", "primary") },
    });
    expect(
      validateStack(v)
        .filter((x) => x.message.includes("Missing existing"))
        .map((x) => [x.path, x.message]),
    ).toEqual([
      [
        "store.existing.policies",
        "Missing existing output store.policies.write.primary (first needed by platform.infra.inputs.a)",
      ],
    ]);
  });
  it("names the expected type for map outputs without [object Object]", () => {
    const v = stack();
    v.store.infra.module.outputs = {
      arn: "string",
      policies: { map: { map: "json-document" } },
    };
    v.store.existing = { arn: "a", policies: "x" };
    expect(
      validateStack(v).find((x) => x.path === "store.existing.policies")
        ?.message,
    ).toBe('Expected {"map":{"map":"json-document"}} output value');
  });
  it("describes conflicting per-role settings and generation env placement", () => {
    const v = stack();
    v.platform.config = {
      roles: [...roles],
      split: ["ingest"],
      settings: { api: { timeoutSec: 10 }, consumer: { timeoutSec: 20 } },
    };
    const issue = validateStack(v).find(
      (x) => x.path === "platform.config.settings",
    );
    expect(issue?.message).toBe(
      "Conflicting timeoutSec settings in function shared between roles api and consumer",
    );
    const w = stack();
    w.platform.infra.inputs = () => ({ a: generationEnv("X") });
    expect(
      validateStack(w).find((x) => x.path === "platform.infra.inputs.a")
        ?.message,
    ).toBe(
      "Generation environment references are only allowed in backend config",
    );
  });
  it("does not cascade a rejected per-function setting into a visibility error", () => {
    const v = stack();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { consumer: { timeoutSec: 1000 } },
    };
    v.platform.manifest.configSchema = z
      .object({
        roles: z.array(z.enum(roles)),
        split: z.array(z.enum(roles)),
        settings: z.any(),
      })
      .refine((c) => c.settings.consumer.timeoutSec <= 900, "too long");
    topics(v).settings = { shared: { visibilityTimeoutSec: 180 } };
    expect(validateStack(v).map((x) => [x.path, x.message])).toEqual([
      ["platform.config", "too long"],
    ]);
  });
});

describe("alerts stack section (M7a)", () => {
  const kvAndStoreBindings = (v: StackConfig) => {
    v.store.infra.bindings.push({
      name: "STORE_TABLE",
      kind: "env",
      purpose: "primary",
      value: out("arn"),
    });
    v.kv.infra.bindings.push({
      name: "KV_TABLE",
      kind: "env",
      purpose: "primary",
      value: out("arn"),
    });
  };
  const grouped = (v: StackConfig) => {
    v.recordMode = "grouped";
    v.platform.manifest.configSchema = z
      .object({ roles: z.array(z.string()), split: z.array(z.string()) })
      .passthrough();
    v.platform.config = {
      roles: [...roles, "record"],
      split: [...roles, "record"],
    };
    v.store.manifest.capabilities.recordEvents = true;
    v.queue.manifest.capabilities.grouping = "per-key-serial";
    v.queue.infra.resources.record_queue = out("queues", "events", "arn");
    v.queue.infra.capabilities.produce.record_queue = out(
      "policies",
      "produce",
      "events",
    );
    v.queue.infra.capabilities.consume.record_queue = out(
      "policies",
      "consume",
      "events",
    );
    v.queue.infra.bindings.push({
      name: "RECORD_QUEUE",
      kind: "env",
      purpose: "record_queue",
      capabilities: ["produce"],
      value: out("queues", "events", "url"),
    });
    topics(v).routes.record = {
      physical: "record_queue",
      producerBinding: "RECORD_QUEUE",
      grouping: "per-key-serial",
    };
  };
  const grants = (v: StackConfig, functionId: string, selection: string) =>
    deriveAccess(v)
      .grants.filter(
        (g) => g.functionId === functionId && g.selection === selection,
      )
      .map((g) => `${g.capability}:${g.purpose}`)
      .sort();

  it("rejects alerts on a platform that cannot run the notifier yet", () => {
    const v = keyedQueue("per-topic", false, true);
    v.platform.manifest.supportsAlerts = undefined;
    expect(validateStack(v)).toEqual([
      {
        path: "alerts",
        message: `Platform ${v.platform.manifest.id} cannot run the notifier yet`,
      },
    ]);
    v.platform.manifest.supportsAlerts = false;
    expect(validateStack(v).map((issue) => issue.path)).toEqual(["alerts"]);
  });
  it("adds the always-split notifier role, its secret reads and a write-only KV grant to a function platform", () => {
    const v = keyedQueue("per-topic", false, true);
    v.alerts = {
      channels: {
        ops: { type: "slack", urlRef: "errtraq/alerts/ops-url" },
        hook: {
          type: "webhook",
          urlRef: "errtraq/alerts/hook-url",
          signingSecretRef: "errtraq/alerts/hook-key",
        },
      },
    };
    kvAndStoreBindings(v);
    expect(validateStack(v)).toEqual([]);
    const view = deriveDeployment(v);
    expect(view.functions.map((fn) => fn.id)).toEqual([
      "ingest",
      "api",
      "consumer",
      "cron",
      "notifier",
    ]);
    // Even when the operator groups every other role, the notifier stays in a function of its own.
    const shared = deriveDeployment({
      ...v,
      platform: { ...v.platform, config: { roles: [...roles], split: [] } },
    });
    expect(shared.functions.map((fn) => [fn.id, fn.roles])).toEqual([
      ["notifier", ["notifier"]],
      ["shared", [...roles]],
    ]);
    const notifier = view.functions.find((fn) => fn.id === "notifier");
    expect(notifier?.secretReads.map((read) => read.identifier).sort()).toEqual(
      [
        "errtraq/alerts/hook-key",
        "errtraq/alerts/hook-url",
        "errtraq/alerts/ops-url",
      ],
    );
    expect(
      notifier?.secretReads.map((read) => read.bindingName).sort(),
    ).toEqual(["alerts.hook.signing", "alerts.hook.url", "alerts.ops.url"]);
    // No other function reads the channel secrets.
    for (const fn of view.functions.filter((item) => item.id !== "notifier"))
      expect(fn.secretReads.filter((r) => r.selection === "alerts")).toEqual(
        [],
      );
    expect(notifier?.settings).toMatchObject({ timeoutSec: 30 });
    // No volatile KV (the throttle markers are the producers'). The last-fired time of a rule
    // (`alert:last:<ruleId>`) is a durable-group write: the active store's KV without `durableKv`.
    expect(grants(v, "notifier", "kv")).toEqual([]);
    expect(grants(v, "notifier", "store")).toEqual([
      "read:primary",
      "write:primary",
    ]);
    expect(grants(v, "notifier", "queue")).toEqual(["consume:notifications"]);
  });
  it("gives the producing roles KV and a produce grant by record mode, and nothing without alerts", () => {
    const direct = keyedQueue("per-topic", false, true);
    kvAndStoreBindings(direct);
    expect(grants(direct, "consumer", "kv")).toEqual([
      "read:primary",
      "write:primary",
    ]);
    expect(grants(direct, "api", "kv")).toEqual([
      "read:primary",
      "write:primary",
    ]);
    expect(grants(direct, "consumer", "queue")).toContain(
      "produce:notifications",
    );
    expect(grants(direct, "api", "queue")).toEqual(["produce:notifications"]);
    const none = keyedQueue("per-topic", false, false);
    kvAndStoreBindings(none);
    expect(grants(none, "consumer", "kv")).toEqual([]);
    expect(grants(none, "notifier", "store")).toEqual([]);
    expect(grants(none, "notifier", "queue")).toEqual([]);

    const groupedStack = keyedQueue("per-topic", false, true);
    kvAndStoreBindings(groupedStack);
    grouped(groupedStack);
    expect(validateStack(groupedStack)).toEqual([]);
    // The record handler learns the transition; the grouped consumer does not.
    expect(grants(groupedStack, "record", "kv")).toEqual([
      "read:primary",
      "write:primary",
    ]);
    expect(grants(groupedStack, "record", "queue")).toContain(
      "produce:notifications",
    );
    expect(grants(groupedStack, "consumer", "kv")).toEqual([]);
    expect(grants(groupedStack, "consumer", "queue")).not.toContain(
      "produce:notifications",
    );
  });
  describe("the release role warning", () => {
    const withRole = (needs: boolean, roles: FunctionRole[]) => {
      const v = keyedQueue("per-topic", false, true);
      kvAndStoreBindings(v);
      v.platform.manifest.releaseNeedsRole = needs;
      v.platform.config = { ...(v.platform.config as object), roles };
      return v;
    };
    const releaseWarnings = (v: StackConfig) =>
      stackWarnings(v).filter((w) => w.path === "platform.config.roles");
    it("warns when a platform whose API cannot upload has no release role", () => {
      const warnings = releaseWarnings(withRole(true, ["api", "ingest"]));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain("release role");
      expect(warnings[0]?.message).toContain("503");
    });
    it("is silent with the role, and on a platform whose API uploads itself", () => {
      expect(releaseWarnings(withRole(true, ["api", "release"]))).toEqual([]);
      expect(releaseWarnings(withRole(false, ["api", "ingest"]))).toEqual([]);
    });
  });
  describe("the last-fired time of a rule (alerts-last-fired)", () => {
    /** A durable KV that needs the VPC, on a platform that attaches only the functions holding it. */
    const vpcDurable = (
      lastTriggered?: "when-reachable" | "always",
      vpcAttach: "all" | "required" = "required",
    ) => {
      const v = keyedQueue("per-topic", false, true);
      kvAndStoreBindings(v);
      const durable = selection("kv");
      durable.manifest = {
        ...durable.manifest,
        id: "durable",
        requires: [],
        capabilities: { kvPersistence: "persistent" },
      };
      durable.infra.module = { ...durable.infra.module, component: "durable" };
      durable.infra.bindings = [
        {
          name: "DURABLE_TABLE",
          kind: "env",
          purpose: "primary",
          value: out("arn"),
        },
      ];
      v.durableKv = durable;
      // `requires` is read from the manifest alone here: what matters is the access derivation.
      durable.manifest.requires = ["vpc"];
      v.platform.manifest.provides = ["vpc"];
      v.platform.manifest.infrastructureConfigReferences = {
        subnets: "string[]",
        vpcAttach: "string",
      };
      v.platform.manifest.featureConfig = { vpc: ["subnets"] };
      v.platform.config = {
        ...(v.platform.config as object),
        subnets: ["subnet-12345678"],
        vpcAttach,
      };
      if (lastTriggered)
        v.alerts = {
          channels: v.alerts?.channels ?? {},
          lastTriggered,
        };
      return v;
    };
    it("is a durable-group row: the store's KV by default, and not the volatile KV", () => {
      const v = keyedQueue("per-topic", false, true);
      kvAndStoreBindings(v);
      expect(grants(v, "notifier", "store")).toEqual([
        "read:primary",
        "write:primary",
      ]);
      expect(grants(v, "notifier", "kv")).toEqual([]);
      // The rules API reads it back through the store's KV facet it already reads from.
      expect(grants(v, "api", "store")).toContain("read:primary");
    });
    it("prefers a `kv-write` capability of the store when it declares one", () => {
      const v = keyedQueue("per-topic", false, true);
      kvAndStoreBindings(v);
      v.store.infra.capabilities["kv-write"] = { primary: out("policy") };
      expect(grants(v, "notifier", "store")).toEqual([
        "kv-write:primary",
        "read:primary",
      ]);
    });
    it("when-reachable leaves the notifier without KV where the durable KV needs a selectively attached VPC", () => {
      for (const mode of [undefined, "when-reachable"] as const) {
        const v = vpcDurable(mode);
        expect(grants(v, "notifier", "durableKv")).toEqual([]);
        expect(grants(v, "notifier", "store")).toEqual(["read:primary"]);
        expect(grants(v, "api", "durableKv")).toEqual([]);
        expect(
          deriveDeployment(v).functions.find((fn) =>
            fn.roles.includes("notifier"),
          )?.requiredFeatures,
        ).not.toContain("vpc");
        expect(stackWarnings(v)).toEqual([]);
      }
    });
    it("always grants it, the notifier joins the VPC and a warning says webhooks need a NAT", () => {
      const v = vpcDurable("always");
      expect(grants(v, "notifier", "durableKv")).toEqual(["write:primary"]);
      expect(grants(v, "api", "durableKv")).toEqual(["read:primary"]);
      expect(
        deriveDeployment(v).functions.find((fn) =>
          fn.roles.includes("notifier"),
        )?.requiredFeatures,
      ).toContain("vpc");
      const warnings = stackWarnings(v).filter(
        (w) => w.path === "alerts.lastTriggered",
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain("NAT");
    });
    it("grants it in the default mode when every function joins the VPC anyway, or the durable KV needs none", () => {
      expect(
        grants(vpcDurable(undefined, "all"), "notifier", "durableKv"),
      ).toEqual(["write:primary"]);
      const v = vpcDurable("when-reachable");
      if (v.durableKv) v.durableKv.manifest.requires = [];
      expect(grants(v, "notifier", "durableKv")).toEqual(["write:primary"]);
      // `always` over a durable KV that needs no VPC warns of nothing.
      v.alerts = {
        channels: v.alerts?.channels ?? {},
        lastTriggered: "always",
      };
      expect(stackWarnings(v)).toEqual([]);
    });
    it("tells the runtime plan when the grants are left out, and only then", () => {
      const plan = (v: StackConfig) =>
        planAlerts(v.alerts ?? { channels: {} }, v);
      expect(plan(vpcDurable())).toMatchObject({ lastFired: false });
      expect(plan(vpcDurable("always"))).not.toHaveProperty("lastFired");
      expect(plan(keyedQueue("per-topic", false, true))).not.toHaveProperty(
        "lastFired",
      );
    });
    it("accepts only the two modes in the stack schema", () => {
      const schema = alertsStackSchema;
      const channels = { ops: { type: "slack", urlRef: "ops-url" } };
      expect(schema.safeParse({ channels }).success).toBe(true);
      expect(
        schema.safeParse({ channels, lastTriggered: "always" }).success,
      ).toBe(true);
      expect(
        schema.safeParse({ channels, lastTriggered: "never" }).success,
      ).toBe(false);
    });
  });
  it("rejects a shared queue, the notifier role without alerts and the bare notifications flag", () => {
    const shared = keyedQueue("shared", false, true);
    expect(validateStack(shared)).toContainEqual({
      path: "queue.infra.topics",
      message:
        "Queue shared carries topics consumed by different functions; use a per-topic queue",
    });
    const flag = keyedQueue("per-topic", false, false);
    flag.features = { notifications: true };
    expect(validateStack(flag)).toContainEqual({
      path: "features.notifications",
      message:
        "Notifications are produced by alerts: define the alerts section instead of the flag",
    });
    const role = keyedQueue("per-topic", false, false);
    role.platform.config = {
      roles: [...roles, "notifier"],
      split: [...roles],
    };
    expect(validateStack(role)).toContainEqual({
      path: "platform.config.roles",
      message: "The notifier role requires alerts",
    });
  });
  it("adds the notifier role on a long-lived platform that supports alerts, in the one process", () => {
    const v = keyedQueue("per-topic", false, true);
    v.platform.manifest.compute = "long-lived";
    v.platform.config = { roles: [...roles], split: [] };
    expect(validateStack(v).map((issue) => issue.message)).not.toContain(
      "Alerts require the notifier role",
    );
    const config = { roles: [...roles, "notifier"], split: [] };
    // Nothing is forced out of a single long-lived process; a function platform splits it.
    expect(physicalFunctions(config, "long-lived")).toHaveLength(1);
    expect(physicalFunctions(config, "function")).toHaveLength(2);
  });
  it("rejects alerts on a long-lived platform that cannot run the notifier", () => {
    const v = keyedQueue("per-topic", false, true);
    v.platform.manifest.compute = "long-lived";
    delete v.platform.manifest.supportsAlerts;
    v.platform.config = { roles: [...roles], split: [] };
    expect(validateStack(v)).toContainEqual({
      path: "alerts",
      message: `Platform ${v.platform.manifest.id} cannot run the notifier yet`,
    });
  });
  it("accepts only secret references: no URL, no empty section, no bad names", () => {
    const base = () => keyedQueue("per-topic", false, true);
    const issues = (alerts: unknown) => {
      const v = base();
      v.alerts = alerts as StackConfig["alerts"];
      return validateStack(v).map((issue) => issue.path);
    };
    expect(
      issues({
        channels: {
          ops: { type: "slack", urlRef: "https://hooks.slack.com/x" },
        },
      }),
    ).toEqual(["alerts.channels.ops.urlRef"]);
    expect(issues({ channels: {} })).toEqual(["alerts.channels"]);
    expect(
      issues({ channels: { Ops: { type: "slack", urlRef: "ref" } } }),
    ).toContain("alerts.channels.Ops");
    expect(
      issues({
        channels: {
          ops: { type: "slack", urlRef: "ref", signingSecretRef: "key" },
        },
      }),
    ).toEqual(["alerts.channels.ops.signingSecretRef"]);
    expect(
      issues({ channels: { ops: { type: "email", urlRef: "ref" } } }),
    ).toEqual(["alerts.channels.ops.type"]);
    expect(
      issues({ channels: { ops: { type: "slack", urlRef: "ref", url: "x" } } }),
    ).toEqual(["alerts.channels.ops"]);
    expect(
      issues({ channels: { ops: { type: "slack", urlRef: "" } } }),
    ).toEqual(["alerts.channels.ops.urlRef"]);
  });
  it("applies the platform's secretReference pattern to channel references", () => {
    const check = (channels: unknown, reserved: string[] = []) => {
      const v = keyedQueue("per-topic", false, true);
      v.platform.manifest.secretReference = {
        pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$",
        description: "the name of a Worker secret",
      };
      v.platform.manifest.reservedBindings = reserved;
      v.alerts = { channels } as StackConfig["alerts"];
      return validateStack(v)
        .filter((issue) => issue.path.startsWith("alerts"))
        .map((issue) => issue.path);
    };
    expect(check({ ops: { type: "slack", urlRef: "OPS_URL" } })).toEqual([]);
    expect(check({ ops: { type: "slack", urlRef: "alerts/ops" } })).toEqual([
      "alerts.channels.ops.urlRef",
    ]);
    expect(
      check({
        hook: {
          type: "webhook",
          urlRef: "HOOK_URL",
          signingSecretRef: "hook-key",
        },
      }),
    ).toEqual(["alerts.channels.hook.signingSecretRef"]);
    expect(
      check({ ops: { type: "slack", urlRef: "ERRTRAQ_KV" } }, ["ERRTRAQ_KV"]),
    ).toEqual(["alerts.channels.ops.urlRef"]);
  });
});

describe("infrastructure config fed by module outputs", () => {
  // A platform with one infrastructure-only field, `subnets`, a `string[]` the module takes as input.
  function networked(
    subnets: unknown,
    outputType: "string[]" | "string" = "string[]",
  ) {
    const v = stack();
    v.platform.manifest.provides = ["vpc"];
    v.platform.manifest.infrastructureConfigReferences = {
      subnets: "string[]",
      note: "string",
    };
    v.platform.manifest.infrastructureOutputReferences = ["subnets"];
    v.platform.manifest.featureConfig = { vpc: ["subnets"] };
    v.platform.config = { roles: [...roles], split: [...roles], subnets };
    v.kv.manifest.requires = ["vpc"];
    v.kv.infra.module.outputs = {
      ...v.kv.infra.module.outputs,
      subnets: outputType,
    };
    return v;
  }
  const messages = (v: StackConfig) =>
    validateStack(v).map((issue) => `${issue.path}: ${issue.message}`);

  it("accepts a module output of the declared type, next to variables and literals", () => {
    expect(messages(networked(output("kv", "subnets")))).toEqual([]);
    expect(messages(networked(["subnet-12345678"]))).toEqual([]);
    const withVariable = networked(variable("SUBNETS"));
    withVariable.variables = {
      ...withVariable.variables,
      SUBNETS: { type: "string[]", sensitive: false },
    };
    expect(messages(withVariable)).toEqual([]);
  });
  it("rejects an output of another type, an unknown output and an undeclared field", () => {
    expect(messages(networked(output("kv", "subnets"), "string"))).toEqual([
      "platform.config.subnets: Infrastructure config output must have type string[]",
    ]);
    expect(messages(networked(output("kv", "missing")))).toEqual([
      "platform.config.subnets: Unknown output kv.missing",
    ]);
    const undeclared = networked(["subnet-12345678"]);
    undeclared.platform.config = {
      ...(undeclared.platform.config as object),
      other: output("kv", "arn"),
    };
    expect(messages(undeclared)).toContain(
      "platform.config.other: Only runtime environment and variable references are allowed in config",
    );
    // Declared for variables, but not opted in for outputs.
    const variablesOnly = networked(output("kv", "subnets"));
    variablesOnly.platform.manifest.infrastructureOutputReferences = [];
    expect(messages(variablesOnly)).toContain(
      "platform.config.subnets: Only runtime environment and variable references are allowed in config",
    );
  });
  it("keeps rejecting an output reference in an adapter's runtime config", () => {
    const v = networked(output("kv", "subnets"));
    v.kv.config = { subnets: output("kv", "subnets") };
    expect(messages(v)).toContain(
      "kv.config.subnets: Only runtime environment and variable references are allowed in config",
    );
  });
  it("requires the platform field of a feature an adapter requires", () => {
    expect(messages(networked([]))).toEqual([
      "platform.config.subnets: kv requires vpc, so subnets must be set on the platform",
    ]);
    const without = networked(["subnet-12345678"]);
    without.platform.manifest.provides = [];
    expect(messages(without)).toEqual([
      "kv.manifest.requires: Platform does not provide vpc",
    ]);
    // An adapter that does not require the feature leaves the field optional.
    const optional = networked([]);
    optional.kv.manifest.requires = [];
    expect(messages(optional)).toEqual([]);
  });
  it("tells a platform which features each function's selections require", () => {
    const v = networked(output("kv", "subnets"));
    const features = Object.fromEntries(
      deriveDeployment(v).functions.map((fn) => [fn.id, fn.requiredFeatures]),
    );
    const holders = deriveAccess(v)
      .grants.filter((grant) => grant.selection === "kv")
      .map((grant) => grant.functionId);
    expect(holders.length).toBeGreaterThan(0);
    for (const [id, required] of Object.entries(features))
      expect(required?.includes("vpc"), id).toBe(holders.includes(id));
  });
});
