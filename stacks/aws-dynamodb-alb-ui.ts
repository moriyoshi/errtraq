import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

// The API and the web UI behind an existing Application Load Balancer that signs users in with
// Amazon Cognito (`authenticate-cognito`); the API trusts the ALB's signed `x-amzn-oidc-data`
// assertion. The load balancer, its HTTPS listener, the certificate, the DNS record and the
// Cognito user pool, app client and domain are yours; this stack adds a Lambda target group, the
// invoke permission and two listener rules for the host (the API calls with a 401 for an expired session,
// and everything else, which signs the user in).
//
// The UI is the installed @moriyoshi/errtraq-ui (in this repository, `pnpm --filter
// @moriyoshi/errtraq-ui build` first); the load balancer's sign-in puts it in proxy mode.
// Ingest keeps its own function URL (SDKs cannot sign in at a load balancer, and envelopes can
// exceed the 1 MB a Lambda target accepts). The API function URL stays too, for JWT clients such
// as sentry-cli; add `settings: { api: { urlAuth: "AWS_IAM" } }` to close it.
export default defineStack({
  name: "aws-dynamodb-alb-ui",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  platform: awsLambda({
    alb: {
      listenerArn: variable("alb_listener_arn"),
      host: "errtraq.example.com",
      // This and the next number must be free on the listener (the API rule and the sign-in rule).
      priority: 100,
      auth: {
        cognito: {
          userPoolArn: variable("alb_user_pool_arn"),
          clientId: variable("alb_user_pool_client_id"),
          domain: "auth.example.com",
        },
      },
    },
    // The preset (aws-alb) and the signer (the listener's load balancer) are filled in. Grants map
    // the signed-in user's claims to an organization; replace the placeholder subject.
    proxyAuth: {
      kind: "signed",
      grants: [
        {
          claim: "sub",
          value: "00000000-0000-0000-0000-000000000000",
          org: "errtraq",
          scopes: ["event:read", "event:write"],
        },
      ],
    },
    // The installed @moriyoshi/errtraq-ui; errtraq build copies it, and Terraform renders its shell
    // with the sign-in the stack implies (here the load balancer's).
    ui: {},
    // The DSN host shown in the UI's key list (a custom domain in front of the ingest URL).
    publicIngestUrl: variable("ingest_public_url"),
  }),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "shared" }),
  blob: s3Blob(),
  kv: dynamoKv(),
  variables: {
    alb_listener_arn: {
      type: "string",
      sensitive: false,
      default:
        "arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/example/50dc6c495c0c9188/f2f7dc8efc522ab2",
    },
    alb_user_pool_arn: {
      type: "string",
      sensitive: false,
      default:
        "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example",
    },
    alb_user_pool_client_id: {
      type: "string",
      sensitive: false,
      default: "exampleclientid",
    },
    ingest_public_url: {
      type: "string",
      sensitive: false,
      default: "https://ingest.example.com",
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    alb_api_url: output("platform", "alb_api_url"),
    alb_load_balancer_arn: output("platform", "alb_load_balancer_arn"),
    alb_target_group_arn: output("platform", "alb_target_group_arn"),
  },
});
