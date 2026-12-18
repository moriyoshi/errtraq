import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import {
  defineStack,
  deriveDeployment,
  resolveStack,
  stackWarnings,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { memorydbKv } from "@moriyoshi/errtraq-kv-redis/memorydb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";

/** Stack warnings other than the release-role one (every Lambda stack here lacks that role). */
const otherWarnings = (stack: Parameters<typeof stackWarnings>[0]) =>
  stackWarnings(stack).filter(
    (issue) => issue.path !== "platform.config.roles",
  );

/**
 * The last-fired time of an alert rule (`alert:last:<ruleId>`) is in the durable KV group. A
 * durable KV that lives in a VPC (here MemoryDB, selected as `durableKv`) is the case
 * `alerts.lastTriggered` decides: `when-reachable` (the default) keeps the notifier outside the VPC
 * and without a KV grant; `always` grants it and the notifier joins the VPC.
 */
const stackOf = (
  lastTriggered?: "when-reachable" | "always",
  durableKv: "memorydb" | "store" = "memorydb",
) =>
  resolveStack(
    defineStack({
      name: "alerts-last-fired",
      providers: {
        aws: {
          source: "hashicorp/aws",
          version: ">= 6.32.1, < 7.0",
          region: "us-east-1",
          tags: { app: "errtraq" },
        },
      },
      variables: {
        VPC_ID: { type: "string", sensitive: false, default: "vpc-12345678" },
        SUBNETS: {
          type: "string[]",
          sensitive: false,
          default: ["subnet-12345678", "subnet-87654321"],
        },
        SECURITY_GROUPS: {
          type: "string[]",
          sensitive: false,
          default: ["sg-12345678"],
        },
      },
      platform: awsLambda({
        vpcAttach: "required",
        vpcSubnetIds: variable("SUBNETS"),
        vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
      }),
      store: dynamoStore(),
      queue: sqsQueue({ mode: "per-topic" }),
      blob: s3Blob(),
      kv: dynamoKv(),
      ...(durableKv === "memorydb"
        ? {
            durableKv: memorydbKv({
              region: "us-east-1",
              vpc: {
                vpcId: variable("VPC_ID"),
                subnetIds: variable("SUBNETS"),
                securityGroupIds: variable("SECURITY_GROUPS"),
              },
            }),
          }
        : {}),
      // Erasure by subject puts durable KV rows on other roles, so the VPC is not left to every function.
      subjectIndex: {
        suppressionSecretId:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/erasure-AbCdEf",
        peppers: [
          {
            id: "p1",
            secretId:
              "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/pepper-1-AbCdEf",
          },
        ],
        writePepper: "p1",
      },
      alerts: {
        channels: {
          ops: {
            type: "slack",
            urlRef:
              "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/alerts-ops-AbCdEf",
          },
        },
        ...(lastTriggered ? { lastTriggered } : {}),
      },
    }),
  );

const notifierOf = (stack: ReturnType<typeof stackOf>) =>
  deriveDeployment(stack).functions.find((fn) => fn.roles.includes("notifier"));
const grantsOf = (stack: ReturnType<typeof stackOf>, role: string) =>
  deriveDeployment(stack)
    .functions.find((fn) => fn.roles.includes(role as "api"))
    ?.policies.filter((grant) => grant.selection === "durableKv")
    .map((grant) => grant.capability)
    .sort();
const generatedNotifier = (stack: ReturnType<typeof stackOf>) => {
  const ids = deriveDeployment(stack).functions.map((fn) => fn.id);
  const result = generate(stack, {
    outputDirectory: "infra/generated/example",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: Object.fromEntries(ids.map((id) => [id, `build/${id}.zip`])),
  });
  if (result.kind !== "terraform") throw new Error(result.reason);
  const root = JSON.parse(result.files["main.tf.json"] ?? "{}") as {
    module: {
      platform: {
        functions: Record<string, { vpc?: boolean; policies?: string[] }>;
      };
    };
  };
  return root.module.platform.functions.notifier;
};

describe("alerts.lastTriggered over a durable KV that needs a VPC", () => {
  it("validates in every mode", () => {
    for (const mode of [undefined, "when-reachable", "always"] as const)
      expect(validateStack(stackOf(mode))).toEqual([]);
  });
  it("when-reachable (the default) keeps the notifier outside the VPC, without a KV grant", () => {
    for (const mode of [undefined, "when-reachable"] as const) {
      const stack = stackOf(mode);
      expect(notifierOf(stack)?.requiredFeatures).not.toContain("vpc");
      expect(grantsOf(stack, "notifier")).toEqual([]);
      // Nothing writes the value, so the rules API shows `lastTriggered: null` (the plan says so).
      const notifier = generatedNotifier(stack);
      expect(notifier?.vpc).toBe(false);
      expect(
        notifier?.policies?.some((policy) => policy.includes("durable_kv")),
      ).toBe(false);
      expect(otherWarnings(stack)).toEqual([]);
    }
  });
  it("always grants the durable KV and the notifier joins the VPC, with a warning about the NAT", () => {
    const stack = stackOf("always");
    expect(notifierOf(stack)?.requiredFeatures).toContain("vpc");
    expect(grantsOf(stack, "notifier")).toEqual(["write"]);
    expect(grantsOf(stack, "api")).toContain("read");
    const notifier = generatedNotifier(stack);
    expect(notifier?.vpc).toBeUndefined();
    expect(
      notifier?.policies?.some((policy) => policy.includes("durable_kv")),
    ).toBe(true);
    const warnings = otherWarnings(stack).filter(
      (warning) => warning.path === "alerts.lastTriggered",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/NAT gateway/);
  });
  it("without durableKv the store's KV serves it and no mode changes the notifier's network", () => {
    for (const mode of [undefined, "when-reachable", "always"] as const) {
      const stack = stackOf(mode, "store");
      expect(notifierOf(stack)?.requiredFeatures).not.toContain("vpc");
      expect(
        notifierOf(stack)
          ?.policies.filter((grant) => grant.selection === "store")
          .map((grant) => grant.capability),
      ).toEqual(["read", "kv-write"]);
      expect(otherWarnings(stack)).toEqual([]);
    }
  });
});
