import { describe, expect, it } from "vitest";
import { inventory, probe } from "./inventory.mjs";
import { runProbe } from "./lib.mjs";
import {
  awsRouter,
  members,
  STACK,
  tag,
  testContext,
  xml,
} from "./testing.mjs";

const SECRET = `errtraq/bootstrap/${STACK}`;

/** The account: `left` is what a destroy left behind; unrelated resources of other stacks are always present. */
function account(left = {}) {
  const other = "errtraq-other";
  return awsRouter([
    {
      method: "GET",
      path: /^\/2015-03-31\/functions\/$/,
      handle: () => ({
        Functions: [...(left.functions ?? []), other].map((FunctionName) => ({
          FunctionName,
        })),
      }),
    },
    {
      target: "DynamoDB_20120810.ListTables",
      handle: (request) =>
        request.json.ExclusiveStartTableName
          ? { TableNames: [`${STACK}-kv`] }
          : {
              TableNames: [`${other}-kv`, ...(left.tables ?? [])],
              LastEvaluatedTableName: left.tables ? "next" : undefined,
            },
    },
    {
      target: "AmazonSQS.ListQueues",
      handle: (request) => {
        expect(request.json.QueueNamePrefix).toBe(`${STACK}-`);
        return {
          QueueUrls: (left.queues ?? []).map(
            (name) =>
              `https://sqs.eu-west-1.amazonaws.com/123456789012/${name}`,
          ),
        };
      },
    },
    {
      method: "GET",
      host: /^s3\./,
      handle: (request) => {
        expect(request.query.prefix).toBe("errtraq-t1-");
        return `<ListAllMyBucketsResult><Buckets>${members((left.buckets ?? []).map((n) => tag("Name", n))).replaceAll("member", "Bucket")}</Buckets></ListAllMyBucketsResult>`;
      },
    },
    {
      action: "ListRoles",
      handle: () =>
        xml(
          "ListRoles",
          `<Roles>${members([...(left.roles ?? []), other].map((n) => tag("RoleName", n)))}</Roles><IsTruncated>false</IsTruncated>`,
        ),
    },
    {
      target: "Logs_20140328.DescribeLogGroups",
      handle: () => ({
        logGroups: (left.logGroups ?? []).map((logGroupName) => ({
          logGroupName,
        })),
      }),
    },
    {
      target: "AWSEvents.ListRules",
      handle: () => ({ Rules: (left.rules ?? []).map((Name) => ({ Name })) }),
    },
    {
      action: "DescribeAlarms",
      handle: () =>
        xml(
          "DescribeAlarms",
          `<MetricAlarms>${members((left.alarms ?? []).map((n) => tag("AlarmName", n)))}</MetricAlarms>`,
        ),
    },
    {
      target: "secretsmanager.ListSecrets",
      handle: () => ({
        SecretList: (left.secrets ?? []).map((Name) => ({ Name })),
      }),
    },
  ]);
}

describe("inventory probe", () => {
  it("passes on an empty account of this stack and lists the bootstrap secret as outside Terraform", async () => {
    const { ctx, output } = await testContext({
      deps: { awsFetch: account({ secrets: [SECRET] }) },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary()).toEqual({ pass: 9, fail: 0, skip: 0 });
    expect(output()).toContain(
      `INFO inventory Secrets Manager secrets: outside Terraform: 1 to delete or accept: ${SECRET}`,
    );
  });
  it("fails a category with a leftover and follows pagination", async () => {
    const left = {
      functions: [`${STACK}-api`],
      tables: [`${STACK}-store-v2`],
      queues: [`${STACK}-ingest`, `${STACK}-ingest-dlq`],
      buckets: [`${STACK}-20260101abc`],
      roles: [`${STACK}-api`],
      logGroups: [`/aws/lambda/${STACK}-api`],
      rules: [`${STACK}-retention`],
      alarms: [`${STACK}-api-errors`],
      secrets: [`${STACK}-other-secret`],
    };
    const { ctx, output } = await testContext({
      deps: { awsFetch: account(left) },
    });
    const result = await inventory(ctx);
    expect(ctx.report.summary().fail).toBe(9);
    expect(result.owned).toBe(11);
    expect(output()).toContain(
      `FAIL inventory DynamoDB tables: none left: 2 left: ${STACK}-kv, ${STACK}-store-v2`,
    );
    expect(output()).toContain("FAIL inventory SQS queues: none left: 2 left");
    expect(output()).toContain(
      "FAIL inventory Secrets Manager secrets: none left",
    );
  });
  it("only lists in present mode", async () => {
    const { ctx, output } = await testContext({
      flags: { expect: "present" },
      deps: { awsFetch: account({ functions: [`${STACK}-api`] }) },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain(
      `INFO inventory Lambda functions: 1: ${STACK}-api`,
    );
  });
  it("fails a category it cannot list instead of passing it", async () => {
    const aws = awsRouter([
      {
        handle: () => ({
          status: 403,
          body: { __type: "AccessDeniedException" },
        }),
      },
    ]);
    const { ctx, output } = await testContext({ deps: { awsFetch: aws } });
    await runProbe(probe, ctx);
    expect(ctx.report.summary().fail).toBe(9);
    expect(output()).toContain("AccessDeniedException");
  });
});
