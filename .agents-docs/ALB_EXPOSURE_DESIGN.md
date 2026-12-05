# ALB exposure for the AWS Lambda platform (plan)

Status: ALB-a built (2026-12-01; offline only, see the JOURNAL entry "ALB-a" for what was built and the deviations);
ALB-a2 built (2026-12-01, offline, section 6); ALB-b (real account) is open. Owner request: "Plan the ALB exposure mode". Decisions A-1 to A-5 were taken by the owner
on 2026-12-01 (section 4).

## 1. Goal

Let the browser reach the API and the web UI through an existing Application Load Balancer that signs users in
(`authenticate-cognito` or `authenticate-oidc`), with the API verifying the ALB's signed assertion through the
existing `aws-alb` `proxyAuth` preset. Today the preset exists (`packages/http/src/identity-proxy.ts`) but nothing
creates or wires an ALB, no example stack uses it, and it has never run against a real ALB.

Non-goals: creating a load balancer, a VPC, a certificate or DNS (Errtraq attaches to existing network only, as with
`vpcSubnetIds`); putting ingest behind the ALB; WAF rules.

## 2. Facts the design rests on

Read 2026-12-01 from the AWS documentation (Lambda functions as targets; authenticate users) and the code:

- A Lambda target receives at most 1 MB of request body, and its response JSON may be at most 1 MB. A function URL
  allows 6 MB each way. The documentation does not say what the ALB does with an oversized response. Measured (ALB-b run
  1): a response envelope of 1,010,000 bytes passed and 1,060,000 gave a bare 502, so the unit is 2^20 (1,048,576), not
  10^6; the guard stays at 1,000,000 (below the largest size seen to pass, a gain of under 5% from raising it).
- `authenticate-oidc` and `authenticate-cognito` work only on HTTPS listeners. The OIDC client secret is part of the
  listener rule's action, so a rule Terraform creates puts the secret in Terraform state. `authenticate-cognito`
  takes a user pool, client and domain, no secret in the rule, but the app client must have a client secret: AWS refuses
  the rule otherwise ("InvalidLoadBalancerAction: The user pool client must have a client secret", ALB-b run 1). The
  client is the operator's, so the stack cannot check it; the docs and the `cognito.clientId` description say so.
- The ALB does not forward its session cookie (`AWSELBAuthSessionCookie-*`) to the target; only `AWSALBAuthNonce`
  arrived (ALB-b run 1). Nothing in Errtraq depends on the cookie.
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
- The built UI's largest file is about 330 KB today, under the response limit even base64-encoded.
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
    auth: {                                   // omitted: errtraq creates no rule (A-1)
      cognito: { userPoolArn: variable("pool_arn"), clientId: variable("pool_client"), domain: "auth.example.com" },
      // or: oidc: { issuer, authorizationEndpoint, tokenEndpoint, userInfoEndpoint, clientId,
      //            clientSecret: variable("alb_oidc_client_secret") }  // sensitive variable only (A-2)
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
- With `auth`: `aws_lb_listener_rule` with a `host_header` condition, an `authenticate-cognito` or `authenticate-oidc` action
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
- Proxy-mode UI: on a 401 the UI makes one top-level navigation to the current URL plus a `_errtraq_renew` parameter
  (not `location.reload()`), which re-enters the ALB's login; several calls failing together start one navigation, and
  the error appears only when the guard (once a minute) refuses (ALB-a3; `packages/ui/src/auth/proxy.ts`).

## 4. Decisions (owner, 2026-12-01)

- **A-1 Sign-in at the ALB: "Also authenticate-oidc".** Three modes: `auth.cognito` (an `authenticate-cognito` rule, no
  secret), `auth.oidc` (an `authenticate-oidc` rule) and no `auth` (no rule; the operator's own rule forwards to the
  target group Errtraq outputs). API role only.
- **A-2 OIDC client secret: in Terraform state, by the owner's choice.** This is an explicit exception to the AWS rule
  that secrets stay out of state. Limits that keep it narrow: `clientSecret` accepts only a `variable()` of a
  `sensitive: true` string (a literal in the stack file is a validation error); the docs say the secret is then in
  state and that the state backend must be protected accordingly, and point to the no-rule mode for operators who want
  it out of state.
- **A-3 The API's function URL: kept for JWT clients** (sentry-cli, CI, scripts; no 1 MB limit), optionally closed with
  `urlAuth: "AWS_IAM"`.
- **A-4 Multi-value headers: on.**
- **A-5 Large responses: guard and document.** A logged 502 with a clear body for a response over the ALB envelope; the
  docs list the views that can hit it; a presigned S3 redirect is a later slice if needed.

## 5. Slices

1. **ALB-a (offline):** stack schema and validation (`alb` needs `api` in `http` and in its own function; `host`
   required; priority 1 to 50000; derived `proxyAuth` unless given; the OIDC secret only as a sensitive variable), the
   module, generated root wiring, the
   response-size guard and UI-file limit, ALB event fixtures through the real handler (single and multi-value headers,
   base64 bodies, the signed assertion verified by the preset with a test key), `terraform validate`, module mutation
   tests, docs (`aws/` page section, `auth/web-ui` pairing row), the example `stacks/aws-dynamodb-alb-ui.ts`.
2. **ALB-b (real account, owner-run or with per-step approval):** an existing HTTPS listener, certificate and domain,
   and a Cognito user pool or an OIDC client, all supplied by the owner; apply the example; check sign-in in a browser, the assertion
   (headers reach the Lambda; `exp` in the payload or the header; `signer`), sentry-cli through the function URL, the
   1 MB guard; tear down. Costs the ALB's hourly charge and capacity units while it runs.

Emulation: no ELBv2 emulator is assumed; ALB-a proves the event and assertion handling with fixtures, and only ALB-b
proves the ALB itself.

## 6. ALB-a2 (2026-12-01, offline): fixes the run plan found, the forward-only mode, the capture target

Owner decision: "Fix both first" (the two findings of `ALB_B_RUN_PLAN.md` section 11 and 5.10), and the run captures the
real ALB event with the plan's temporary capture function. Later the same day the owner asked: "Support a scenario
where the stack adds a new rule to the user-brought ALB listener" (the forward-only mode below).

- **Replay through the function URL.** The signed proxy assertion is trusted only on requests that came through the load
  balancer. `createApiApp` takes `proxyTrusted(env)`, called with the Hono bindings (`c.env`) of the request;
  `createAuthenticator`'s `authenticate(request, { proxyTrusted })` skips the configured proxy source (signed or
  unsigned) when it is `false`, and the default is trusted (other platforms are unchanged). The AWS Lambda platform sets
  it, only when the proxy is the `aws-alb` preset, to "the event's `requestContext` has an own `elb` property": the
  Hono Lambda adapter binds the event as `env.event`, and AWS builds the request context, so no header, query value or
  body field of a client can set it. **Chosen: ignore, not refuse.** The header is never read on a function URL
  request, so it can neither authenticate nor make a JWT client fail, and the request falls through to the Bearer JWT
  (sentry-cli keeps working; with no JWT it is a 401 like any unauthenticated request). Refusing with a 401 whenever the
  header is present would let anyone who can reach the URL break a JWT client behind a proxy that adds the header and
  adds nothing in return. Not changed in this slice, with the reason: Cloud Run with IAP (IAP is enforced before the
  service and only the IAP agent holds `run.invoker`, so there is no unauthenticated address); Cloudflare Access (the
  Workers module turns `workers.dev` off unless `workersDevSubdomain` is named and a Worker has no route without an
  entry, so Access covers the hostnames the operator binds; a second route not covered by Access would accept a
  replayed Access JWT until it expires, TODO filed).
- **Session expiry in proxy mode.** With `auth` the module creates two rules for the host sharing one session cookie:
  `/api/0/*` with `on_unauthenticated_request = "deny"` at `priority` (a 401 for an XHR without a session) and the
  catch-all with `authenticate` at `priority + 1`. `priority` is validated 1 to 49999 (module and stack) so both fit
  1 to 50000, and both must be free on the listener. The proxy-mode UI client also treats a network error or an opaque
  redirect (`redirect: "manual"`) on an API call as a 401: one reload, then the existing error state. Resource
  addresses are now `aws_lb_listener_rule.api["api_calls"]` and `["catch_all"]` (no deployment existed).
- **Forward-only mode (owner request).** `alb.auth: "none"`: the stack adds ONE rule for the host at `priority`
  (`api["forward"]`) whose only action is a `forward`; the HTTPS precondition stays (JWTs travel in `Authorization`).
  No assertion exists, so `proxyAuth` is not derived and an explicit `proxyAuth` is refused with a clear message, and
  `issuers` or `oidc` is required; the UI is built in token mode. Omitting `auth` keeps the no-rule mode. The module
  takes `forward_only` (exclusive with `auth`). The replay fix still applies.
- **Capture target** for ALB-b: `scripts/aws-verify/alb-capture/` (see `ALB_B_RUN_PLAN.md` sections 1.6 and 3): a
  default-deny redactor that emits derived facts only (never the assertion), `/__capture/size?bytes=N`, a hand-written
  Terraform root with a temporary rule below Errtraq's priority number, and `check-clean.mjs`, with unit tests on hostile
  inputs; nothing in it runs in the default gate except those pure tests.

