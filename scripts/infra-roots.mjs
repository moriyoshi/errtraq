import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { s3TablesArchive } from "../packages/adapters/archive-iceberg/dist/stack.js";
import { sqsQueue } from "../packages/adapters/queue-sqs/dist/stack.js";
import { postgres } from "../packages/adapters/store-sql/dist/postgres-stack.js";
import {
  configReference,
  deliveredIssuerConfig,
  deriveDeployment,
  env,
  isOutputRef,
  isVariableRef,
  out,
  output,
  renderUiShell,
  resolveStack,
  resolveUiConfig,
  uiConfigOf,
  variable,
} from "../packages/core/dist/index.js";
import {
  generate,
  renderInfraValue,
} from "../packages/infra-gen/dist/index.js";
import {
  awsLambda,
  uiServedByCdn,
} from "../packages/platforms/aws-lambda/dist/stack.js";
import shared from "../stacks/aws-dynamodb.ts";
import albExample from "../stacks/aws-dynamodb-alb-ui.ts";
import alertsExample from "../stacks/aws-dynamodb-alerts.ts";
import archiveExample from "../stacks/aws-dynamodb-archive.ts";
import issuerExample from "../stacks/aws-dynamodb-issuer.ts";
import perTopic from "../stacks/aws-dynamodb-per-topic.ts";
import releaseExample from "../stacks/aws-dynamodb-release.ts";
import elasticache from "../stacks/aws-elasticache.ts";
import elasticacheCreatedVpc from "../stacks/aws-elasticache-created-vpc.ts";
import elasticacheExisting from "../stacks/aws-elasticache-existing.ts";
import elasticacheRoleUsers from "../stacks/aws-elasticache-role-users.ts";
import memorydb from "../stacks/aws-memorydb.ts";
import memorydbCreatedVpc from "../stacks/aws-memorydb-created-vpc.ts";
import memorydbExisting from "../stacks/aws-memorydb-existing.ts";
import memorydbRoleUsers from "../stacks/aws-memorydb-role-users.ts";
import mysqlIamRoles from "../stacks/aws-mysql-iam-roles.ts";
import mysqlRoles from "../stacks/aws-mysql-roles.ts";
import postgresIamRoles from "../stacks/aws-postgres-iam-roles.ts";
import postgresRoles from "../stacks/aws-postgres-roles.ts";

/** The unrendered shell of the fixture build copy (ui/site/index.html). */
const UI_SHELL_TEMPLATE =
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>';

const policy = JSON.stringify({ Version: "2012-10-17", Statement: [] });
// The signing key's public half the mock KMS data source returns (a real P-256 key): the key set the
// signer module must compute from it (`public_jwks`), as the API's errtraq issuer entry carries it.
const SIGNER_JWKS = {
  keys: [
    {
      kty: "EC",
      crv: "P-256",
      x: "jRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sI",
      y: "x0OSvR6_bjdrexj2nusnAe0CASDRPFhAmjr-22_a0D0",
      kid: "y1AEx78n54rBmcc81nznfzt2JGBP86UPJCjWSkizbW0",
      alg: "ES256",
      use: "sig",
    },
  ],
};
// The archive and api roles run from the container image (D6), so an archive stack needs its URI.
const imagePlatform = awsLambda({
  roles: ["ingest", "api", "consumer", "record", "cron"],
  split: ["ingest", "api", "consumer", "record", "cron"],
  imageUri: `123456789012.dkr.ecr.us-east-1.amazonaws.com/example@sha256:${"a".repeat(64)}`,
});
const literal = "https://example.test/$" + "{literal}";
// M4k3: the erasure design's secrets are Secrets Manager ARNs (Lambda reads them through its role).
const subjectIndex = {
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
};
function variant(base, changes) {
  return resolveStack({
    ...Object.fromEntries(Object.entries(base)),
    ...changes,
  });
}
export const fixtures = {
  shared,
  "per-topic": perTopic,
  // M7d: alerts add the `notifier` function (its queue trigger and the channel secret reads).
  alerts: alertsExample,
  // TI-c: the token issuer function on its own function URL, with a KMS signing key whose
  // kms:Sign and kms:GetPublicKey grant belongs to that function only.
  issuer: issuerExample,
  // R2b: the release role on its own function URL; only it holds the bundle blob write grant, and
  // the API receives the release origin to name in its refusals.
  release: releaseExample,
  "grouped-shared": variant(shared, {
    recordMode: "grouped",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "record", "cron"],
      split: ["ingest", "api", "consumer", "record", "cron"],
    }),
  }),
  "grouped-per-topic": variant(perTopic, {
    recordMode: "grouped",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "record", "cron"],
      split: ["ingest", "api", "consumer", "record", "cron"],
    }),
  }),
  "rate-direct-issue": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "cron"],
      split: ["ingest", "api", "consumer", "cron"],
    }),
    rateRejection: { issueRateLimit: { events: 2, windowSec: 60 } },
  }),
  "rate-direct-new": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "cron"],
      split: ["ingest", "api", "consumer", "cron"],
    }),
    rateRejection: { newIssueCap: { issues: 2, windowSec: 60 } },
  }),
  "rate-grouped-issue": variant(shared, {
    recordMode: "grouped",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "record", "cron"],
      split: ["ingest", "api", "consumer", "record", "cron"],
    }),
    rateRejection: { issueRateLimit: { events: 2, windowSec: 60 } },
  }),
  "rate-grouped-new": variant(shared, {
    recordMode: "grouped",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "record", "cron"],
      split: ["ingest", "api", "consumer", "record", "cron"],
    }),
    rateRejection: { newIssueCap: { issues: 2, windowSec: 60 } },
  }),
  "artifact-s3": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({ artifactBucket: "deployment-artifacts-123" }),
  }),
  "alarm-topic": variant(shared, {
    recordMode: "grouped",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "record", "cron"],
      split: ["ingest", "api", "consumer", "record", "cron"],
      alarmTopicArn: "arn:aws:sns:us-east-1:123456789012:operators",
    }),
    queue: sqsQueue({
      mode: "per-topic",
      alarmTopicArn: "arn:aws:sns:us-east-1:123456789012:operators",
    }),
  }),
  // Browser access to the API from another origin, and DSNs with an operator-supplied ingest URL.
  "api-browser": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      publicIngestUrl: variable("INGEST_URL"),
      publicApiUrl: variable("API_URL"),
      apiCorsOrigins: variable("UI_ORIGINS"),
    }),
    variables: {
      API_URL: {
        type: "string",
        sensitive: false,
        default: "https://api.example.test",
      },
      INGEST_URL: {
        type: "string",
        sensitive: false,
        default: "https://ingest.example.test",
      },
      UI_ORIGINS: {
        type: "string[]",
        sensitive: false,
        default: ["https://ui.example.test", "http://localhost:5173"],
      },
    },
  }),
  // OIDC Bearer verification and a signed proxy assertion, delivered as one JSON environment value.
  "sign-in": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      oidc: {
        issuer: variable("OIDC_ISSUER"),
        audience: "errtraq",
        grants: [
          {
            claim: "groups",
            value: "viewers",
            org: "default",
            scopes: ["event:read"],
          },
        ],
      },
      proxyAuth: {
        kind: "signed",
        preset: "google-iap",
        audience: "/projects/1/global/backendServices/2",
        grants: [
          {
            claim: "email",
            value: "ops@example.test",
            org: "default",
            scopes: ["event:read", "event:write"],
          },
        ],
      },
    }),
    variables: {
      OIDC_ISSUER: {
        type: "string",
        sensitive: false,
        default: "https://idp.example.test",
      },
    },
  }),
  // Both AWS UI hosting modes are exercised by pnpm emulate:aws-ui.
  "ui-lambda": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({ ui: {} }),
    outputs: {
      ...shared.outputs,
      ui_domain_name: output("platform", "ui_domain_name"),
      ui_distribution_id: output("platform", "ui_distribution_id"),
      ui_bucket_name: output("platform", "ui_bucket_name"),
    },
  }),
  // The web UI on CloudFront next to the DSN host; prepareRoot writes the UI build copy it reads.
  ui: variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      ui: { cdn: true },
    }),
    outputs: {
      ...shared.outputs,
      ui_domain_name: output("platform", "ui_domain_name"),
      ui_distribution_id: output("platform", "ui_distribution_id"),
      ui_bucket_name: output("platform", "ui_bucket_name"),
    },
  }),
  // A custom domain: aliases, the operator's us-east-1 certificate and a web ACL; the API URL
  // defaults to https://<first alias>.
  "ui-domain": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      ui: {
        aliases: ["errtraq.example.com"],
        certificateArn:
          "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-3333-4444-555555555555",
        wafAclArn:
          "arn:aws:wafv2:us-east-1:123456789012:global/webacl/errtraq/11111111-2222-3333-4444-555555555555",
      },
    }),
    outputs: {
      ...shared.outputs,
      ui_domain_name: output("platform", "ui_domain_name"),
      ui_distribution_id: output("platform", "ui_distribution_id"),
      ui_bucket_name: output("platform", "ui_bucket_name"),
    },
  }),
  // ALB exposure (slice ALB-a): the API and the UI behind an existing listener with a Cognito rule,
  // and the same with authenticate-oidc (the client secret is a sensitive variable, in state by design).
  alb: albExample,
  "alb-oidc": variant(albExample, {
    platform: awsLambda({
      ...albExample.platform.config,
      alb: {
        listenerArn: variable("alb_listener_arn"),
        host: "errtraq.example.com",
        priority: 100,
        auth: {
          oidc: {
            issuer: "https://idp.example.com",
            authorizationEndpoint: "https://idp.example.com/authorize",
            tokenEndpoint: "https://idp.example.com/token",
            userInfoEndpoint: "https://idp.example.com/userinfo",
            clientId: "exampleclientid",
            clientSecret: variable("alb_oidc_client_secret"),
          },
        },
      },
    }),
    variables: {
      ...albExample.variables,
      alb_oidc_client_secret: { type: "string", sensitive: true },
    },
  }),
  // No rule: the operator's own rule forwards to the target group; the function URL stays IAM-protected.
  "alb-no-rule": variant(albExample, {
    platform: awsLambda({
      ...albExample.platform.config,
      alb: {
        listenerArn: variable("alb_listener_arn"),
        host: "errtraq.example.com",
        priority: 100,
      },
      settings: { api: { urlAuth: "AWS_IAM" } },
    }),
  }),
  // A forward-only rule: the stack adds one rule for the host, no sign-in at the load balancer and no
  // proxy assertion; the API signs callers in with JWT issuers (the UI is built in token mode).
  "alb-forward": variant(albExample, {
    platform: awsLambda({
      ...Object.fromEntries(
        Object.entries(albExample.platform.config).filter(
          ([key]) => key !== "proxyAuth",
        ),
      ),
      alb: {
        listenerArn: variable("alb_listener_arn"),
        host: "errtraq.example.com",
        priority: 100,
        auth: "none",
      },
      issuers: [
        {
          issuer: "https://idp.example.com",
          audience: "errtraq",
          jwksUri: "https://idp.example.com/.well-known/jwks.json",
          grants: [
            {
              claim: "sub",
              value: "00000000-0000-0000-0000-000000000000",
              org: "errtraq",
              scopes: ["event:read"],
            },
          ],
        },
      ],
    }),
  }),
  "config-refs": variant(shared, {
    store: {
      ...shared.store,
      manifest: {
        ...shared.store.manifest,
        configSchema: z.strictObject({
          path: configReference(z.string()),
          list: configReference(z.array(z.string())),
          document: configReference(z.unknown()),
          enabled: configReference(z.boolean()),
          count: configReference(z.number()),
        }),
      },
      config: {
        path: env("STORE_PATH", { defaultValue: "/data" }),
        list: variable("LIST"),
        document: variable("DOCUMENT"),
        enabled: variable("ENABLED"),
        count: variable("COUNT"),
      },
    },
    variables: {
      LIST: { type: "string[]", sensitive: false, default: ["a", "b"] },
      DOCUMENT: { type: "json", sensitive: false, default: { key: "value" } },
      ENABLED: { type: "bool", sensitive: false, default: true },
      COUNT: { type: "number", sensitive: false, default: 5 },
    },
  }),
  "postgres-secret": variant(shared, {
    store: postgres(variable("POSTGRES_SECRET_ARN")),
    variables: {
      POSTGRES_SECRET_ARN: {
        type: "string",
        sensitive: false,
        default:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:postgres-ABC123",
      },
    },
  }),
  // Per-role database users (.agents-docs/LTM/PER_ROLE_DB_USERS.md): a Secrets Manager connection
  // string per role, each function reading only its own; the owner's for bootstrap alone.
  "postgres-secret-roles": postgresRoles,
  // The same per-role secrets for MySQL: `mysql://` URIs in Secrets Manager, one per role.
  "aws-mysql-roles": mysqlRoles,
  // RDS IAM, one database user per role: each function's connect policy names its own user only.
  "postgres-iam-roles": postgresIamRoles,
  // The same per-role IAM users on RDS or Aurora MySQL (the rds-iam-access module is shared).
  "mysql-iam-roles": mysqlIamRoles,
  // KV slice 2: ElastiCache Serverless (Valkey) with IAM, created in the operator's VPC, and over an
  // existing cache (only the connect policy). The Postgres VPC fixtures cover the VPC attachment.
  elasticache,
  "elasticache-existing": elasticacheExisting,
  // KV slice 3: the same cache in a VPC the stack creates; only the KV-holding functions attach.
  "elasticache-created-vpc": elasticacheCreatedVpc,
  // KV slice 7: MemoryDB (Valkey) with IAM: operator VPC, a created VPC, and an existing cluster.
  memorydb,
  "memorydb-existing": memorydbExisting,
  "memorydb-created-vpc": memorydbCreatedVpc,
  // KV slice 6: one IAM user per role, each function's connect policy naming its own user only.
  "elasticache-role-users": elasticacheRoleUsers,
  "memorydb-role-users": memorydbRoleUsers,
  "postgres-vpc": variant(shared, {
    recordMode: "direct",
    store: postgres({
      mode: "iam",
      host: "db.example.rds.amazonaws.com",
      database: "errtraq",
      user: "app_user",
      region: "us-east-1",
      resourceId: "db-ABC123",
    }),
    platform: awsLambda({
      vpcSubnetIds: variable("SUBNETS"),
      vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
    }),
    variables: {
      SUBNETS: {
        type: "string[]",
        sensitive: false,
        default: ["subnet-12345678"],
      },
      SECURITY_GROUPS: {
        type: "string[]",
        sensitive: false,
        default: ["sg-12345678"],
      },
    },
  }),
  // The optional deployed bootstrap role: its own function, store and KV access, the bootstrap
  // secret, and (Postgres IAM) the administrator secret that no runtime role receives.
  "bootstrap-dynamodb": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
      bootstrapSecretName: "errtraq/bootstrap/example",
    }),
  }),
  "bootstrap-postgres": variant(shared, {
    recordMode: "direct",
    store: postgres({
      mode: "iam",
      host: "db.example.rds.amazonaws.com",
      database: "errtraq",
      user: "app_user",
      region: "us-east-1",
      resourceId: "db-ABC123",
      adminSecret: variable("ADMIN_SECRET_ARN"),
    }),
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
      bootstrapSecretName: "errtraq/bootstrap/example",
      vpcSubnetIds: variable("SUBNETS"),
      vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
    }),
    variables: {
      ADMIN_SECRET_ARN: {
        type: "string",
        sensitive: false,
        default:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:rds!db-ABC123-XYZ789",
      },
      SUBNETS: {
        type: "string[]",
        sensitive: false,
        default: ["subnet-12345678"],
      },
      SECURITY_GROUPS: {
        type: "string[]",
        sensitive: false,
        default: ["sg-12345678"],
      },
    },
  }),
  existing: variant(shared, {
    recordMode: "direct",
    platform: awsLambda(),
    store: {
      ...shared.store,
      existing: {
        table_name: "existing-store",
        table_arn: "arn:aws:dynamodb:us-east-1:123456789012:table/existing",
        policies: {
          read: { primary: policy },
          "key-read": { primary: policy },
          write: { primary: policy },
          // The cron role deletes expired events (the `retention` sweep) without an archive.
          delete: { primary: policy },
          "metadata-delete": { primary: policy },
        },
      },
    },
    queue: {
      ...shared.queue,
      existing: {
        queues: {
          shared: {
            arn: "arn:aws:sqs:us-east-1:123456789012:existing",
            url: literal,
          },
        },
        policies: { produce: { shared: policy }, consume: { shared: policy } },
      },
    },
  }),
  "nothing-split": variant(shared, {
    recordMode: "direct",
    platform: awsLambda({ split: [] }),
  }),
  "everything-split": variant(perTopic, {
    recordMode: "direct",
    platform: awsLambda({ split: ["ingest", "api", "consumer", "cron"] }),
  }),
  disposable: variant(shared, { protection: "disposable" }),
  archive: variant(perTopic, {
    platform: imagePlatform,
    archive: {
      manifest: {
        id: "fixture-archive",
        kind: "archive",
        runtimes: ["node"],
        requires: [],
        configSchema: z.strictObject({}),
        capabilities: { rowDelete: "copy-on-write" },
      },
      config: {},
      runtimeModule: "fixture-archive",
      infra: {
        module: {
          provider: "aws",
          component: "archive",
          outputs: {
            id: "string",
            policies: { map: { map: "json-document" } },
          },
        },
        inputs: () => ({}),
        resources: { primary: out("id") },
        capabilities: Object.fromEntries(
          ["read", "write", "delete"].map((capability) => [
            capability,
            { primary: out("policies", capability, "primary") },
          ]),
        ),
        bindings: [
          {
            name: "ARCHIVE_ID",
            kind: "env",
            purpose: "primary",
            value: out("id"),
          },
        ],
      },
      existing: {
        id: "existing-archive",
        policies: Object.fromEntries(
          ["read", "write", "delete"].map((capability) => [
            capability,
            { primary: policy },
          ]),
        ),
      },
    },
  }),
  "s3tables-archive": variant(perTopic, {
    platform: imagePlatform,
    archive: s3TablesArchive({ region: "us-east-1" }),
  }),
  // The documented example: S3 Tables archive, the image URI as a stack variable, and the
  // stack-wide archive retention.
  "dynamodb-archive": variant(archiveExample, {
    variables: {
      image_uri: {
        type: "string",
        sensitive: false,
        default: `123456789012.dkr.ecr.us-east-1.amazonaws.com/example:v1`,
      },
    },
  }),
  // M4k3: a subject index without an archive (the erasure worker runs on the cron role) and with
  // one (it runs on the archive role).
  erasure: variant(shared, {
    recordMode: "direct",
    platform: awsLambda({
      roles: ["ingest", "api", "consumer", "cron"],
      split: ["ingest", "api", "consumer", "cron"],
    }),
    subjectIndex,
  }),
  "erasure-archive": variant(archiveExample, {
    subjectIndex,
    variables: {
      image_uri: {
        type: "string",
        sensitive: false,
        default: `123456789012.dkr.ecr.us-east-1.amazonaws.com/example:v1`,
      },
    },
  }),
  variables: variant(shared, {
    variables: {
      SECRET: { type: "string", sensitive: true },
      DOCUMENT: {
        type: "json",
        sensitive: false,
        default: { app: "json-value" },
      },
    },
    store: {
      ...shared.store,
      infra: {
        ...shared.store.infra,
        inputs: (config, deployment) => ({
          ...shared.store.infra.inputs(config, deployment),
          tags: variable("DOCUMENT"),
        }),
      },
    },
    platform: {
      ...shared.platform,
      infra: {
        ...shared.platform.infra,
        module: {
          ...shared.platform.infra.module,
          sensitiveInputs: ["handler"],
        },
        inputs: (config, deployment) => ({
          ...shared.platform.infra.inputs(config, deployment),
          handler: variable("SECRET"),
        }),
      },
    },
  }),
};

// The load balancer the mocked listener data source returns: the signer the module must put into the proxy settings.
const ALB_ARN =
  "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/50dc6c495c0c9188";
// Expose actual resources from the copied, otherwise unchanged module to the root test.
const probe = `
output "test_vpc" { value = { for id, fn in aws_lambda_function.function : id => { subnet_ids = try(tolist(fn.vpc_config[0].subnet_ids), []), security_group_ids = try(tolist(fn.vpc_config[0].security_group_ids), []) } } }
output "test_vpc_policies" { value = { for id, policy in aws_iam_role_policy.vpc : id => policy.policy if policy.role == aws_iam_role.function[id].id } }
output "test_artifacts" { value = { for id, fn in aws_lambda_function.function : id => { filename = fn.filename, s3_bucket = fn.s3_bucket, s3_key = fn.s3_key } } }
output "test_env" { value = { for id, fn in aws_lambda_function.function : id => fn.environment[0].variables } }
output "test_secret_reads" { value = { for id in keys(var.functions) : id => try(jsondecode(aws_iam_role_policy.secret_reads[id].policy).Statement[0].Resource, []) } }
output "test_policies" {
  value = { for id, fn in var.functions : id => [for n, policy in fn.policies : aws_iam_role_policy.capability["\${id}-\${n}"].policy if aws_iam_role_policy.capability["\${id}-\${n}"].role == aws_iam_role.function[id].id] }
}
output "test_queues" {
  value = { for key, mapping in aws_lambda_event_source_mapping.queue : key => { resource = mapping.event_source_arn, function_id = one([for id, fn in aws_lambda_function.function : id if fn.arn == mapping.function_name]) } }
}
output "test_crons" {
  value = { for key, target in aws_cloudwatch_event_target.cron : key => one([for id, fn in aws_lambda_function.function : id if fn.arn == target.arn]) }
}
output "test_cron_rules" { value = { for key, rule in aws_cloudwatch_event_rule.cron : key => rule.schedule_expression } }
output "test_alarms" {
  value = { for id, alarm in aws_cloudwatch_metric_alarm.errors : id => { name = alarm.alarm_name, namespace = alarm.namespace, metric = alarm.metric_name, dimensions = alarm.dimensions, statistic = alarm.statistic, period = alarm.period, evaluation_periods = alarm.evaluation_periods, datapoints_to_alarm = alarm.datapoints_to_alarm, threshold = alarm.threshold, comparison = alarm.comparison_operator, missing = alarm.treat_missing_data, actions = tolist(alarm.alarm_actions), tags = alarm.tags } }
}
output "test_bootstrap_policies" { value = { for id, policy in aws_iam_role_policy.bootstrap_secret : id => jsondecode(policy.policy) if policy.role == aws_iam_role.function[id].id } }
output "test_cors" {
  value = { for id, url in aws_lambda_function_url.http : id => try(sort(one(url.cors).allow_origins), []) }
}
output "test_http" {
  value = { for role in ["ingest", "api", "issuer", "release"] : role => local.role_urls[role] if local.role_urls[role] != "" }
}
output "test_alb" { value = try(module.alb_target[0].test_alb, null) }
`;
// What the load balancer module created, as the root test sees it (a copy of the module carries it).
const albProbe = `
output "test_alb" {
  value = {
    target_group = { name = aws_lb_target_group.api.name, type = aws_lb_target_group.api.target_type, multi_value = aws_lb_target_group.api.lambda_multi_value_headers_enabled }
    permission   = { principal = aws_lambda_permission.alb.principal, action = aws_lambda_permission.alb.action, function_name = aws_lambda_permission.alb.function_name, source_arn = aws_lambda_permission.alb.source_arn }
    attachment   = { target_id = aws_lb_target_group_attachment.api.target_id, target_group_arn = aws_lb_target_group_attachment.api.target_group_arn }
    rules        = [for r in aws_lb_listener_rule.api : { listener_arn = r.listener_arn, priority = r.priority, hosts = sort(flatten([for c in r.condition : [for h in c.host_header : tolist(h.values)]])), paths = sort(flatten([for c in r.condition : [for p in c.path_pattern : tolist(p.values)]])), actions = sort([for a in r.action : "\${a.order}:\${a.type}"]), unauthenticated = flatten([for a in r.action : concat([for x in a.authenticate_cognito : x.on_unauthenticated_request], [for x in a.authenticate_oidc : x.on_unauthenticated_request])]), cookies = sort(flatten([for a in r.action : concat([for x in a.authenticate_cognito : x.session_cookie_name], [for x in a.authenticate_oidc : x.session_cookie_name])])) }]
  }
}
`;
const queueProbe = `
locals {
  test_alarm_fields = { for key, alarm in merge({ for k, a in aws_cloudwatch_metric_alarm.dlq_messages : "dlq|\${k}" => a }, { for k, a in aws_cloudwatch_metric_alarm.queue_age : "age|\${k}" => a }) : key => { name = alarm.alarm_name, namespace = alarm.namespace, metric = alarm.metric_name, dimensions = alarm.dimensions, statistic = alarm.statistic, period = alarm.period, evaluation_periods = alarm.evaluation_periods, datapoints_to_alarm = alarm.datapoints_to_alarm, threshold = alarm.threshold, comparison = alarm.comparison_operator, missing = alarm.treat_missing_data, actions = tolist(alarm.alarm_actions), tags = alarm.tags } }
}
output "test_alarms" { value = local.test_alarm_fields }
`;
const test = `mock_provider "aws" {
  mock_data "aws_iam_policy_document" { defaults = { json = "{}" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
  mock_data "aws_region" { defaults = { region = "us-east-1" } }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::123456789012:role/test" } }
  # The created network (private-network under the cache): ids shaped like the real ones, which
  # lambda-app validates, and the zones its subnets spread over.
  mock_data "aws_availability_zones" { defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] } }
  mock_resource "aws_vpc" { defaults = { id = "vpc-12345678" } }
  mock_resource "aws_subnet" { defaults = { id = "subnet-12345678" } }
  mock_resource "aws_security_group" { defaults = { id = "sg-12345678" } }
  # The signing key: a v4-shaped id (the public key data source validates it) and a real P-256 public key.
  mock_resource "aws_kms_key" { defaults = { arn = "arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-42cd-92ef-1234567890ab", key_id = "1234abcd-12ab-42cd-92ef-1234567890ab" } }
  mock_data "aws_kms_public_key" { defaults = { public_key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEjRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sLHQ5K9Hr9uN2t7GPae6ycB7QIBINE8WECaOv7bb9rQPQ==" } }
  mock_resource "aws_sqs_queue" { defaults = { arn = "arn:aws:sqs:us-east-1:123456789012:test" } }
  mock_resource "aws_cloudwatch_event_rule" { defaults = { arn = "arn:aws:events:us-east-1:123456789012:rule/test" } }
  mock_resource "aws_lambda_function_url" { defaults = { function_url = "https://example.invalid/" } }
  mock_data "aws_cloudfront_cache_policy" { defaults = { id = "00000000-0000-0000-0000-000000000001" } }
  mock_data "aws_cloudfront_origin_request_policy" { defaults = { id = "00000000-0000-0000-0000-000000000002" } }
  mock_resource "aws_s3_bucket" { defaults = { arn = "arn:aws:s3:::test-bucket", id = "test-bucket", bucket_regional_domain_name = "test-bucket.s3.us-east-1.amazonaws.com" } }
  mock_resource "aws_cloudfront_distribution" { defaults = { arn = "arn:aws:cloudfront::123456789012:distribution/TEST", id = "TEST", domain_name = "d111111abcdef8.cloudfront.net" } }
  mock_resource "aws_cloudfront_function" { defaults = { arn = "arn:aws:cloudfront::123456789012:function/test" } }
  mock_data "aws_lb_listener" { defaults = { protocol = "HTTPS", load_balancer_arn = "${ALB_ARN}" } }
  mock_resource "aws_lb_target_group" { defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/test-api/6d0ecf831eec9f09" } }
}
run "generated_root" {
  command = apply
  assert {
    condition = jsonencode(module.platform.test_env) == jsonencode(output.expected_env)
    error_message = "Function environment differs from deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_policies) == jsonencode(output.expected_policies)
    error_message = "Function policies differ from deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_secret_reads) == jsonencode(output.expected_secret_reads)
    error_message = "Secret-read policy resources differ from the deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_queues) == jsonencode(output.expected_queues)
    error_message = "Queue triggers differ from deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_crons) == jsonencode(output.expected_crons)
    error_message = "Cron triggers differ from deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_cron_rules) == jsonencode(output.expected_cron_schedules)
    error_message = "Cron rules differ from deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_alarms) == jsonencode(output.expected_function_alarms)
    error_message = "Function alarms differ from the deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_bootstrap_policies) == jsonencode(output.expected_bootstrap_policies)
    error_message = "Bootstrap secret policies differ from the deployment view: only the bootstrap function may have one, scoped to the configured secret."
  }
  assert {
    condition = jsonencode(module.platform.test_cors) == jsonencode(output.expected_cors)
    error_message = "Function URL CORS origins differ from the deployment view."
  }
  assert {
    condition = sort(keys(module.platform.test_http)) == sort(keys(output.expected_http))
    error_message = "HTTP roles differ from deployment view."
  }
  assert {
    condition = output.ingest_url == lookup(module.platform.test_http, "ingest", "") && output.api_url == lookup(module.platform.test_http, "api", "")
    error_message = "Stack HTTP outputs differ from the exposed function URLs."
  }
}
`;

/**
 * Roots whose store is a password-secret store with one connection secret per role
 * (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`), with the prefix of the stack variables that hold the
 * secret ARNs (`<PREFIX>_<ROLE>_SECRET_ARN`, the owner's being `<PREFIX>_OWNER_SECRET_ARN`).
 */
const SECRET_ROLE_ROOTS = {
  "postgres-secret-roles": "POSTGRES",
  "aws-mysql-roles": "MYSQL",
};

/** Independent access matrix for the bootstrap role; the root test compares the module to it. */
function assertBootstrapScope(name, stack, view) {
  const ADMIN =
    stack.store.manifest.id === "mysql"
      ? "ERRTRAQ_MYSQL_ADMIN_SECRET"
      : "ERRTRAQ_POSTGRES_ADMIN_SECRET";
  const withBootstrap = stack.platform.config.roles.includes("bootstrap");
  const bootstrap = view.functions.filter((fn) =>
    fn.roles.includes("bootstrap"),
  );
  if (bootstrap.length !== (withBootstrap ? 1 : 0))
    throw new Error(`Unexpected bootstrap function count in ${name}`);
  for (const fn of view.functions.filter(
    (item) => !item.roles.includes("bootstrap"),
  )) {
    // Runtime roles never receive the administrator secret or the bootstrap secret name.
    if (
      [...fn.envBindings, ...fn.secretBindings].some(
        (b) => b.binding.name === ADMIN,
      ) ||
      fn.secretReads.some((item) => item.bindingName === ADMIN)
    )
      throw new Error(
        `Runtime function ${fn.id} receives the admin secret in ${name}`,
      );
  }
  const fn = bootstrap[0];
  if (!fn) return;
  if (
    JSON.stringify(fn.roles) !== JSON.stringify(["bootstrap"]) ||
    fn.http.length ||
    view.triggers.some((trigger) => trigger.functionId === fn.id)
  )
    throw new Error(
      `Bootstrap function must be its own untriggered function in ${name}`,
    );
  const grants = fn.policies
    .map((item) => `${item.selection}:${item.capability}`)
    .sort();
  if (
    JSON.stringify(grants) !==
    JSON.stringify(
      // A password-secret store has no IAM grant: its credential travels as a secret binding.
      // The project id counter is durable KV and lives in the store (`ActiveStore.kv`), so the
      // bootstrap function holds no KV grant.
      // Capabilities whose descriptor rows name the same policy output (the IAM SQL stores' one
      // connect policy) are attached once, under the first.
      SECRET_ROLE_ROOTS[name]
        ? []
        : ["read", "write"]
            .filter(
              (capability, index, all) =>
                all.findIndex(
                  (other) =>
                    JSON.stringify(
                      stack.store.infra.capabilities[other]?.primary,
                    ) ===
                    JSON.stringify(
                      stack.store.infra.capabilities[capability]?.primary,
                    ),
                ) === index,
            )
            .map((capability) => `store:${capability}`),
    )
  )
    throw new Error(`Incorrect bootstrap grants in ${name}: ${grants}`);
  const admin = fn.secretBindings.filter((b) => b.binding.name === ADMIN);
  const wantAdmin = [
    "bootstrap-postgres",
    "postgres-iam-roles",
    "mysql-iam-roles",
  ].includes(name);
  if (
    admin.length !== (wantAdmin ? 1 : 0) ||
    fn.secretReads.some((item) => item.bindingName === ADMIN) !== wantAdmin
  )
    throw new Error(`Incorrect administrator secret scope in ${name}`);
}

/** Independent access matrix for the issuer role: the signer's grant and key id, and nothing else. */
function assertIssuerScope(name, stack, view) {
  const withIssuer = stack.platform.config.roles.includes("issuer");
  const issuer = view.functions.filter((fn) => fn.roles.includes("issuer"));
  if (issuer.length !== (withIssuer ? 1 : 0))
    throw new Error(`Unexpected issuer function count in ${name}`);
  const signerItems = (fn) =>
    [...fn.envBindings, ...fn.secretBindings, ...fn.platformBindings].filter(
      (item) => item.selection === "signer",
    );
  // No other function receives the signing grant, the key id or the key secret.
  for (const fn of view.functions.filter(
    (item) => !item.roles.includes("issuer"),
  ))
    if (
      fn.policies.some((grant) => grant.selection === "signer") ||
      signerItems(fn).length ||
      fn.secretReads.some((item) => item.selection === "signer")
    )
      throw new Error(`Function ${fn.id} receives the signer in ${name}`);
  const fn = issuer[0];
  if (!fn) return;
  if (
    JSON.stringify(fn.roles) !== JSON.stringify(["issuer"]) ||
    JSON.stringify(fn.http) !== JSON.stringify(["issuer"]) ||
    view.triggers.some((trigger) => trigger.functionId === fn.id)
  )
    throw new Error(
      `The issuer must be its own HTTP function without triggers in ${name}`,
    );
  const grants = fn.policies
    .map((item) => `${item.selection}:${item.capability}`)
    .sort();
  if (JSON.stringify(grants) !== JSON.stringify(["signer:sign"]))
    throw new Error(`Incorrect issuer grants in ${name}: ${grants}`);
  const others = [...fn.envBindings, ...fn.secretBindings].filter(
    (item) => item.selection !== "signer" && item.selection !== "queue",
  );
  if (others.some((item) => item.purpose !== "config"))
    throw new Error(
      `The issuer function receives a resource binding in ${name}`,
    );
  if (fn.secretReads.length)
    throw new Error(`The issuer function reads a secret in ${name}`);
}

/** Independent access matrix for the release role: the only function with blob write and delete. */
function assertReleaseScope(name, stack, view) {
  const withRelease = stack.platform.config.roles.includes("release");
  const release = view.functions.filter((fn) => fn.roles.includes("release"));
  if (release.length !== (withRelease ? 1 : 0))
    throw new Error(`Unexpected release function count in ${name}`);
  // With the role, the API function keeps blob read and nothing more; without it the API's M3
  // rows decide, so nothing is asserted there.
  for (const fn of withRelease
    ? view.functions.filter((item) => !item.roles.includes("release"))
    : [])
    if (
      fn.policies.some(
        (grant) =>
          grant.selection === "blob" &&
          ["write", "delete"].includes(grant.capability) &&
          fn.roles.includes("api"),
      )
    )
      throw new Error(`The API function holds a blob write grant in ${name}`);
  const fn = release[0];
  if (!fn) return;
  if (
    JSON.stringify(fn.roles) !== JSON.stringify(["release"]) ||
    JSON.stringify(fn.http) !== JSON.stringify(["release"]) ||
    view.triggers.some((trigger) => trigger.functionId === fn.id)
  )
    throw new Error(
      `The release role must be its own HTTP function without triggers in ${name}`,
    );
  const grants = fn.policies
    .map((item) => `${item.selection}:${item.capability}`)
    .sort();
  for (const wanted of [
    "blob:write",
    "blob:delete",
    "blob:read",
    "store:write",
  ])
    if (!grants.includes(wanted))
      throw new Error(`The release function lacks ${wanted} in ${name}`);
  if (grants.some((item) => /^(queue|kv|signer|archive)/.test(item)))
    throw new Error(`Incorrect release grants in ${name}: ${grants}`);
}

export function prepareRoot(parent, name, version) {
  const stack = fixtures[name];
  if (!stack) throw new Error(`Unknown generated root fixture ${name}`);
  const target = resolve(parent, name);
  const modules = resolve(parent, `modules-${name}`);
  mkdirSync(target, { recursive: true });
  cpSync(resolve("infra/modules"), modules, { recursive: true });
  writeFileSync(resolve(modules, "aws/lambda-app/probe.tf"), probe);
  writeFileSync(resolve(modules, "aws/sqs/probe.tf"), queueProbe);
  writeFileSync(resolve(modules, "aws/alb-lambda-target/probe.tf"), albProbe);
  const view = deriveDeployment(stack);
  // Independent access matrix: root tests below compare actual module env and policies
  // against this derived view, while these assertions constrain the view itself.
  if (name.startsWith("rate-") || name === "grouped-shared") {
    const expected =
      name === "rate-direct-issue" ||
      name === "rate-direct-new" ||
      name === "rate-grouped-issue"
        ? ["consumer"]
        : name === "rate-grouped-new"
          ? ["record"]
          : [];
    for (const role of ["api", "consumer", "record"]) {
      const fn = view.functions.find((item) => item.roles.includes(role));
      if (!fn) continue;
      const wanted =
        role === "api" ? name.startsWith("rate-") : expected.includes(role);
      const grants = fn.policies
        .filter((item) => item.selection === "kv")
        .map((item) => item.capability)
        .sort();
      const binding = fn.envBindings.some(
        (item) =>
          item.selection === "kv" && item.binding.name === "ERRTRAQ_KV_TABLE",
      );
      if (
        JSON.stringify(grants) !==
          JSON.stringify(
            wanted ? (role === "api" ? ["read"] : ["read", "write"]) : [],
          ) ||
        binding !== wanted
      )
        throw new Error(`Incorrect ${role} KV scope in ${name}`);
    }
    // The grouped consumer reads debug-ID owners (symbolication) and, when a per-issue limit
    // needs them, project records, and nothing else in the store; the direct consumer keeps its full store read and write.
    const consumer = view.functions.find((item) =>
      item.roles.includes("consumer"),
    );
    if (consumer) {
      const wanted = name.startsWith("rate-direct-")
        ? ["read", "write"]
        : name === "rate-grouped-issue"
          ? ["project-read", "release-read"]
          : ["release-read"];
      const grants = consumer.policies
        .filter((item) => item.selection === "store")
        .map((item) => item.capability)
        .sort();
      const binding = consumer.envBindings.some(
        (item) =>
          item.selection === "store" &&
          item.binding.name === "ERRTRAQ_STORE_TABLE",
      );
      if (
        JSON.stringify(grants) !== JSON.stringify(wanted) ||
        binding !== wanted.length > 0
      )
        throw new Error(`Incorrect consumer store scope in ${name}`);
    }
  }
  assertBootstrapScope(name, stack, view);
  assertIssuerScope(name, stack, view);
  assertReleaseScope(name, stack, view);
  const options = {
    outputDirectory: target,
    modulesDirectory: modules,
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      view.functions.map((fn) => [fn.id, `build/${fn.id}.zip`]),
    ),
    // The hash errtraq infra generate pins from the verified build (ui-shell.tf checks the file).
    buildValues: {
      "ui-shell-template-sha256": createHash("sha256")
        .update(UI_SHELL_TEMPLATE)
        .digest("base64"),
    },
  };
  const generated = generate(stack, options);
  if (generated.kind !== "terraform") throw new Error(generated.reason);
  if (
    name === "variables" &&
    (!generated.files["main.tf.json"].includes("$" + "{var.SECRET}") ||
      !generated.files["main.tf.json"].includes("jsondecode(var.DOCUMENT)"))
  )
    throw new Error("Variable fixture did not use both declared variables");
  for (const [file, content] of Object.entries(generated.files))
    writeFileSync(resolve(target, file), content);
  mkdirSync(resolve(target, "build"));
  for (const fn of view.functions)
    writeFileSync(resolve(target, `build/${fn.id}.zip`), "test artifact");
  if (stack.platform.config.ui) {
    // The build copy `errtraq build` writes: <build>/ui next to the function directories (here
    // `build/<id>.zip`, so the module resolves it to ui/ beside build/).
    mkdirSync(resolve(target, "ui/site/assets"), { recursive: true });
    const files = {
      "index.html": UI_SHELL_TEMPLATE,
      "assets/index-abc123.js": "export {};",
    };
    const assets = Object.entries(files).map(([path, body]) => {
      writeFileSync(resolve(target, "ui/site", path), body);
      return {
        path,
        contentType: path.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : "text/html; charset=utf-8",
        cacheControl: path.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
        contentHash: createHash("sha256").update(body).digest("base64"),
        size: body.length,
      };
    });
    writeFileSync(
      resolve(target, "ui/manifest.json"),
      `${JSON.stringify({ version: 1, assets }, null, 2)}\n`,
    );
  }
  const providerPath = resolve(target, "providers.tf.json");
  const provider = JSON.parse(readFileSync(providerPath, "utf8"));
  provider.terraform.required_providers.aws.version = `= ${version}`;
  writeFileSync(providerPath, `${JSON.stringify(provider, null, 2)}\n`);
  const render = (value, owner) =>
    renderInfraValue(value, owner, stack, options);
  const bootstrapSecret = stack.platform.config.bootstrapSecretName;
  const sortedJson = (value) =>
    JSON.stringify(
      (function sort(v) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          if (isVariableRef(v)) return stack.variables[v.name].default;
          if (isOutputRef(v)) return sort(SIGNER_JWKS);
          return Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort(v[k])]),
          );
        }
        return Array.isArray(v) ? v.map(sort) : v;
      })(value),
    );
  const env = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      {
        ERRTRAQ_LOG_LEVEL: render(
          stack.platform.config.logLevel ?? "info",
          "platform",
        ),
        ...Object.fromEntries(
          [...fn.envBindings, ...fn.secretBindings].map((b) => [
            b.binding.name,
            render(b.binding.value, b.selection),
          ]),
        ),
        // The module, not an adapter binding, delivers the public ingest URL to the API function.
        ...(fn.http.includes("api") && stack.platform.config.publicIngestUrl
          ? {
              ERRTRAQ_PUBLIC_INGEST_URL: render(
                stack.platform.config.publicIngestUrl,
                "platform",
              ),
            }
          : {}),
        // The module delivers the public API origin: the setting, else https://<first alias>.
        // The notifier renders issue links, so it receives the origin too.
        ...((fn.http.includes("api") || fn.roles.includes("notifier")) &&
        (stack.platform.config.publicApiUrl ||
          stack.platform.config.alb ||
          stack.platform.config.ui?.aliases?.length)
          ? {
              ERRTRAQ_PUBLIC_API_URL: stack.platform.config.publicApiUrl
                ? render(stack.platform.config.publicApiUrl, "platform")
                : stack.platform.config.alb
                  ? `https://${stack.platform.config.alb.host}`
                  : `https://${stack.platform.config.ui.aliases[0]}`,
            }
          : {}),
        // The module delivers the release origin (R2b) to the API; it cannot read the release URL.
        ...(fn.http.includes("api") && stack.platform.config.releaseUrl
          ? {
              ERRTRAQ_RELEASE_URL: render(
                stack.platform.config.releaseUrl,
                "platform",
              ),
            }
          : {}),
        // The module delivers the issuer settings to the issuer function only (keys sorted).
        ...(fn.roles.includes("issuer")
          ? {
              ERRTRAQ_ISSUER_CONFIG: sortedJson(
                deliveredIssuerConfig(stack.platform.config),
              ),
            }
          : {}),
        // The module delivers the sign-in settings as JSON (keys sorted, as jsonencode does).
        ...((fn.http.includes("api") || fn.http.includes("release")) &&
        (stack.platform.config.oidc ||
          stack.platform.config.proxyAuth ||
          stack.platform.config.issuers)
          ? {
              ERRTRAQ_AUTH_CONFIG: sortedJson({
                ...(stack.platform.config.oidc
                  ? { oidc: stack.platform.config.oidc }
                  : {}),
                ...(stack.platform.config.issuers
                  ? { issuers: stack.platform.config.issuers }
                  : {}),
                ...(stack.platform.config.proxyAuth
                  ? {
                      proxy: stack.platform.config.alb
                        ? {
                            ...stack.platform.config.proxyAuth,
                            preset: "aws-alb",
                            signer: ALB_ARN,
                          }
                        : stack.platform.config.proxyAuth,
                    }
                  : {}),
              }),
            }
          : {}),
        // The module renders the UI's shell (ui-shell.tf) for the function that serves it.
        ...(fn.http.includes("api") &&
        stack.platform.config.ui &&
        !uiServedByCdn(stack.platform.config.ui)
          ? {
              ERRTRAQ_UI_SHELL: renderUiShell(
                UI_SHELL_TEMPLATE,
                resolveUiConfig(uiConfigOf(stack.platform.config)),
              ).html,
            }
          : {}),
        // The module, not an adapter binding, delivers the name of the one secret.
        ...(fn.roles.includes("bootstrap")
          ? { ERRTRAQ_BOOTSTRAP_SECRET_NAME: bootstrapSecret }
          : {}),
      },
    ]),
  );
  const bootstrap_policies = Object.fromEntries(
    view.functions
      .filter((fn) => fn.roles.includes("bootstrap"))
      .map((fn) => [
        fn.id,
        {
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Action: [
                "secretsmanager:CreateSecret",
                "secretsmanager:PutSecretValue",
                "secretsmanager:UpdateSecretVersionStage",
                "secretsmanager:DescribeSecret",
                "secretsmanager:GetSecretValue",
              ],
              Resource: [
                `arn:aws:secretsmanager:us-east-1:123456789012:secret:${bootstrapSecret}-??????`,
              ],
            },
          ],
        },
      ]),
  );
  const policies = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      fn.policies.flatMap((p) =>
        p.policyOutput ? [render(p.policyOutput, p.selection)] : [],
      ),
    ]),
  );
  const secret_reads = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      fn.secretReads.map((item) => render(item.identifier, item.selection)),
    ]),
  );
  const queues = Object.fromEntries(
    view.triggers
      .filter((t) => t.kind === "queue")
      .map((t) => [
        t.physical,
        { resource: render(t.resource, "queue"), function_id: t.functionId },
      ]),
  );
  const crons = Object.fromEntries(
    view.triggers
      .filter((t) => t.kind === "cron")
      .map((t) => [t.name, t.functionId]),
  );
  const cron_schedules = Object.fromEntries(
    view.triggers
      .filter((t) => t.kind === "cron")
      .map((t) => {
        const [minute, hour, day, month] = t.schedule.split(" ");
        return [
          t.name,
          `cron(${minute} ${hour} ${day === "*" ? "?" : day} ${month} ${day === "*" ? "*" : "?"} *)`,
        ];
      }),
  );
  const http = Object.fromEntries(
    view.functions.flatMap((fn) => fn.http.map((role) => [role, true])),
  );
  // The API's own CORS block (exact origins) on its function URL; ingest's is the public policy.
  const apiOrigins = stack.platform.config.apiCorsOrigins;
  const cors = Object.fromEntries(
    view.functions
      .filter((fn) => fn.http.length)
      .map((fn) => [
        fn.id,
        fn.http.includes("ingest")
          ? ["*"]
          : apiOrigins
            ? [
                ...(Array.isArray(apiOrigins)
                  ? apiOrigins
                  : stack.variables[apiOrigins.name].default),
              ].sort()
            : [],
      ]),
  );
  const tags = stack.providers.aws.tags;
  const alarm = (fields) => ({
    statistic: "Maximum",
    period: 300,
    evaluation_periods: 1,
    datapoints_to_alarm: 1,
    threshold: 0,
    comparison: "GreaterThanThreshold",
    missing: "notBreaching",
    tags,
    ...fields,
  });
  const functionTopic = stack.platform.config.alarmTopicArn;
  const function_alarms = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      alarm({
        name: `${stack.name}-${fn.id}-errors`,
        namespace: "AWS/Lambda",
        metric: "Errors",
        dimensions: { FunctionName: `${stack.name}-${fn.id}` },
        statistic: "Sum",
        actions: functionTopic ? [functionTopic] : [],
      }),
    ]),
  );
  // Only queues the stack owns have alarms; an existing queue is the operator's.
  const queueTopic = stack.queue.config?.alarmTopicArn;
  const queue_alarms = {};
  if (!stack.queue.existing) {
    const fifo = (physical) => (physical === "record" ? ".fifo" : "");
    const seen = new Set();
    for (const trigger of view.triggers) {
      if (trigger.kind !== "queue" || seen.has(trigger.physical)) continue;
      seen.add(trigger.physical);
      const queueName = `${stack.name}-${trigger.physical}${fifo(trigger.physical)}`;
      const actions = queueTopic ? [queueTopic] : [];
      queue_alarms[`age|${trigger.physical}`] = alarm({
        name: `${stack.name}-${trigger.physical}-queue-age`,
        namespace: "AWS/SQS",
        metric: "ApproximateAgeOfOldestMessage",
        dimensions: { QueueName: queueName },
        evaluation_periods: 3,
        datapoints_to_alarm: 3,
        threshold: 900,
        actions,
      });
      if (trigger.settings.dlq?.enabled)
        queue_alarms[`dlq|${trigger.physical}`] = alarm({
          name: `${stack.name}-${trigger.physical}-dlq-messages`,
          namespace: "AWS/SQS",
          metric: "ApproximateNumberOfMessagesVisible",
          dimensions: {
            QueueName: `${stack.name}-${trigger.physical}-dlq${fifo(trigger.physical)}`,
          },
          actions,
        });
    }
  }
  const albConfig = stack.platform.config.alb;
  const albApi = view.functions.find((fn) => fn.http.includes("api"));
  const albTargetGroup =
    "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/test-api/6d0ecf831eec9f09";
  const alb = albConfig
    ? {
        target_group: {
          name: `${stack.name}-api`.slice(0, 32).replace(/-$/, ""),
          type: "lambda",
          multi_value: true,
        },
        permission: {
          principal: "elasticloadbalancing.amazonaws.com",
          action: "lambda:InvokeFunction",
          function_name: `${stack.name}-${albApi.id}`,
          source_arn: albTargetGroup,
        },
        attachment: {
          target_id: `arn:aws:lambda:us-east-1:123456789012:function:${albApi.id}`,
          target_group_arn: albTargetGroup,
        },
        // The API rule (deny, so an XHR without a session gets a 401) comes first, then the catch-all
        // that signs page navigations in; the probe lists them in key order (api_calls, catch_all).
        // With auth "none" the one rule only forwards.
        rules:
          albConfig.auth === "none"
            ? [
                {
                  listener_arn: render(albConfig.listenerArn, "platform"),
                  hosts: [albConfig.host],
                  paths: [],
                  priority: albConfig.priority,
                  actions: ["2:forward"],
                  unauthenticated: [],
                  cookies: [],
                },
              ]
            : albConfig.auth
              ? [
                  {
                    paths: ["/api/0/*"],
                    priority: albConfig.priority,
                    unauthenticated: ["deny"],
                  },
                  {
                    paths: [],
                    priority: albConfig.priority + 1,
                    unauthenticated: ["authenticate"],
                  },
                ].map((rule) => ({
                  listener_arn: render(albConfig.listenerArn, "platform"),
                  hosts: [albConfig.host],
                  actions: [
                    `1:authenticate-${"cognito" in albConfig.auth ? "cognito" : "oidc"}`,
                    "2:forward",
                  ],
                  cookies: [`errtraq-${stack.name}`],
                  ...rule,
                }))
              : [],
      }
    : null;
  const expectations = Object.fromEntries(
    Object.entries({
      alb,
      function_alarms,
      queue_alarms,
      env,
      bootstrap_policies,
      policies,
      secret_reads,
      queues,
      crons,
      cron_schedules,
      http,
      cors,
    }).map(([key, value]) => [`expected_${key}`, { value }]),
  );
  const api = view.functions.find((fn) => fn.roles.includes("api"));
  const metadata = api?.policies.find(
    (grant) =>
      grant.selection === "store" && grant.capability === "metadata-delete",
  );
  if (stack.store.manifest.id === "store-dynamodb") {
    if (!api || !metadata?.policyOutput)
      throw new Error("API metadata-delete grant is missing");
    expectations.expected_metadata_delete = {
      value: render(metadata.policyOutput, "store"),
    };
  }
  writeFileSync(
    resolve(target, "expectations.tf.json"),
    `${JSON.stringify({ output: expectations }, null, 2)}\n`,
  );
  mkdirSync(resolve(target, "tests"));
  const functionOverrides = view.functions
    .map(
      (fn) => `override_resource {
  target = module.platform.aws_lambda_function.function[${JSON.stringify(fn.id)}]
  values = { arn = "arn:aws:lambda:us-east-1:123456789012:function:${fn.id}" }
}`,
    )
    .join("\n");
  const queueOverrides = stack.queue.existing
    ? ""
    : view.triggers
        .filter((trigger) => trigger.kind === "queue")
        .map(
          (trigger) => `override_resource {
  target = module.queue.aws_sqs_queue.queue[${JSON.stringify(trigger.physical)}]
  values = { arn = "arn:aws:sqs:us-east-1:123456789012:${trigger.physical}", url = "https://sqs.example.test/${trigger.physical}" }
}`,
        )
        .join("\n");
  const archiveOverride =
    stack.archive?.infra.module.component === "s3tables" &&
    !stack.archive.existing
      ? `
override_resource {
  target = module.archive.aws_s3tables_table_bucket.this
  values = { arn = "arn:aws:s3tables:us-east-1:123456789012:bucket/${stack.name}-archive" }
}
override_data {
  target = module.archive.data.aws_region.current
  values = { region = "us-east-1" }
}
override_data {
  target = module.archive.data.aws_partition.current
  values = { dns_suffix = "amazonaws.com" }
}`
      : "";
  // The cache module's computed endpoint and the account behind its connect policy are mocked.
  const kvModule = stack.kv.infra.module;
  const memorydbModule =
    kvModule.provider === "aws" && kvModule.component.startsWith("memorydb");
  const elasticacheKv =
    kvModule.provider === "aws" &&
    (kvModule.component.startsWith("elasticache") || memorydbModule);
  const kvOverride = elasticacheKv
    ? `
override_data {
  target = module.kv.data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}
override_data {
  target = module.kv.data.aws_partition.current
  values = { partition = "aws" }
}${
        kvModule.component === "elasticache"
          ? `
override_resource {
  target = module.kv.aws_elasticache_serverless_cache.this
  values = {
    arn      = "arn:aws:elasticache:us-east-1:123456789012:serverlesscache:${stack.name}-kv"
    endpoint = [{ address = "${stack.name}-kv.serverless.use1.cache.amazonaws.com", port = 6379 }]
  }
}`
          : kvModule.component === "memorydb"
            ? `
override_resource {
  target = module.kv.aws_memorydb_cluster.this
  values = {
    arn              = "arn:aws:memorydb:us-east-1:123456789012:cluster/${stack.name}-kv"
    cluster_endpoint = [{ address = "clustercfg.${stack.name}-kv.abc123.memorydb.us-east-1.amazonaws.com", port = 6379 }]
  }
}`
            : ""
      }`
    : "";
  // Every function that holds a KV grant is allowed elasticache:Connect (memorydb:Connect for MemoryDB) on the cache and its user,
  // and no function without one is.
  const cacheName =
    kvModule.component === "elasticache" || kvModule.component === "memorydb"
      ? `${stack.name}-kv`
      : stack.kv.config.auth?.cacheName;
  const cacheUser =
    kvModule.component === "elasticache" || kvModule.component === "memorydb"
      ? `${stack.name}-kv-iam`
      : stack.kv.config.auth?.user;
  const connectAction = memorydbModule
    ? "memorydb:Connect"
    : "elasticache:Connect";
  const connectArnPrefix = memorydbModule
    ? "arn:aws:memorydb:us-east-1:123456789012:cluster/"
    : "arn:aws:elasticache:us-east-1:123456789012:serverlesscache:";
  const connectUserPrefix = memorydbModule
    ? "arn:aws:memorydb:us-east-1:123456789012:user/"
    : "arn:aws:elasticache:us-east-1:123456789012:user:";
  const kvAssertions = elasticacheKv
    ? `
  assert {
    condition = alltrue([${view.functions
      .map((fn) => {
        const holds = fn.policies.some((item) => item.selection === "kv");
        // A function that hosts exactly one role with its own cache user connects as that user.
        const roleUser =
          fn.roles.length === 1 && stack.kv.infra.rolePolicies?.[fn.roles[0]]
            ? `${stack.name}-kv-${fn.roles[0]}`
            : cacheUser;
        return `toset([for p in module.platform.test_policies[${JSON.stringify(fn.id)}] : jsondecode(p).Statement[0].Resource if jsonencode(try(jsondecode(p).Statement[0].Action, null)) == "[\\"${connectAction}\\"]"]) == toset(${
          holds
            ? `[["${connectArnPrefix}${cacheName}", "${connectUserPrefix}${roleUser}"]]`
            : "[]"
        })`;
      })
      .join(",\n      ")}])
    error_message = "Exactly the functions holding the KV may connect to the cache, as its one IAM user."
  }
`
    : "";
  // KV slice 3: only the functions that hold the KV join the VPC (and receive the network-interface
  // policy); the rest stay outside. The network is the operator's variables or the cache module's outputs.
  const holders = view.functions
    .filter((fn) => fn.policies.some((item) => item.selection === "kv"))
    .map((fn) => fn.id);
  const kvVpcAssertions = elasticacheKv
    ? `
  assert {
    condition = alltrue([${view.functions
      .map((fn) => {
        const vpc = `module.platform.test_vpc[${JSON.stringify(fn.id)}]`;
        return holders.includes(fn.id)
          ? `toset(${vpc}.subnet_ids) == toset(${stack.platform.config.vpcSubnetIds.selection === "kv" ? "module.kv.subnet_ids" : "var.SUBNETS"}) && toset(${vpc}.security_group_ids) == toset(${stack.platform.config.vpcSecurityGroupIds.selection === "kv" ? "module.kv.client_security_group_ids" : "var.SECURITY_GROUPS"})`
          : `length(${vpc}.subnet_ids) == 0 && length(${vpc}.security_group_ids) == 0`;
      })
      .join(
        ",\n      ",
      )}]) && toset(keys(module.platform.test_vpc_policies)) == toset(${JSON.stringify(holders)})
    error_message = "Only the functions that hold the KV may join the VPC and receive the network-interface policy."
  }
`
    : "";
  const vpcAssertions =
    name === "postgres-vpc"
      ? `
  assert {
    condition = alltrue([for fn in values(module.platform.test_vpc) : toset(fn.subnet_ids) == toset(var.SUBNETS) && toset(fn.security_group_ids) == toset(var.SECURITY_GROUPS)]) && length(module.platform.test_vpc_policies) == ${view.functions.length}
    error_message = "Every Lambda function must receive the requested VPC and network-interface policy."
  }
  assert {
    condition = jsondecode(module.store.policies.read.primary).Statement[0].Resource[0] == "arn:aws:rds-db:us-east-1:123456789012:dbuser:db-ABC123/app_user" && toset(jsondecode(module.store.policies.read.primary).Statement[0].Action) == toset(["rds-db:connect"])
    error_message = "Postgres IAM policy must identify the exact database and user."
  }
`
      : "";
  // One rds-db:connect policy per function, naming exactly its own database user: the role user
  // for a single-role function, the schema owner for the bootstrap function.
  const rdsRoleRoot = ["postgres-iam-roles", "mysql-iam-roles"].includes(name);
  const roleUsers = rdsRoleRoot
    ? stack.store.infra.inputs(stack.store.config, view).role_users
    : {};
  const rdsRoleAssertions = rdsRoleRoot
    ? `
  assert {
    condition = alltrue([${view.functions
      .map((fn) => {
        const user =
          fn.roles.length === 1 && roleUsers[fn.roles[0]]
            ? roleUsers[fn.roles[0]]
            : stack.store.config.user;
        return `toset([for p in module.platform.test_policies[${JSON.stringify(fn.id)}] : jsondecode(p).Statement[0].Resource[0] if jsonencode(try(jsondecode(p).Statement[0].Action, null)) == "[\\"rds-db:connect\\"]"]) == toset(["arn:aws:rds-db:us-east-1:123456789012:dbuser:db-ABC123/${user}"])`;
      })
      .join(",\n      ")}])
    error_message = "Every function must be allowed to connect as its own database user alone."
  }
`
    : "";
  // Independent of the deployment view: with per-role database users each function may read its
  // own role's secret only, and the owner's, with every role's, belongs to the bootstrap function.
  const secretPrefix = SECRET_ROLE_ROOTS[name];
  const roleSecretAssertions = secretPrefix
    ? `
  assert {
    condition = alltrue([for id, expected in {
${view.functions
  .map((fn) => {
    const roles = fn.roles.includes("bootstrap")
      ? ["OWNER", "INGEST", "API", "CONSUMER", "CRON"]
      : fn.roles.map((role) => role.toUpperCase());
    if (!fn.roles.includes("bootstrap") && fn.roles.length !== 1)
      throw new Error(`${fn.id} hosts several roles in ${name}`);
    const names = roles.map((role) => `var.${secretPrefix}_${role}_SECRET_ARN`);
    return `      ${JSON.stringify(fn.id)} = [${names.sort().join(", ")}]`;
  })
  .sort()
  .join(",\n")}
    } : toset(try(module.platform.test_secret_reads[id], ["missing"])) == toset(expected)]) && length(module.platform.test_secret_reads) == ${view.functions.length}
    error_message = "Each function may read its own role's database secret only; the owner's secret only the bootstrap function."
  }
`
    : "";
  const queueAlarmAssertion = stack.queue.existing
    ? ""
    : `
  assert {
    condition = jsonencode(module.queue.test_alarms) == jsonencode(output.expected_queue_alarms)
    error_message = "Queue alarms differ from the deployment view."
  }
`;
  let metadataAssertion = "";
  if (stack.store.manifest.id === "store-dynamodb") {
    if (!api) throw new Error("API function is missing");
    metadataAssertion = `
  assert {
    condition = contains([for policy in module.platform.test_policies[${JSON.stringify(api.id)}] : jsonencode(jsondecode(policy))], jsonencode(jsondecode(output.expected_metadata_delete)))
    error_message = "The API function must receive the store metadata-delete policy."
  }
`;
  }
  const artifactAssertion =
    name === "artifact-s3"
      ? `
  assert {
    condition = alltrue([for id, fn in module.platform.test_artifacts : fn.filename == null && fn.s3_bucket == "deployment-artifacts-123" && fn.s3_key == "${stack.name}/\${id}/\${filesha256("build/\${id}.zip")}.zip"])
    error_message = "Every Lambda artifact must be uploaded to the configured bucket."
  }
`
      : "";
  const albAssertion = stack.platform.config.alb
    ? `
  assert {
    condition = output.alb_api_url == "https://${stack.platform.config.alb.host}" && output.alb_load_balancer_arn == "${ALB_ARN}" && output.alb_target_group_arn == "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/test-api/6d0ecf831eec9f09" && module.platform.ui_domain_name == output.alb_api_url
    error_message = "The ALB outputs must come from the load balancer module."
  }
  assert {
    condition = jsonencode(module.platform.test_alb) == jsonencode(output.expected_alb)
    error_message = "The ALB target group, permission, attachment and listener rule differ from the stack."
  }
`
    : "";
  const uiAssertion = stack.platform.config.alb
    ? ""
    : name === "ui-lambda"
      ? `
  assert {
    condition = output.ui_domain_name == module.platform.api_url && output.ui_distribution_id == "" && output.ui_bucket_name == ""
    error_message = "The Lambda-hosted UI must use the API URL without CDN resources."
  }
`
      : stack.platform.config.ui
        ? `
  assert {
    condition = output.ui_domain_name == "d111111abcdef8.cloudfront.net" && output.ui_distribution_id == "TEST" && output.ui_bucket_name == "test-bucket" && module.platform.ui_domain_name == output.ui_domain_name
    error_message = "The UI outputs must come from the static site."
  }
`
        : "";
  const rootTest = test.replace(
    /\n}\s*$/,
    `${vpcAssertions}${kvVpcAssertions}${kvAssertions}${rdsRoleAssertions}${roleSecretAssertions}${metadataAssertion}${queueAlarmAssertion}${artifactAssertion}${uiAssertion}${albAssertion}\n}\n`,
  );
  // A sensitive variable has no default, so the test supplies the (fake) client secret.
  const secretVariables = albConfig?.auth?.oidc
    ? `variables {\n  ${albConfig.auth.oidc.clientSecretVariable} = "errtraq-sensitive-canary"\n}\n`
    : "";
  writeFileSync(
    resolve(target, "tests/root.tftest.hcl"),
    `${functionOverrides}\n${queueOverrides}${archiveOverride}${kvOverride}\n${secretVariables}${rootTest}`,
  );
  return target;
}
