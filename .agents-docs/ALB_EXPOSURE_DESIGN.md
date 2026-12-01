# ALB exposure for the AWS Lambda platform (plan)

Status: plan, 2026-12-01. Owner request: "Plan the ALB exposure mode". Nothing is built. Decisions A-1 to A-5 below
are open.

## 1. Goal

Let the browser reach the API and the web UI through an existing Application Load Balancer that signs users in
(`authenticate-cognito` or `authenticate-oidc`), with the API verifying the ALB's signed assertion through the
existing `aws-alb` `proxyAuth` preset. Today the preset exists (`packages/http/src/identity-proxy.ts`) but nothing
creates or wires an ALB, no example stack uses it, and it has never run against a real ALB.

Non-goals: creating a load balancer, a VPC, a certificate or DNS (errtraq attaches to existing network only, as with
`vpcSubnetIds`); putting ingest behind the ALB; WAF rules.

## 2. Facts the design rests on

Read 2026-12-01 from the AWS documentation (Lambda functions as targets; authenticate users) and the code:

- A Lambda target receives at most 1 MB of request body, and its response JSON may be at most 1 MB. A function URL
  allows 6 MB each way. The documentation does not say what the ALB does with an oversized response.
- `authenticate-oidc` and `authenticate-cognito` work only on HTTPS listeners. The OIDC client secret is part of the
  listener rule's action, so a rule Terraform creates puts the secret in Terraform state. `authenticate-cognito`
  takes a user pool, client and domain, no secret.
- The ALB signs only `x-amzn-oidc-data` (ES256, keys at the regional `public-keys.auth.elb` URL per `kid`). The access
  token and identity headers are unsigned. The documentation does not say in so many words that Lambda targets receive
  these headers; it says the ALB forwards them to targets. To confirm on a real ALB.
- `OnUnauthenticatedRequest`: `authenticate` (default) redirects to the IdP; `deny` returns 401 to AJAX calls without a
  session but still redirects expired sessions; `allow` forwards without claims. Login must complete within 15 minutes.
  Claims plus access token over 11 KB give a 500.
- Multi-value headers are a target group attribute (`lambda.multi_value_headers.enabled`); with it the event and the
  response use `multiValueHeaders`, otherwise the last value of a repeated header wins.
- `hono/aws-lambda` already dispatches ALB events (an `ALBProcessor`, with multi-value headers), and the Lambda
  handler accepts any event with `requestContext` (`packages/platforms/aws-lambda/src/handler.ts:600`). The handler's
  UI-file base64 step assumes the function URL's 6 MB envelope.
- The proxy source is tried first and a failed assertion is final; a request without the proxy header falls through to
  `issuers` (`packages/http/src/auth.ts:257`, "undefined means no proxy assertion is present, so the next source may
  run"). So one API function can serve the ALB's browsers and JWT clients on its function URL.
- sentry-cli's chunk upload advertises up to 3 MiB plus 64 KiB per request and 1 MiB chunks
  (`packages/core/src/artifact-bundles.ts:52`), which an ALB-fronted API cannot accept.
- The built UI's largest file is about 330 KB today, under the 1 MB response limit even base64-encoded.
- Repository rule on AWS: secrets stay out of Terraform state (the bootstrap DSN secret is created by the CLI for that
  reason).

## 3. Shape

```ts
awsLambda({
  roles: ["ingest", "api", "consumer", "cron"],
  split: ["ingest", "api", "consumer", "cron"],
  http: ["ingest", "api"],
  alb: {
    listenerArn: variable("alb_listener_arn"), // an existing HTTPS listener
    host: "errtraq.example.com",              // host-header condition of the rule
    priority: 100,                            // listener rule priority (unique on the listener)
    auth: {                                   // omitted: errtraq creates no rule (A-2)
      cognito: { userPoolArn: variable("pool_arn"), clientId: variable("pool_client"), domain: "auth.example.com" },
    },
  },
  // Derived from the listener when alb is set: preset "aws-alb", signer = the listener's load balancer ARN.
  // An explicit proxyAuth still wins.
  issuers: [/* JWT clients such as sentry-cli, through the function URL (A-3) */],
  ui: { directory: "../packages/ui/dist" },   // built with VITE_ERRTRAQ_AUTH=proxy
}),
```

Only the `api` role is routed through the ALB. Ingest keeps its function URL: SDKs cannot sign in at an ALB, and
envelopes and attachments can exceed 1 MB.

### Terraform (new module `infra/modules/aws/alb-lambda-target`)

- `data "aws_lb_listener"` to read the load balancer ARN (the assertion's `signer`) and check the protocol is HTTPS.
- `aws_lb_target_group` with `target_type = "lambda"` and multi-value headers on (A-4), named from the stack.
- `aws_lambda_permission` for `elasticloadbalancing.amazonaws.com`, `source_arn` = the target group.
- `aws_lb_target_group_attachment` for the API function (its alias or unqualified ARN, as the function URL uses).
- With `auth`: `aws_lb_listener_rule` with a `host_header` condition, an `authenticate-cognito` action
  (`on_unauthenticated_request = "authenticate"`, a stack-unique `session_cookie_name`) and a `forward` to the target
  group. Without `auth`: no rule; outputs the target group ARN for the operator's own rule.
- Outputs: `alb_target_group_arn`, `alb_load_balancer_arn`, `alb_api_url` (`https://<host>`).

The platform wires `ERRTRAQ_PUBLIC_API_URL` to `https://<host>` (Link headers, permalinks, alert links), and the
generated `proxyAuth` signer from the data source, so the stack never repeats the ARN.

### Runtime

- A response-size guard on ALB events: a response that would exceed the 1 MB JSON envelope becomes a logged 502 with
  a clear body instead of an undefined ALB failure (A-5 for the large raw-event download and similar routes).
- The UI-file limit drops to what fits 1 MB after base64 when the API sits behind an ALB; `errtraq build` fails on a
  larger file instead of the browser seeing an error.
- The chunk-upload options stay as they are: sentry-cli uses the function URL (A-3).
- Proxy-mode UI: the 401 reload path already re-enters the ALB's login.

## 4. Decisions for the owner

- **A-1 Scope of the first slice.** Recommended: Cognito plus "no rule" (operator-owned rule), API role only.
  Alternative: also `authenticate-oidc`, which needs the client secret in Terraform state (A-2).
- **A-2 OIDC client secret.** Recommended: errtraq never creates an `authenticate-oidc` rule; the operator creates it
  (keeping the secret out of state) and points it at the target group errtraq outputs. Alternative: a sensitive
  Terraform variable, accepting the secret in state, which breaks the AWS rule above.
- **A-3 The API's function URL.** Recommended: keep it for machine clients (sentry-cli, CI, scripts) signing in with
  JWTs, since the ALB login cannot serve them and its 1 MB limit breaks chunk uploads; optionally `urlAuth: "AWS_IAM"`
  for operators who want it closed to the internet. Alternative: drop it when `alb` is set, making the API browser-only.
- **A-4 Multi-value headers.** Recommended on (repeated `Cookie` and `Accept` headers arrive whole); Hono handles both.
- **A-5 Large responses through the ALB.** Recommended: the guard above plus documenting which views can exceed 1 MB
  (raw event JSON of a large event); a later slice can serve them by a presigned S3 redirect. Alternative: build the
  redirect now.

## 5. Slices

1. **ALB-a (offline):** stack schema and validation (`alb` needs `api` in `http` and in its own function; `host`
   required; priority 1 to 50000; derived `proxyAuth` unless given), the module, generated root wiring, the
   response-size guard and UI-file limit, ALB event fixtures through the real handler (single and multi-value headers,
   base64 bodies, the signed assertion verified by the preset with a test key), `terraform validate`, module mutation
   tests, docs (`aws/` page section, `auth/web-ui` pairing row), the example `stacks/aws-dynamodb-alb-ui.ts`.
2. **ALB-b (real account, owner-run or with per-step approval):** an existing HTTPS listener, certificate and domain,
   and a Cognito user pool, all supplied by the owner; apply the example; check sign-in in a browser, the assertion
   (headers reach the Lambda; `exp` in the payload or the header; `signer`), sentry-cli through the function URL, the
   1 MB guard; tear down. Costs the ALB's hourly charge and capacity units while it runs.

Emulation: no ELBv2 emulator is assumed; ALB-a proves the event and assertion handling with fixtures, and only ALB-b
proves the ALB itself.
