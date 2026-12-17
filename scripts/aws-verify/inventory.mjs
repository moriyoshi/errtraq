import { fileURLToPath } from "node:url";
import { child, children, textOf } from "./aws.mjs";
import { main } from "./lib.mjs";

/**
 * Lists what is left under the stack name after `terraform destroy` (the post-destroy check;
 * `--expect empty`, the default) or as a mid-run overview (`--expect present`: never fails). The
 * categories are those of the r1217 shell checks: Lambda functions, DynamoDB tables, SQS queues
 * (including dead-letter queues), S3 buckets, IAM roles, CloudWatch log groups, EventBridge rules,
 * CloudWatch alarms and Secrets Manager secrets. Names follow the modules: `<stack>-<id>` for
 * functions, roles, tables, queues, rules, alarms and `/aws/lambda/<stack>-<id>` for log groups;
 * `infra/modules/aws/s3` names buckets `<first 30 characters of the lower-cased stack>-<suffix>`.
 * The bootstrap secret is created by `errtraq bootstrap` outside Terraform, so it is listed as an
 * expected leftover for the operator to delete, not a failure.
 */
export const probe = {
  name: "inventory",
  description: "resources left under the stack name",
  run,
};

/** Follows `next` until it returns no token; `page(token)` returns `{ items, token }`. */
async function all(page) {
  const items = [];
  let token;
  for (let i = 0; i < 200; i++) {
    const got = await page(token);
    items.push(...got.items);
    token = got.token;
    if (!token) break;
  }
  return items;
}

/** Each category: how to list its names, which are the stack's, and whether Terraform owns them. */
export function categories(aws, stack, secretName) {
  const mine = (name) => String(name).startsWith(`${stack}-`);
  const bucketPrefix = `${stack.toLowerCase().slice(0, 30)}-`;
  return [
    {
      id: "Lambda functions",
      owned: true,
      list: () =>
        all(async (Marker) => {
          const got = await aws.rest(
            "lambda",
            "GET",
            "/2015-03-31/functions/",
            {
              query: { MaxItems: 50, ...(Marker ? { Marker } : {}) },
            },
          );
          return {
            items: (got.Functions ?? []).map((fn) => fn.FunctionName),
            token: got.NextMarker,
          };
        }),
      pick: mine,
    },
    {
      id: "DynamoDB tables",
      owned: true,
      list: () =>
        all(async (start) => {
          const got = await aws.json(
            "dynamodb",
            "DynamoDB_20120810.ListTables",
            {
              ...(start ? { ExclusiveStartTableName: start } : {}),
            },
            { version: "1.0" },
          );
          return {
            items: got.TableNames ?? [],
            token: got.LastEvaluatedTableName,
          };
        }),
      pick: mine,
    },
    {
      id: "SQS queues",
      owned: true,
      list: () =>
        all(async (NextToken) => {
          const got = await aws.json(
            "sqs",
            "AmazonSQS.ListQueues",
            {
              QueueNamePrefix: `${stack}-`,
              MaxResults: 1000,
              ...(NextToken ? { NextToken } : {}),
            },
            { version: "1.0" },
          );
          return {
            items: (got.QueueUrls ?? []).map((url) => url.split("/").pop()),
            token: got.NextToken,
          };
        }),
      pick: mine,
    },
    {
      id: "S3 buckets",
      owned: true,
      list: () =>
        all(async (token) => {
          const tree = await aws.rest("s3", "GET", "/", {
            as: "xml",
            query: {
              prefix: bucketPrefix,
              "max-buckets": 1000,
              ...(token ? { "continuation-token": token } : {}),
            },
          });
          const result = child(tree, "ListAllMyBucketsResult");
          return {
            items: children(child(result, "Buckets"), "Bucket").map((b) =>
              textOf(b, "Name"),
            ),
            token: textOf(result, "ContinuationToken"),
          };
        }),
      pick: (name) => String(name).startsWith(bucketPrefix),
    },
    {
      id: "IAM roles",
      owned: true,
      list: () =>
        all(async (Marker) => {
          const tree = await aws.query(
            "iam",
            "ListRoles",
            Marker ? { Marker } : {},
          );
          const result = child(tree, "ListRolesResponse/ListRolesResult");
          return {
            items: children(child(result, "Roles"), "member").map((m) =>
              textOf(m, "RoleName"),
            ),
            token:
              textOf(result, "IsTruncated") === "true"
                ? textOf(result, "Marker")
                : undefined,
          };
        }),
      pick: mine,
    },
    {
      id: "CloudWatch log groups",
      owned: true,
      list: () =>
        all(async (nextToken) => {
          const got = await aws.json(
            "logs",
            "Logs_20140328.DescribeLogGroups",
            {
              logGroupNamePrefix: `/aws/lambda/${stack}-`,
              ...(nextToken ? { nextToken } : {}),
            },
          );
          return {
            items: (got.logGroups ?? []).map((g) => g.logGroupName),
            token: got.nextToken,
          };
        }),
      pick: () => true,
    },
    {
      id: "EventBridge rules",
      owned: true,
      list: () =>
        all(async (NextToken) => {
          const got = await aws.json("events", "AWSEvents.ListRules", {
            NamePrefix: `${stack}-`,
            ...(NextToken ? { NextToken } : {}),
          });
          return {
            items: (got.Rules ?? []).map((r) => r.Name),
            token: got.NextToken,
          };
        }),
      pick: mine,
    },
    {
      id: "CloudWatch alarms",
      owned: true,
      list: () =>
        all(async (NextToken) => {
          const tree = await aws.query(
            "monitoring",
            "DescribeAlarms",
            {
              AlarmNamePrefix: `${stack}-`,
              ...(NextToken ? { NextToken } : {}),
            },
            { version: "2010-08-01" },
          );
          const result = child(
            tree,
            "DescribeAlarmsResponse/DescribeAlarmsResult",
          );
          return {
            items: children(child(result, "MetricAlarms"), "member").map((m) =>
              textOf(m, "AlarmName"),
            ),
            token: textOf(result, "NextToken"),
          };
        }),
      pick: mine,
    },
    {
      id: "Secrets Manager secrets",
      // The bootstrap secret is created by `errtraq bootstrap`, outside Terraform state.
      owned: (name) => name !== secretName,
      list: () =>
        all(async (NextToken) => {
          const got = await aws.json(
            "secretsmanager",
            "secretsmanager.ListSecrets",
            {
              Filters: [{ Key: "name", Values: [`${stack}-`, secretName] }],
              MaxResults: 100,
              ...(NextToken ? { NextToken } : {}),
            },
          );
          return {
            items: (got.SecretList ?? []).map((s) => s.Name),
            token: got.NextToken,
          };
        }),
      pick: (name) => mine(name) || name === secretName,
    },
  ];
}

/** Runs every category and reports; returns `{ owned, outside }` counts. */
export async function inventory(ctx) {
  const { report, flags } = ctx;
  const expect = flags.expect === "present" ? "present" : "empty";
  const aws = await ctx.aws();
  const stack = await ctx.stackName();
  const secretName = await ctx.secretName();
  let owned = 0;
  let outside = 0;
  for (const category of categories(aws, stack, secretName)) {
    let found;
    try {
      found = (await category.list())
        .filter((name) => category.pick(name))
        .sort();
    } catch (error) {
      report.fail(
        `inventory ${category.id}`,
        error instanceof Error ? error.message : "list failed",
      );
      continue;
    }
    const isOwned = (name) =>
      typeof category.owned === "function"
        ? category.owned(name)
        : category.owned;
    const own = found.filter(isOwned);
    const rest = found.filter((name) => !isOwned(name));
    owned += own.length;
    outside += rest.length;
    const names = (list) =>
      `${list.slice(0, 6).join(", ")}${list.length > 6 ? `, and ${list.length - 6} more` : ""}`;
    if (expect === "present") {
      report.info(
        `inventory ${category.id}`,
        `${found.length}${found.length ? `: ${names(found)}` : ""}`,
      );
      continue;
    }
    report.check(
      `inventory ${category.id}: none left`,
      own.length === 0,
      own.length ? `${own.length} left: ${names(own)}` : undefined,
    );
    if (rest.length)
      report.info(
        `inventory ${category.id}: outside Terraform`,
        `${rest.length} to delete or accept: ${names(rest)}`,
      );
  }
  return { owned, outside };
}

async function run(ctx) {
  await inventory(ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
