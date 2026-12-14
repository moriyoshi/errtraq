import * as blobModule from "@moriyoshi/errtraq-blob-s3";
import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import {
  artifact,
  configReference,
  constructDeployedStack,
  deriveDeployment,
  env,
  out,
  output,
  resolveStack,
  stackValue,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import * as kvModule from "@moriyoshi/errtraq-kv-dynamodb";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import * as lambdaModule from "@moriyoshi/errtraq-platform-aws-lambda";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import * as queueModule from "@moriyoshi/errtraq-queue-sqs";
import { SQS_MAX_BYTES, sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import * as storeModule from "@moriyoshi/errtraq-store-dynamodb";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";
import { create as createPostgres } from "@moriyoshi/errtraq-store-sql/postgres";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { assertSafeStackImports } from "../scripts/adapter-stack-check.js";
import groupedShared from "./aws-dynamodb.js";
import groupedPerTopic from "./aws-dynamodb-per-topic.js";

const copyStack = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value)) as T;

const direct = (stack: typeof groupedShared) =>
  resolveStack({
    ...copyStack(stack),
    recordMode: "direct",
    platform: awsLambda(),
  });
const shared = direct(groupedShared);
const perTopic = direct(groupedPerTopic);

// Estimate of a function role's inline policy size (characters, no whitespace), the quantity
// IAM limits to 10240 per role. The real documents come from the module outputs
// (`infra/modules/aws/{dynamodb,s3,sqs}`) and exist only at plan time, so this mirrors their
// `jsonencode` shapes with deliberately long names. `templatesMatchModules` below checks the
// action lists against the HCL so a module change cannot drift silently.
const ESTIMATE_NAME = "a".repeat(48);
const ESTIMATE_ARN = (service: string, resource: string) =>
  `arn:aws:${service}:ap-northeast-1:123456789012:${resource}`;
const TABLE_ARN = (suffix: string) =>
  ESTIMATE_ARN("dynamodb", `table/${ESTIMATE_NAME}-${suffix}`);
const STORE_INDEXES = [
  "event-project-time",
  "event-issue-time",
  "issue-id",
  "issue-last",
  "issue-first",
  "issue-count",
  "entity-list",
  "erasure-all",
  "erasure-project",
  "erasure-state",
  "erasure-project-state",
  "project-org",
  "facet-count",
];
const S3_PREFIXES = ["envelopes/", "payloads/", "artifacts/"];
const CRON_S3_PREFIXES = ["cron/"];
const OVERFLOW_S3_PREFIXES = ["archive-overflow/"];
const SUBJECT_S3_PREFIXES = ["subject-index/", "erasure/"];
const doc = (...statements: unknown[]) =>
  JSON.stringify({ Version: "2012-10-17", Statement: statements });
const leadingKeys = (...prefixes: string[]) => ({
  "ForAllValues:StringLike": { "dynamodb:LeadingKeys": prefixes },
  Null: { "dynamodb:LeadingKeys": "false" },
});
function estimatePolicy(
  selection: string,
  capability: string,
  purpose = "primary",
): string {
  const store = TABLE_ARN("store-v2");
  const kv = TABLE_ARN("kv");
  const bucket = `arn:aws:s3:::${ESTIMATE_NAME}-blob-123456789012`;
  // The `cron` and `archive-overflow` blob purposes are confined to their own prefixes; every
  // subject-index purpose covers the index and erasure file lists; other purposes are estimated
  // with the primary prefixes, an upper bound for them.
  const prefixes =
    selection === "blob" && purpose === "cron"
      ? CRON_S3_PREFIXES
      : selection === "blob" && purpose === "archive-overflow"
        ? OVERFLOW_S3_PREFIXES
        : selection === "blob" && purpose === "subject-index"
          ? SUBJECT_S3_PREFIXES
          : S3_PREFIXES;
  const objects = prefixes.map((prefix) => `${bucket}/${prefix}*`);
  const listCondition = {
    StringLike: { "s3:prefix": prefixes.map((prefix) => `${prefix}*`) },
  };
  const queue = ESTIMATE_ARN("sqs", `${ESTIMATE_NAME}-ingest-record.fifo`);
  const key = (table: string, actions: string[], ...prefixes: string[]) =>
    doc({
      Effect: "Allow",
      Action: actions,
      Resource: [table],
      Condition: leadingKeys(...prefixes),
    });
  const templates: Record<string, string> = {
    "store/read": doc({
      Effect: "Allow",
      Action: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"],
      Resource: [
        store,
        ...STORE_INDEXES.map((name) => `${store}/index/${name}`),
      ],
    }),
    "store/write": doc({
      Effect: "Allow",
      Action: ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"],
      Resource: [store],
    }),
    "store/delete": key(store, ["dynamodb:BatchWriteItem"], "EV|*"),
    "store/key-read": key(store, ["dynamodb:GetItem"], "KEY|*"),
    "store/project-read": key(store, ["dynamodb:GetItem"], "PROJECT|*"),
    "store/release-read": key(
      store,
      ["dynamodb:GetItem"],
      "DEBUG|*",
      "BUNDLE|*",
    ),
    "store/metadata-delete": key(
      store,
      ["dynamodb:DeleteItem"],
      "ORGSLUG|*",
      "PROJECTSLUG|*",
      "TOKEN|*",
      "RELEASE|*",
      "KEY|*",
      "KEYID|*",
      "DEBUG|*",
      "BUNDLE|*",
    ),
    "store/kv-delete": key(store, ["dynamodb:DeleteItem"], "KV|*"),
    "store/bundle-cleanup": doc(
      {
        Effect: "Allow",
        Action: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"],
        Resource: [store],
        Condition: leadingKeys("BUNDLE|*", "DEBUG|*", "PROJECT|*"),
      },
      {
        Effect: "Allow",
        Action: ["dynamodb:Query"],
        Resource: [`${store}/index/entity-list`, `${store}/index/issue-id`],
      },
      {
        Effect: "Allow",
        Action: ["dynamodb:PutItem", "dynamodb:DeleteItem"],
        Resource: [store],
        Condition: leadingKeys("BUNDLE|*", "DEBUG|*"),
      },
    ),
    // The project purge (mirrors `project-purge` in the module): reads and index queries, deletes
    // and the mark, tombstone and key revocation puts, each under its key prefixes.
    "store/project-purge": doc(
      {
        Effect: "Allow",
        Action: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"],
        Resource: [store],
        Condition: leadingKeys(
          ...[
            "PROJECT",
            "PROJECTSLUG",
            "IS",
            "ISSUEID",
            "HB",
            "FV",
            "FT",
            "REL",
            "RELEASE",
            "BUNDLE",
            "DEBUG",
            "KEY",
            "KEYID",
            "ARCHIVE",
            "ERASURE",
            "SUBJECTMANIFEST",
          ].map((prefix) => `${prefix}|*`),
        ),
      },
      {
        Effect: "Allow",
        Action: ["dynamodb:Query"],
        Resource: [
          "entity-list",
          "issue-last",
          "issue-id",
          "erasure-project",
        ].map((name) => `${store}/index/${name}`),
      },
      {
        Effect: "Allow",
        Action: ["dynamodb:BatchWriteItem"],
        Resource: [store],
        Condition: leadingKeys(
          ...[
            "IS",
            "ISSUEID",
            "HB",
            "FV",
            "FT",
            "REL",
            "RELEASE",
            "BUNDLE",
            "DEBUG",
            "KEY",
            "KEYID",
            "ARCHIVE",
            "ERASURE",
            "SUBJECTMANIFEST",
          ].map((prefix) => `${prefix}|*`),
        ),
      },
      {
        Effect: "Allow",
        Action: ["dynamodb:PutItem"],
        Resource: [store],
        Condition: leadingKeys(
          "PROJECT|*",
          "PROJECTSLUG|*",
          "KEY|*",
          "KEYID|*",
        ),
      },
    ),
    "kv/read": doc({
      Effect: "Allow",
      Action: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"],
      Resource: [kv],
    }),
    "kv/write": doc({
      Effect: "Allow",
      Action: ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"],
      Resource: [kv],
    }),
    "kv/delete": doc({
      Effect: "Allow",
      Action: ["dynamodb:DeleteItem"],
      Resource: [kv],
    }),
    "blob/read": doc(
      { Effect: "Allow", Action: ["s3:GetObject"], Resource: objects },
      {
        Effect: "Allow",
        Action: ["s3:ListBucket"],
        Resource: bucket,
        Condition: listCondition,
      },
    ),
    "blob/write": doc({
      Effect: "Allow",
      Action: ["s3:PutObject", "s3:AbortMultipartUpload"],
      Resource: objects,
    }),
    "blob/delete": doc({
      Effect: "Allow",
      Action: ["s3:DeleteObject"],
      Resource: objects,
    }),
    "blob/list": doc({
      Effect: "Allow",
      Action: ["s3:ListBucket"],
      Resource: bucket,
      Condition: listCondition,
    }),
    "queue/produce": doc({
      Effect: "Allow",
      Action: ["sqs:SendMessage"],
      Resource: queue,
    }),
    "queue/consume": doc({
      Effect: "Allow",
      Action: [
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:ChangeMessageVisibility",
        "sqs:GetQueueAttributes",
      ],
      Resource: queue,
    }),
  };
  const found = templates[`${selection}/${capability}`];
  if (found === undefined)
    throw new Error(`no policy template for ${selection}/${capability}`);
  return found;
}
/** The log policy the lambda-app module adds to every role. */
const LOG_POLICY = doc({
  Effect: "Allow",
  Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
  Resource: `${ESTIMATE_ARN("logs", `log-group:/aws/lambda/${ESTIMATE_NAME}-consumer`)}:*`,
});
function roleInlinePolicySize(
  grants: readonly {
    selection: string;
    capability: string;
    purpose?: string;
  }[],
): number {
  return (
    grants.reduce(
      (total, grant) =>
        total +
        estimatePolicy(grant.selection, grant.capability, grant.purpose).length,
      0,
    ) + LOG_POLICY.length
  );
}

const names = (items: { binding: { name: string } }[]) =>
  items.map((item) => item.binding.name).sort();
describe("AWS descriptor stacks", () => {
  it("defaults Lambda SQS stacks to grouped recording with isolated permissions", () => {
    for (const stack of [groupedShared, groupedPerTopic]) {
      const view = deriveDeployment(stack);
      expect(stack.recordMode).toBe("grouped");
      const consumer = view.functions.find((fn) => fn.id === "consumer");
      const record = view.functions.find((fn) => fn.id === "record");
      expect(
        consumer?.policies
          .filter((p) => p.selection === "store")
          .map((p) => p.capability),
      ).toEqual(["release-read"]);
      expect(
        consumer?.policies.some(
          (p) =>
            p.selection === "queue" &&
            p.capability === "produce" &&
            p.purpose === "record",
        ),
      ).toBe(true);
      expect(
        record?.policies.some(
          (p) => p.selection === "store" && p.capability === "write",
        ),
      ).toBe(true);
      expect(
        view.triggers.some(
          (t) =>
            t.kind === "queue" &&
            t.functionId === "record" &&
            t.topics.includes("record"),
        ),
      ).toBe(true);
    }
  });
  it("authorizes external Postgres with a scoped secret binding for every required role", () => {
    const base = copyStack(shared);
    const selected = postgres(variable("POSTGRES_SECRET_ARN"));
    const stack = {
      ...base,
      store: selected,
      variables: {
        POSTGRES_SECRET_ARN: { type: "string" as const, sensitive: false },
      },
    };
    expect(validateStack(stack)).toEqual([]);
    const view = deriveDeployment(resolveStack(stack));
    for (const id of ["ingest", "api", "consumer"])
      expect(view.functions.find((fn) => fn.id === id)?.secretReads).toEqual([
        expect.objectContaining({ bindingName: "ERRTRAQ_POSTGRES_SECRET" }),
      ]);
    // The cron role runs bundle-cleanup against the store, so it needs the secret as well.
    expect(view.functions.find((fn) => fn.id === "cron")?.secretReads).toEqual([
      expect.objectContaining({ bindingName: "ERRTRAQ_POSTGRES_SECRET" }),
    ]);
    const missing = {
      ...stack,
      store: { ...selected, infra: { ...selected.infra, bindings: [] } },
    };
    expect(
      validateStack(missing).some((issue) =>
        issue.message.includes("with an IAM policy"),
      ),
    ).toBe(true);
  });
  it("constructs the real Postgres secret-mode adapter with the delivered Lambda secret source", async () => {
    const stack = resolveStack({
      ...copyStack(shared),
      store: postgres(variable("POSTGRES_SECRET_ARN")),
      variables: { POSTGRES_SECRET_ARN: { type: "string", sensitive: false } },
    });
    const fn = deriveDeployment(stack).functions.find(
      (item) => item.id === "ingest",
    );
    if (!fn) throw new Error("Missing ingest function");
    const arn =
      "arn:aws:secretsmanager:us-east-1:123456789012:secret:postgres-ABC123";
    const environment = Object.fromEntries(
      [...fn.envBindings, ...fn.secretBindings].map((item) => [
        item.binding.name,
        item.binding.kind === "secret" ? arn : "value",
      ]),
    );
    const read = vi.fn(async () => "postgresql://user:password@localhost/db");
    const built = await constructDeployedStack(
      stack,
      "ingest",
      environment,
      async (name) =>
        name === "@moriyoshi/errtraq-store-sql/postgres"
          ? { create: createPostgres }
          : { create: () => ({}) },
      undefined,
      { read },
    );
    expect(read).toHaveBeenCalledWith(arn);
    expect(built.instances.get("store")).toBeDefined();
    await built.close();
  });
  it("requires the DLQ receive limit to cover the consumer missing-claim attempts", () => {
    const bad = {
      ...copyStack(shared),
      queue: sqsQueue({ maxReceiveCount: 4 }),
    };
    expect(
      validateStack(bad).some(
        (issue) =>
          issue.message.includes("at least 5") &&
          issue.message.includes("consumer"),
      ),
    ).toBe(true);
    expect(
      validateStack({
        ...copyStack(shared),
        queue: sqsQueue({ maxReceiveCount: 5 }),
      }),
    ).toEqual([]);
    expect(
      validateStack({ ...copyStack(shared), queue: sqsQueue({ dlq: false }) }),
    ).toEqual([]);
  });
  it("grants the grouped consumer project reads only for a per-issue limit", () => {
    for (const stack of [groupedShared, groupedPerTopic]) {
      for (const [limit, granted] of [
        [{}, false],
        [{ newIssueCap: { issues: 5, windowSec: 60 } }, false],
        [{ issueRateLimit: { events: 5, windowSec: 60 } }, true],
      ] as const) {
        const view = deriveDeployment(
          resolveStack({ ...copyStack(stack), rateRejection: limit }),
        );
        const consumer = view.functions.find((fn) => fn.id === "consumer");
        expect(
          consumer?.policies
            .filter((p) => p.selection === "store")
            .map((p) => `${p.capability}:${p.purpose}`),
        ).toEqual(
          granted
            ? ["release-read:primary", "project-read:primary"]
            : ["release-read:primary"],
        );
        // Symbolication always reads debug-ID owners; project records only for the limit.
        expect(
          consumer?.policies
            .filter((p) => p.selection === "store")
            .map((p) => p.policyOutput),
        ).toEqual(
          (granted ? ["release-read", "project-read"] : ["release-read"]).map(
            (name) => output("store", "policies", name, "primary"),
          ),
        );
        expect(
          names(
            consumer?.envBindings.filter((b) => b.selection === "store") ?? [],
          ),
        ).toEqual(["ERRTRAQ_STORE_TABLE"]);
        // The record role and every other role keep their grants.
        for (const fn of view.functions.filter((f) => f.id !== "consumer"))
          expect(fn.policies.some((p) => p.capability === "project-read")).toBe(
            false,
          );
      }
    }
  });
  it("checks the platform-declared stack name limit before generation", () => {
    expect(
      validateStack({ ...copyStack(shared), name: "a".repeat(40) }),
    ).toEqual([]);
    expect(
      validateStack({ ...copyStack(shared), name: "a".repeat(41) }),
    ).toContainEqual({
      path: "name",
      message:
        "Stack name exceeds 40 characters allowed by platform aws-lambda",
    });
    const smaller = {
      ...copyStack(shared),
      name: "sixsix",
      platform: {
        ...shared.platform,
        manifest: { ...shared.platform.manifest, maxStackNameLength: 5 },
      },
    };
    expect(validateStack(smaller)).toContainEqual({
      path: "name",
      message: "Stack name exceeds 5 characters allowed by platform aws-lambda",
    });
  });
  it("derives functions, scoped bindings, policies, and a shared trigger", () => {
    expect(validateStack(shared)).toEqual([]);
    const view = deriveDeployment(shared);
    expect(view.functions.map((fn) => fn.id)).toEqual([
      "ingest",
      "api",
      "consumer",
      "cron",
    ]);
    const byId = Object.fromEntries(view.functions.map((fn) => [fn.id, fn]));
    expect(names(byId.ingest?.envBindings ?? [])).toEqual([
      "ERRTRAQ_BLOB_BUCKET",
      "ERRTRAQ_INGEST_RATE_LIMIT",
      "ERRTRAQ_KV_TABLE",
      "ERRTRAQ_QUEUE_SHARED_URL",
      "ERRTRAQ_STORE_TABLE",
    ]);
    expect(names(byId.api?.envBindings ?? [])).toEqual([
      "ERRTRAQ_BLOB_BUCKET",
      "ERRTRAQ_STORE_TABLE",
    ]);
    expect(names(byId.consumer?.envBindings ?? [])).toEqual([
      "ERRTRAQ_BLOB_BUCKET",
      "ERRTRAQ_QUEUE_SOURCE_SHARED",
      "ERRTRAQ_STORE_TABLE",
    ]);
    expect(names(byId.cron?.envBindings ?? [])).toEqual([
      "ERRTRAQ_BLOB_BUCKET",
      "ERRTRAQ_QUEUE_SHARED_URL",
      "ERRTRAQ_STORE_TABLE",
    ]);
    expect(byId.ingest?.http).toEqual(["ingest"]);
    expect(byId.api?.http).toEqual(["api"]);
    expect(byId.consumer?.settings).toMatchObject({ timeoutSec: 30 });
    expect(byId.ingest?.artifact).toEqual(artifact("ingest"));
    expect(
      byId.ingest?.policies.map((grant) => grant.policyOutput),
    ).toContainEqual(output("queue", "policies", "produce", "shared"));
    expect(
      byId.api?.policies.some((grant) => grant.selection === "queue"),
    ).toBe(false);
    expect(
      byId.consumer?.policies.map((grant) => grant.policyOutput),
    ).toContainEqual(output("queue", "policies", "consume", "shared"));
    for (const fn of view.functions) {
      for (const grant of fn.policies) {
        expect(grant.policyOutput).toEqual(
          output(grant.selection, "policies", grant.capability, grant.purpose),
        );
      }
    }
    const policyKeys = (id: string) =>
      (byId[id]?.policies ?? [])
        .map(
          (grant) => `${grant.selection}:${grant.capability}:${grant.purpose}`,
        )
        .sort();
    expect(policyKeys("ingest")).toEqual([
      "blob:delete:primary",
      "blob:write:primary",
      "kv:read:primary",
      "kv:write:primary",
      "queue:produce:shared",
      "store:key-read:primary",
    ]);
    expect(policyKeys("api")).toEqual([
      "blob:read:primary",
      "store:metadata-delete:primary",
      "store:read:primary",
      "store:write:primary",
    ]);
    expect(policyKeys("consumer")).toEqual([
      "blob:delete:primary",
      "blob:read:primary",
      "blob:write:primary",
      "queue:consume:shared",
      "store:read:primary",
      "store:write:primary",
    ]);
    // The cron role holds the DynamoDB `bundle-cleanup` policy instead of the generic store
    // `write` and `metadata-delete` (no erasure here), and its cursor under the `cron` blob purpose:
    // no blob write on the primary prefixes.
    expect(policyKeys("cron")).toEqual([
      "blob:delete:cron",
      "blob:delete:primary",
      "blob:delete:subject-index",
      "blob:list:primary",
      "blob:list:subject-index",
      "blob:read:cron",
      "blob:read:primary",
      "blob:write:cron",
      "queue:produce:shared",
      "store:bundle-cleanup:primary",
      "store:delete:primary",
      "store:project-purge:primary",
      "store:read:primary",
    ]);
    expect(view.triggers).toEqual([
      {
        kind: "queue",
        functionId: "consumer",
        physical: "shared",
        eventSourceBinding: "ERRTRAQ_QUEUE_SOURCE_SHARED",
        resource: output("queue", "queues", "shared", "arn"),
        topics: ["ingest"],
        settings: {
          visibilityTimeoutSec: 180,
          batchSize: 10,
          dlq: { enabled: true, maxReceiveCount: 5 },
        },
      },
      {
        kind: "cron",
        functionId: "cron",
        name: "staged-recovery",
        schedule: "*/5 * * * *",
      },
      {
        kind: "cron",
        functionId: "cron",
        name: "bundle-cleanup",
        schedule: "*/15 * * * *",
      },
      {
        kind: "cron",
        functionId: "cron",
        name: "retention",
        schedule: "15 * * * *",
      },
      {
        kind: "cron",
        functionId: "cron",
        name: "project-delete",
        schedule: "*/5 * * * *",
      },
    ]);
    expect(
      shared.platform.infra.inputs(shared.platform.config, view),
    ).toMatchObject({
      functions: {
        ingest: { artifact: artifact("ingest"), http: ["ingest"] },
        consumer: { timeout_sec: 30 },
      },
      queue_triggers: {
        shared: {
          function_id: "consumer",
          resource: output("queue", "queues", "shared", "arn"),
          batch_size: 10,
          visibility_timeout_sec: 180,
        },
      },
    });
  });
  it("isolates queue bindings and policies per active topic", () => {
    expect(validateStack(perTopic)).toEqual([]);
    const view = deriveDeployment(perTopic);
    const ingest = view.functions.find((fn) => fn.id === "ingest");
    const consumer = view.functions.find((fn) => fn.id === "consumer");
    expect(names(ingest?.envBindings ?? [])).toContain(
      "ERRTRAQ_QUEUE_INGEST_URL",
    );
    expect(names(ingest?.envBindings ?? [])).not.toContain(
      "ERRTRAQ_QUEUE_NOTIFICATIONS_URL",
    );
    expect(names(consumer?.envBindings ?? [])).not.toContain(
      "ERRTRAQ_QUEUE_NOTIFICATIONS_URL",
    );
    expect(names(consumer?.envBindings ?? [])).not.toContain(
      "ERRTRAQ_QUEUE_INGEST_URL",
    );
    expect(
      ingest?.policies
        .filter((grant) => grant.selection === "queue")
        .map((grant) => grant.policyOutput),
    ).toEqual([output("queue", "policies", "produce", "ingest")]);
    expect(
      consumer?.policies
        .filter(
          (grant) =>
            grant.selection === "queue" && grant.capability === "consume",
        )
        .map((grant) => grant.policyOutput),
    ).toEqual([output("queue", "policies", "consume", "ingest")]);
    expect(
      view.triggers
        .filter((trigger) => trigger.kind === "queue")
        .map((trigger) => ({
          physical: trigger.physical,
          functionId: trigger.functionId,
          topics: trigger.topics,
        })),
    ).toEqual([
      { physical: "ingest", functionId: "consumer", topics: ["ingest"] },
    ]);
    expect(
      perTopic.queue.infra.topics?.routes["archive.project"].physical,
    ).toBe("archive_project");
  });
  it("provisions the notifications queue and the notifier only for a stack with alerts", () => {
    const secret =
      "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/ops-AbCdEf";
    const alerts = {
      channels: { ops: { type: "slack" as const, urlRef: secret } },
    };
    // The flag alone is refused: notifications are produced by alerts, and nothing would consume.
    expect(
      validateStack({
        ...copyStack(perTopic),
        features: { notifications: true },
      }).map((issue) => issue.path),
    ).toContain("features.notifications");
    const enabled = { ...copyStack(perTopic), alerts };
    expect(validateStack(enabled)).toEqual([]);
    const view = deriveDeployment(enabled);
    const inputs = enabled.queue.infra.inputs(enabled.queue.config, view);
    expect(Object.keys(inputs.physical_queues ?? {})).toEqual([
      "ingest",
      "notifications",
    ]);
    // M7d: the notifier is a function of its own with the consume grant on the queue it triggers
    // from, store read, and the channel secret read; no other function reads that secret.
    const notifier = view.functions.find((fn) => fn.id === "notifier");
    expect(notifier?.roles).toEqual(["notifier"]);
    expect(notifier?.http).toEqual([]);
    expect(
      notifier?.policies.map((grant) => grant.policyOutput),
    ).toContainEqual(output("queue", "policies", "consume", "notifications"));
    expect(
      notifier?.policies
        .filter((grant) => grant.selection === "store")
        .map((grant) => grant.capability),
      // `kv-write` is the durable KV group's last-fired time (`alert:last:<ruleId>`), in the
      // store's KV: PutItem and UpdateItem on `KV|*` alone, not the table-wide write.
    ).toEqual(["read", "kv-write"]);
    expect(notifier?.secretReads.map((item) => item.identifier)).toEqual([
      secret,
    ]);
    expect(
      view.functions
        .filter((fn) => fn.id !== "notifier")
        .flatMap((fn) => fn.secretReads),
    ).toEqual([]);
    expect(
      view.triggers
        .filter((trigger) => trigger.kind === "queue")
        .map((trigger) => [trigger.physical, trigger.functionId]),
    ).toEqual([
      ["ingest", "consumer"],
      ["notifications", "notifier"],
    ]);
    // The evaluating roles produce to it; the consumer of a stack without alerts has no such grant.
    for (const id of ["consumer", "api"])
      expect(
        view.functions
          .find((fn) => fn.id === id)
          ?.policies.map((grant) => grant.policyOutput),
      ).toContainEqual(output("queue", "policies", "produce", "notifications"));
    expect(
      deriveDeployment(copyStack(perTopic)).functions.some(
        (fn) => fn.id === "notifier",
      ),
    ).toBe(false);
  });
  it("threads the safe stack protection choice into both tables and the bucket", () => {
    const production = resolveStack(copyStack(shared));
    const disposable = resolveStack({
      ...copyStack(shared),
      protection: "disposable",
    });
    expect(production.protection).toBe("production");
    expect(disposable.protection).toBe("disposable");
    for (const stack of [production, disposable]) {
      const view = deriveDeployment(stack);
      for (const item of [stack.store, stack.kv, stack.blob])
        expect(item.infra.inputs(item.config, view).protection).toEqual(
          stackValue("protection"),
        );
    }
    expect(
      validateStack({ ...copyStack(shared), protection: "invalid" }).length,
    ).toBeGreaterThan(0);
  });
  it("grants cron the staged-envelope recovery capabilities", () => {
    const cron = deriveDeployment(perTopic).functions.find(
      (fn) => fn.id === "cron",
    );
    expect(
      cron?.policies.map((grant) => [
        grant.selection,
        grant.capability,
        grant.purpose,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["blob", "read", "primary"],
        ["blob", "list", "primary"],
        ["queue", "produce", "ingest"],
      ]),
    );
    expect(cron?.envBindings.map((item) => item.binding.name)).toContain(
      "ERRTRAQ_QUEUE_INGEST_URL",
    );
  });
  it("publishes honest adapter capabilities, resource policies and AWS bounds", () => {
    expect(SQS_MAX_BYTES).toBe(1_048_576);
    expect(sqsQueue().manifest.capabilities).toMatchObject({
      delivery: "push",
      maxBytes: 1_048_576,
      delay: true,
      dlq: true,
      visibilityTimeout: true,
    });
    expect(
      sqsQueue({ dlq: false }).infra.topics?.settings?.record?.dlq,
    ).toEqual({ enabled: true, maxReceiveCount: 5 });
    expect(dynamoStore().manifest.capabilities).toEqual({
      textSearch: false,
      issueStats: true,
      tagFacets: true,
      lastSeenRangeOnOtherSort: false,
      recordEvents: true,
      deleteStrategy: "explicit",
    });
    // The staging purpose was dropped with write-ahead staging (D5).
    expect(s3Blob().infra.capabilities.write?.staging).toBeUndefined();
    expect(s3Blob().infra.capabilities.write?.primary).toEqual(
      outPolicy("write", "primary"),
    );
    expect(dynamoKv().infra.capabilities.write?.primary).toEqual(
      outPolicy("write", "primary"),
    );
    expect(dynamoKv().infra.capabilities.delete?.primary).toEqual(
      outPolicy("delete", "primary"),
    );
    expect(() => sqsQueue({ batchSize: 11 })).toThrow();
    expect(() => sqsQueue({ visibilityTimeoutSec: 43201 })).toThrow();
    expect(() =>
      awsLambda({ settings: { consumer: { timeoutSec: 901 } } }),
    ).toThrow();
    const bad = {
      ...copyStack(shared),
      queue: sqsQueue({ visibilityTimeoutSec: 179 }),
    };
    expect(
      validateStack(bad).some((issue) => issue.message.includes("six times")),
    ).toBe(true);
    const reserved = {
      ...copyStack(shared),
      blob: {
        ...shared.blob,
        infra: {
          ...shared.blob.infra,
          bindings: [
            {
              name: "AWS_REGION",
              kind: "env" as const,
              purpose: "primary",
              value: "x",
            },
          ],
        },
      },
    };
    expect(
      validateStack(reserved).some((issue) =>
        issue.message.includes("Reserved binding name"),
      ),
    ).toBe(true);
  });
  it("carries Lambda settings, grouping, HTTP exposure, and queue options into the view", () => {
    const customized = {
      ...copyStack(shared),
      outputs: { ingest_url: output("platform", "ingest_url") },
      platform: awsLambda({
        split: ["consumer", "cron"],
        http: ["ingest"],
        settings: {
          consumer: { memoryMb: 1024, timeoutSec: 45, architecture: "arm64" },
        },
      }),
      queue: sqsQueue({
        visibilityTimeoutSec: 270,
        batchSize: 5,
        maxConcurrency: 7,
        dlq: false,
      }),
    };
    expect(validateStack(customized)).toEqual([]);
    const view = deriveDeployment(customized);
    const web = view.functions.find((fn) => fn.roles.includes("ingest"));
    const consumer = view.functions.find((fn) => fn.roles.includes("consumer"));
    expect(web?.roles).toEqual(["ingest", "api"]);
    expect(web?.http).toEqual(["ingest"]);
    expect(consumer?.settings).toMatchObject({
      memoryMb: 1024,
      timeoutSec: 45,
      architecture: "arm64",
    });
    expect(view.triggers[0]).toMatchObject({
      settings: {
        visibilityTimeoutSec: 270,
        batchSize: 5,
        maxConcurrency: 7,
        dlq: { enabled: false },
      },
    });
    expect(
      customized.platform.infra.inputs(customized.platform.config, view),
    ).toMatchObject({
      functions: {
        consumer: { memory_mb: 1024, timeout_sec: 45, architecture: "arm64" },
      },
      queue_triggers: { shared: { batch_size: 5, max_concurrency: 7 } },
    });
  });
  it("delivers supported Lambda config references to each function needing the store", () => {
    const base = copyStack(shared);
    for (const [kind, ref] of [
      ["env", env("EXTERNAL")],
      ["variable", variable("EXTERNAL")],
    ] as const) {
      const v = {
        ...base,
        variables: { EXTERNAL: { type: "string" as const, sensitive: false } },
        store: {
          ...base.store,
          manifest: {
            ...base.store.manifest,
            configSchema: z.object({ endpoint: configReference(z.string()) }),
          },
          config: { endpoint: ref },
        },
      };
      expect(validateStack(v)).toEqual([]);
      const view = deriveDeployment(resolveStack(v));
      const name = `ERRTRAQ_CONFIG_${kind === "env" ? "ENV" : "VAR"}_EXTERNAL`;
      expect(
        view.functions
          .find((fn) => fn.id === "ingest")
          ?.envBindings.map((item) => item.binding.name),
      ).toContain(name);
    }
  });
  it("rejects Lambda queue triggers without a visibility timeout", () => {
    const queue = sqsQueue();
    if (!queue.infra.topics) throw new Error("missing queue routes");
    const v = {
      ...copyStack(shared),
      queue: {
        ...queue,
        manifest: {
          ...queue.manifest,
          capabilities: {
            ...queue.manifest.capabilities,
            visibilityTimeout: false,
          },
        },
        infra: {
          ...queue.infra,
          topics: {
            ...queue.infra.topics,
            settings: { shared: { batchSize: 10 } },
          },
        },
      },
    };
    expect(
      validateStack(v).some((issue) =>
        issue.message.includes("requires a visibility timeout for Lambda"),
      ),
    ).toBe(true);
  });
  it("passes per-function URL auth, concurrency and runtime settings", () => {
    const v = {
      ...copyStack(shared),
      platform: awsLambda({
        runtime: "nodejs22.x",
        handler: "app.handle",
        settings: { ingest: { urlAuth: "AWS_IAM", reservedConcurrency: 5 } },
      }),
    };
    expect(validateStack(v)).toEqual([]);
    const view = deriveDeployment(v);
    expect(v.platform.infra.inputs(v.platform.config, view)).toMatchObject({
      runtime: "nodejs22.x",
      handler: "app.handle",
      functions: {
        ingest: { auth_type: "AWS_IAM", reserved_concurrency: 5 },
        api: { auth_type: "NONE" },
      },
    });
    expect(() =>
      awsLambda({ settings: { ingest: { reservedConcurrency: -1 } } }),
    ).toThrow();
  });
  it.each([
    ["shared record queue", () => shared],
    ["per-topic queues", () => perTopic],
  ])(
    "keeps role policy sizes inside IAM's inline-policy limit with real headroom (%s)",
    (_label, pick) => {
      const view = deriveDeployment(pick());
      const limit = 10240;
      const sizes = view.functions.map((fn) => {
        expect(fn.secretReads).toHaveLength(0);
        return {
          id: fn.id,
          grants: fn.policies.length,
          size: roleInlinePolicySize(fn.policies),
        };
      });
      for (const item of sizes) {
        // IAM counts the characters of every inline policy of the role, without whitespace; the
        // estimate is compact JSON of the module documents plus the log policy, with long names.
        expect(item.size, `${item.id} inline policy size`).toBeLessThan(limit);
        // Keep a fifth of the limit free: a new grant or a longer name still fits. (It was a
        // quarter until the project purge's policy joined the cron role, the widest, at ~7.9 KB.)
        expect(item.size, `${item.id} headroom`).toBeLessThan(limit * 0.8);
      }
      // The cron role is the widest: with the retention sweep it holds store delete as well, and
      // with the project purge its policy (four store policies, three `cron` blob, three primary
      // blob, two subject-index blob and one queue produce).
      expect(Math.max(...sizes.map((item) => item.grants))).toBe(13);
      // The mirror covers every grant shape the stack uses; an unknown one throws instead of
      // being counted as zero.
      expect(() =>
        roleInlinePolicySize([{ selection: "nope", capability: "read" }]),
      ).toThrow(/no policy template/);
    },
  );
  it("keeps the policy size mirror in step with the module actions", async () => {
    const { readFile } = await import("node:fs/promises");
    const modules = {
      store: "dynamodb",
      kv: "dynamodb",
      blob: "s3",
      queue: "sqs",
    } as const;
    const combos = [
      "store/read",
      "store/write",
      "store/delete",
      "store/key-read",
      "store/metadata-delete",
      "store/project-purge",
      "kv/read",
      "kv/write",
      "kv/delete",
      "blob/read",
      "blob/write",
      "blob/delete",
      "blob/list",
      "queue/produce",
      "queue/consume",
    ];
    for (const combo of combos) {
      const [selection, capability] = combo.split("/") as [
        keyof typeof modules,
        string,
      ];
      const hcl = await readFile(
        new URL(
          `../infra/modules/aws/${modules[selection]}/main.tf`,
          import.meta.url,
        ),
        "utf8",
      );
      const parsed = JSON.parse(estimatePolicy(selection, capability)) as {
        Statement: { Action: string[] }[];
      };
      for (const statement of parsed.Statement)
        for (const action of statement.Action)
          expect(hcl, `${combo} ${action}`).toContain(`"${action}"`);
    }
  });
  it("keeps stack helpers free of runtime imports", async () => {
    for (const path of [
      "../packages/adapters/blob-s3/src/stack.ts",
      "../packages/adapters/kv-dynamodb/src/stack.ts",
      "../packages/adapters/queue-sqs/src/stack.ts",
      "../packages/adapters/store-dynamodb/src/stack.ts",
      "../packages/platforms/aws-lambda/src/stack.ts",
    ]) {
      await expect(
        assertSafeStackImports(new URL(path, import.meta.url)),
      ).resolves.toBeUndefined();
    }
  });
  it("exports only the runtime triple and fails clearly until M3", () => {
    const context = { config: {}, bindings: {}, dependencies: {} };
    for (const [name, module] of [
      ["platform-aws-lambda", lambdaModule],
    ] as const) {
      expect(Object.keys(module).sort()).toEqual([
        "create",
        "infra",
        "manifest",
      ]);
      expect(() => module.create(context)).toThrow(
        `${name} runtime not implemented until M3`,
      );
    }
    expect(Object.keys(storeModule).sort()).toEqual([
      "create",
      "infra",
      "manifest",
    ]);
    expect(() => storeModule.create(context)).toThrow("table binding");
    expect(Object.keys(kvModule).sort()).toEqual([
      "create",
      "infra",
      "manifest",
    ]);
    expect(() => kvModule.create(context)).toThrow("table binding");
    expect(Object.keys(queueModule).sort()).toEqual([
      "create",
      "infra",
      "manifest",
    ]);
    expect(() => queueModule.create({ ...context, config: {} })).toThrow(
      "Missing SQS region",
    );
    expect(Object.keys(blobModule).sort()).toEqual([
      "create",
      "infra",
      "manifest",
    ]);
    expect(() => blobModule.create(context)).toThrow(
      "Missing S3 bucket binding",
    );
  });
});
function outPolicy(capability: string, purpose: string) {
  return out("policies", capability, purpose);
}
