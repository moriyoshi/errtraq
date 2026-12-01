# ALB-b: real-account run plan

Status: plan only (updated by ALB-a2, 2026-12-01: the two-rule layout, the function-URL replay fix, the forward-only
variant and the capture target are built offline; updated 2026-12-01 with the owner's answers: the run creates its own
disposable ALB with the provisional scaffold `scripts/aws-verify/alb-provisional/`, section 12). Nothing here has been run against AWS. The owner reviews and approves every resource-creating
operation, Terraform plan and apply, change to a listener, and destroy. Agents prepare and review; they do not
touch the cloud, use credentials, or run a plan or apply against a real provider. A successful offline test is not a
run result: record results (and inconclusive checks) in a later JOURNAL entry.

Source documents: `ALB_EXPOSURE_DESIGN.md` (decisions A-1 to A-5, slice ALB-b), the TODO item "ALB exposure ALB-b",
the JOURNAL entry "ALB-a", `docs/content/docs/aws/alb.mdx`, `stacks/aws-dynamodb-alb-ui.ts` and the `alb`, `alb-oidc`,
`alb-no-rule` and `alb-forward` roots of `scripts/infra-roots.mjs`. Style and lessons follow `M3H_RUN3_PLAN.md` and
`G8_RUN3_PLAN.md`.

## 1. Scope, time and prerequisites

### 1.1 What the run proves

ALB-a proved event and assertion handling with documentation-shaped fixtures only. ALB-b proves what only a real
Application Load Balancer can: the headers a Lambda target receives (names, casing, shape), the assertion's `exp` and
`signer`, the listener rule and permission on a real account, browser sign-in end to end, session expiry with the UI
open, the 1 MB behaviour, and `sentry-cli` through the function URL. The checks are the seven items of the TODO entry,
plus the variants the owner chose: Cognito (core), `alb-oidc` (5.12), forward-only (5.13) and the function URL with `urlAuth: "AWS_IAM"` (5.9). The `alb-no-rule` variant (5.11) was not requested.

### 1.2 What the owner supplies

Only these (the provisional scaffold, `scripts/aws-verify/alb-provisional/`, supplies everything else: the load
balancer, its HTTPS listener, the certificate, the host name, the Cognito pool, domain, both app clients and the
OIDC endpoints; its README has the apply order):

- The **AWS profile** and **region** of the run (a disposable account if the owner has a choice), scoped to create the
  scaffold (ELBv2, EC2 security group and read of the default VPC, ACM, Cognito) and the errtraq resources (Lambda, IAM
  roles, SQS, S3, DynamoDB, CloudWatch Logs, the target group, permission and listener rules). Same reauthentication
  discipline as the earlier AWS runs (section 1.5).
- The **operator CIDR**: the address the **browser** reaches the load balancer from, as a /32 for the scaffold's security
  group (443 only; there is no default and nothing is open to the world). The browser's egress address may differ from
  the operator machine's (run 1: it did, and a second /32 had to be added): open `https://checkip.amazonaws.com` in the
  browser that will sign in, and add the operator machine's address too if `curl` is used.
- The **stop time** and the **spending ceiling** (section 1.5).

Nothing else is needed from the owner: the scaffold's certificate is self-signed for the load balancer's DNS name (the
run host `$ALB_HOST`), so no domain, DNS record or existing certificate is required; the browser shows a warning to
accept and `curl` uses `-k` for the ALB host. Optionally the owner may pass a Route53 zone and host for a DNS-validated
certificate instead. The Cognito test user is created by the operator with the CLI after the scaffold apply (scaffold
README); the Cognito variant uses app client 1 (it has a secret: the ALB refuses `authenticate-cognito` for a client without one), the OIDC variant app client 2 (Cognito as a generic OIDC provider), so no external IdP
is involved.

### 1.3 What errtraq creates

The `aws-dynamodb-alb-ui` stack with the shared-queue DynamoDB, SQS and S3 pieces of the example, and in addition
(the module `infra/modules/aws/alb-lambda-target`): a Lambda target group (multi-value headers on), the
`elasticloadbalancing.amazonaws.com` invoke permission scoped to that target group, the attachment, and with `auth`
**two listener rules** (ALB-a2) on the scaffold's listener (host-header condition, `authenticate-cognito` at order 1, forward at
order 2). Without `auth` (no-rule variant) there is no rule.

The run also creates, outside errtraq, two more Terraform roots, each with its own state: the **provisional scaffold**
(`scripts/aws-verify/alb-provisional/`: the disposable ALB, its security group, the HTTPS listener whose default action
is a fixed 404, the self-signed certificate imported into ACM, a Cognito user pool with a hosted-UI domain and two app
clients), applied first and destroyed last; and a **capture target** (section 3): one small Lambda, one target group,
one Lambda permission and one extra listener rule on the scaffold's listener, created only after the owner approves it
and destroyed before the errtraq stack. errtraq itself still creates no load balancer, listener, certificate or
VPC.

### 1.4 Isolation

Choose and export run values in the operator's shell, never in this tracked plan: `$AWS_PROFILE`, `$AWS_REGION`,
`$ALB_STACK` (run-specific stack name, lower-case, at most 20 characters, starting with a letter and beginning with a
prefix the owner recognizes, for example `albb` plus a short random suffix; the target group name derives from it, 32
characters at most, and the session cookie is named `errtraq-$ALB_STACK`; it is also the scaffold's `run_tag`),
`$RUN_DIR` (`.agents-workspace/tmp/albb/`, git-ignored; sub-directories `scaffold/`, `stack/`, `root/`, `echo/`,
`captures/`, `logs/`; keep run logs, plan files (`tfplan`, `plan.json`) and notes **beside** `root/`, never inside it:
`errtraq infra generate` refuses an output directory that holds files it does not own), `$ALB_PRIORITY`, `$ECHO_PRIORITY`, `$GRANT_SUB` and `$INGEST_HOST` (optional custom ingest
origin). The scaffold provides `$ALB_LISTENER_ARN`, `$ALB_ARN`, `$ALB_HOST`, `$POOL_ARN`, `$POOL_CLIENT_ID`,
`$POOL_DOMAIN` (the hosted-UI prefix), and for the OIDC variant `$OIDC_ISSUER`, `$OIDC_AUTH_ENDPOINT`,
`$OIDC_TOKEN_ENDPOINT`, `$OIDC_USERINFO_ENDPOINT` and `$OIDC_CLIENT_ID`, through `run.env` written from `terraform
output` (scaffold README; mode 0600, never committed); `TF_VAR_alb_oidc_client_secret` is read from the scaffold's
sensitive output into the shell only, never into `run.env`. Do not echo any of them into the plan, logs or the
repository. Protect state, plan JSON and cookie files at mode 0600 (use `umask 077`).

- **State**: a separate directory per Terraform root under `$RUN_DIR` (`scaffold/`, `root/` for errtraq, `echo/` for
  the capture target), local backend, never `infra/generated/` shared with other runs. Back up state files before any
  destroy. The scaffold's state holds the self-signed certificate's private key and both app clients' secrets: disposable,
  but treated as secret.
- **Rule priority**: the scaffold's listener serves nothing but the run (its default action is a fixed 404 and it has no
  other rule), so priority collisions with other users' rules cannot occur. Suggested values: `$ECHO_PRIORITY=10`
  (lower than errtraq's, so the capture rule is evaluated first) and `$ALB_PRIORITY=100` (errtraq takes it and +1).
  The saved-rules diff stays as a control: before the errtraq apply the owner saves
  `aws elbv2 describe-rules --listener-arn "$ALB_LISTENER_ARN"` to `$RUN_DIR/listener-rules-before.json` (mode 0600;
  expect only the default rule) and diffs after each apply and destroy; any difference other than the run's own rules
  is a finding to stop on. **errtraq never modifies, reorders or deletes an existing rule.**
- **Host and path scope**: the errtraq rules match only `$ALB_HOST`. The capture rule matches `$ALB_HOST` AND the path
  `/__capture/*` and is the only way to reach the capture function. The host is the scaffold's own load balancer, so no
  other user's traffic is involved.
- **Source address**: the scaffold's security group admits only the operator CIDR on 443; the function URLs of the
  stack stay public as designed (the replay and forgery checks of 5.10 depend on that).
- **Names**: every resource carries the tag `albb-run = $ALB_STACK` (the scaffold sets it as a default tag; add it to
  the errtraq run copy's `tags`; the capture root's provider tags it likewise when the run copy passes it) plus
  `app = errtraq`, so the inventory in section 8 can list by tag.

### 1.5 Time, cost and stop time

Budget **3 to 4 hours** hands-on, plus buffer for DNS or certificate delays: apply is minutes (no RDS, no NAT,
no VPC); the browser, capture and sizing checks are the bulk. The 15-minute login window and a deliberate session
expiry (check 5.7) need waiting time; plan about an hour for those.

What the run adds to the owner's bill (scaffold README, rates read 2026-12-01 from the AWS pricing pages, to be
confirmed at run time): the **ALB itself**, USD 0.0225 per ALB-hour (partial hours billed as full hours) plus USD 0.008
per LCU-hour (one LCU is 25 new connections per second, 3,000 active connections per minute, 1 GB per hour of processed
bytes, 0.4 GB for Lambda targets, or 1,000 rule evaluations per second, whichever is highest), so a 4 hour run is
about USD 0.10 for the hour charge plus a few cents of LCUs, and the ALB bills for every hour until the scaffold is
destroyed; its public IPv4 addresses (check at run time, cents per hour); Cognito (free at this size under the 10,000
monthly-active-user free tier); the imported certificate (check at run time); the Lambda target groups and Lambda
invocations (negligible), DynamoDB on-demand, SQS and S3 requests (cents), CloudWatch Logs for the five or so
functions (small), and the Lambda execution cost of the 1 MB-response probes. Estimate with current regional prices
at execution time and state the figure in the owner's approval. **A budget alert is not a spending cap**; set it
anyway.

Before the first apply the owner records an **agreed stop time** (wall clock plus time zone) in `$RUN_DIR/STOP` and
sets a calendar reminder. After it, stop creating anything and go to section 8. Lessons from earlier runs apply:

- **Keep the operator machine awake** for the whole run (for example `caffeinate -dimsu` in a separate terminal). In
  G8 run 3 the machine slept twice, the session suspended and both stacks stayed up about 20 hours past the stop time.
  The scaffold's load balancer is the one resource that bills while idle, and the rest of the stack bills too;
  nothing is shared with the owner's other infrastructure, so a leftover is a cost issue, not a traffic one.
- **Reauthentication**: SSO or scoped credentials expired mid-destroy in M3h run 3 (Terraform failed to refresh while
  cached CLI credentials still worked) and twice in G8 run 3. Check `aws sts get-caller-identity` (output not
  printed to logs) before every long wait and before destroy; reauthenticate the same profile rather than
  falling back to another one.
- In zsh write `${var}:` before a colon-prefixed word.

### 1.6 Pre-run build (offline, needs the owner's go-ahead; no AWS access)

Status (ALB-a2, 2026-12-01): items 1 and 2 are built (`scripts/aws-verify/alb-capture/`: `lambda/` with `index.mjs`,
`redact.mjs` and `patterns.mjs`; `terraform/`, a hand-written root validated offline; `check-clean.mjs`; unit tests in
`redact.test.mjs` and `check-clean.test.mjs`, run by `pnpm test`). Item 0 (2026-12-01) is the provisional scaffold `scripts/aws-verify/alb-provisional/` (hand-written root, README,
`.gitignore`, validated offline, nothing applied). Items 3 to 5 stay run-time work. The capture root
takes `region`, `name`, `listener_arn`, `host`, `priority`, `errtraq_priority`, `cognito` and `expected_signer`; its
rule must have a priority lower than errtraq's API rule (`alb.priority`), which a precondition enforces. Use:
`node scripts/aws-verify/alb-capture/check-clean.mjs [--secret-file PATH]... [--env NAME]... FILE...`.

1. **The capture target** (section 3): `scripts/aws-verify/alb-capture/` with the Lambda source (plain Node, no
   dependencies), a Terraform root for it, and a unit test that feeds the redactor the ALB-a fixtures
   (`alb-fixtures.ts`, `aws-event-fixtures.ts`) plus deliberately hostile values (cookies, a JWT, an account id, an
   email, a private address) and asserts none survives.
2. **A scrub checker** `scripts/aws-verify/alb-capture/check-clean.mjs`: scans a candidate capture file against the
   deny patterns of section 3.4 and exits non-zero on any hit.
3. **Stack copy** `$RUN_DIR/stack/stack.ts` derived from `stacks/aws-dynamodb-alb-ui.ts` (git-ignored), with real
   values from the shell via variables (never literals), the grant `value` taken from `$GRANT_SUB` after the first
   sign-in (section 5.2), and `logLevel: "debug"` on the platform so the guard's error and the handler's request
   lines reach CloudWatch. Confirm the platform accepts `logLevel`; if not, leave the default level and rely on the
   guard's `error` log.
4. **The UI**: `VITE_ERRTRAQ_AUTH=proxy pnpm --filter @moriyoshi/errtraq-ui build` at a recorded clean commit; the
   same commit for the CLI build (`errtraq build --stack ...`) so the bundles and the UI correspond.
5. **Probe helper** `$RUN_DIR/probe.sh` for `curl` sizing and repeated-header requests (section 5), reading the
   session cookie from a file with mode 0600 that is never printed.

Nothing in this list needs the cloud. Code gaps found while preparing this plan are in section 11.

## 2. Approval points

The owner approves each of these separately and in this order. The agent running the commands shows the exact input
(plan summary, resource list, command) first and waits.

| # | Approval | What the owner reviews |
| --- | --- | --- |
| A0 | **Scaffold plan and apply** (its own point, before anything of errtraq) | Section 4.0: the disposable ALB, security group (operator CIDR only), listener with fixed 404, certificate, Cognito pool and clients; cost estimate; stop time |
| A1 | Run values | Priorities, listener rule list saved (only the default rule), stop time, cost estimate |
| A2 | Credentials and region | Which profile and region; no production account if the owner has a choice (asked before A0) |
| A3 | `terraform plan` of the errtraq stack | Full plan. See section 4.2: it must contain exactly two `aws_lb_listener_rule` creates (the API rule and the catch-all, ALB-a2) and no update or delete of any listener-attached resource it does not own |
| A4 | **Listener rule creation (errtraq)** | Called out on its own, although the listener is the scaffold's. The owner reads both rules' host, priorities (`alb.priority` and `alb.priority + 1`, both free), actions (authenticate-cognito then forward), the API rule's path `/api/0/*` and `deny`, the shared session cookie name and cookie timeout, then approves the exact saved plan |
| A5 | `terraform apply` of the saved errtraq plan | Exactly the reviewed plan file; re-plan and re-approve after any change or drift |
| A6 | Capture target plan and apply | A third listener rule on the scaffold's listener (path `/__capture/*`), a Lambda, a target group; the Lambda source reviewed by the owner (it must log only redacted data) |
| A7 | Each manual check that changes anything and each variant switch (section 4.5) | Temporary session-cookie handling, session invalidation (5.7), `urlAuth: "AWS_IAM"` (5.9), the forward-only variant (5.13), large test uploads |
| A8 | `alb-oidc` variant: plan and apply | Section 5.12: secret as sensitive variable from the scaffold's app client 2, state protection |
| A9 | Destroy | Newly generated destroy plans for the echo root, the errtraq root and the scaffold, in that order; the listener rule list after the first two |

There is no approval for committing captures: they are not committed (section 3.4). (A10 of the earlier plan was dropped.)

If a plan differs from what is described here, stop and report; do not apply.

## 3. Capturing the real ALB event safely

### 3.1 What exists, and the mechanism chosen

The earlier AWS runs captured real events (SQS, function URL, EventBridge) with throwaway probe functions in the run
workspace, scrubbed them by hand (account id `123456789012`, region `us-east-1`, hosts to example, source IPs
`203.0.113.10`, user agents and ids to placeholders) and kept them in `packages/platforms/aws-lambda/src/fixtures/captured/`
(see its `README.md`); `aws-captures.test.ts` compares the builders in `aws-event-fixtures.ts` against them. There is
**no capture hook in the errtraq handler**: `handler.ts` passes any `requestContext` event to Hono and never logs the
event (a deliberate property, since a raw ALB event holds the session assertion and cookies).

Chosen mechanism: a **separate capture target**, not a change to the handler. A tiny Lambda (`$ALB_STACK-capture`)
behind its own target group (multi-value headers **on**, same as errtraq's) and its own listener rule, matching
`$ALB_HOST` and `/__capture/*` with the **same** `authenticate-cognito` action and session cookie name
(`errtraq-$ALB_STACK`) as the errtraq rule, forwarding to the capture target group. The same sign-in therefore serves
both, and the capture Lambda receives exactly the event the ALB would send errtraq's API function. Rules:

- The capture function **redacts inside the function before anything is logged or returned**, so the raw event never
  reaches CloudWatch Logs, the response, the operator's terminal or disk. It has no environment secrets, no VPC, no
  IAM beyond log writing, a 10 second timeout and, optionally, a reserved concurrency (the `reserved_concurrent_executions` variable, default unreserved: run 1 showed an account with a low Lambda concurrency limit refuses any reservation).
- It returns the redacted structure as the response body (`application/json`), and the operator saves that response to
  `$RUN_DIR/captures/` with `curl`. Nothing else writes to disk.
- Its log retention is 1 day.

Why not a handler hook: a hook in `core`-adjacent code would be a permanent path to log cookies and assertions, would
need the same redactor in production code, and the "no silent secret leaks" rule of the repository applies. A
temporary Lambda in the run workspace carries no such risk, matches how the earlier captures were taken, and can be
destroyed with the run.

The capture function also provides the size probe of check 5.8 (`/__capture/size?bytes=N`).

### 3.2 What the redactor keeps and what it replaces

The redactor operates on the event as parsed JSON and emits a structure that **keeps all key names exactly as
received (including casing and key order)**, the array shape of every multi-value field, and the lengths of every
replaced string, so the shape can be compared with `albEvent` in `aws-event-fixtures.ts`.

| Part of the event | Output |
| --- | --- |
| `requestContext.elb.targetGroupArn` | `arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/example/0000000000000000` (shape checked first: it must match the ARN pattern) |
| `httpMethod`, `path`, `isBase64Encoded` | kept (the path is the operator's own probe path) |
| `queryStringParameters`, `multiValueQueryStringParameters` | keys kept; values kept only for the keys `probe*` the operator sends (to see URL-encoding as received), else `<redacted:n>` |
| `headers` and `multiValueHeaders` | key names kept as received. Values kept only for an allowlist: `host` (replaced by `example.com`), `x-forwarded-proto`, `x-forwarded-port`, `content-type`, `content-length`, `accept` and `probe*` test headers sent by the operator. `x-forwarded-for` becomes `203.0.113.10`; `x-amzn-trace-id` becomes `Root=1-00000000-000000000000000000000000`; `user-agent` becomes `example-agent`; every other value becomes `<redacted:n>` (n = length) |
| `cookie` headers | cookie **names kept** (so the sharded `AWSELBAuthSessionCookie-0`, `-1` form is observable), values `<redacted:n>`; the count and order of the array elements kept |
| `x-amzn-oidc-data` | never emitted. Instead, a derived record: whether present, the key it arrived under, the segment count (3 expected), the decoded **header** key names with `alg` and `typ` values, `kid` replaced by `<kid:n>`, `signer` replaced by the boolean `matchesLoadBalancerArn` (compared against the environment value `EXPECTED_SIGNER`, set from the load balancer ARN read from the listener, see 5.4), `iss`/`client` replaced by their shape (`https` URL or not); the decoded **payload** claim names and, for `exp`, only: present, an integer, and `lifetimeSeconds` = `exp` minus the event time; for `iat` if present the same; every other claim value replaced by its type and length; the signature segment length |
| `x-amzn-oidc-accesstoken`, `x-amzn-oidc-identity` | presence, header key as received, length; for identity, a boolean whether it equals the payload `sub` |
| `body` | `isBase64Encoded`, length only |
| `requestContext` other fields | kept if they carry no account data (it holds only `elb.targetGroupArn`) |
| Anything unknown | **default-deny**: an unknown top-level key or header gets its value replaced, the key is kept, so a new field is visible without leaking |

The redactor runs on the parsed event; it fails closed (any exception returns `{"error":"redaction_failed"}` and logs
the exception **class only**).

### 3.3 Why the assertion is derived, not copied

A real assertion is a signed token naming the user (email, sub) and the load balancer; it is bearer-grade for the
life of the session within the key's validity, and its payload is personal data. The facts the TODO asks for (name
and case of the header, presence and numeric type of `exp`, header `signer` equal to the load balancer ARN, header
key set, `kid`/`iss`/`client` shape) are all observable without storing the token. The one thing a derived record cannot
show is the signature verifying against the regional key endpoint; check 5.4 does that **on the operator's machine,
in memory**, using a throwaway script that reads the token from a pipe, never prints or saves it.

### 3.4 Scrub checks before anything enters the repository

Run `scripts/aws-verify/alb-capture/check-clean.mjs` on every capture file and on every excerpt that goes into a JOURNAL note; it must report zero hits for:

- JWT shapes (`eyJ`, or three base64url segments joined by dots);
- `arn:` strings other than the placeholder target group ARN above, and any 12-digit run;
- the substrings `amazonaws.com`, `cognito`, `elb.`, the values of `$ALB_HOST`, `$POOL_DOMAIN`, `$AWS_REGION`
  (the checker reads these from the environment and never prints them), and every `$ALB_*`, `$POOL_*` value;
- `@` (an email), any IPv4 address other than `203.0.113.10`, any IPv6 address, any `AWSELBAuthSessionCookie*=` with a
  non-placeholder value, `Bearer `, `x-amzn-oidc-*` values;
- the run's cookie file content and user sub (substring match against the secret files, hashed comparison not
  required: the checker reads them locally).

Decision (owner, 2026-12-01): the redacted captures **stay in the run directory** (`$RUN_DIR/captures/`) and are
never committed. The durable findings (header names and casing, shape, `exp` place and lifetime, signer form,
encodings) go into the JOURNAL entry of section 10 as prose and small structural tables, written from the captures
and read by the owner; the captures are deleted after the JOURNAL notes are written. Fixture files under
`packages/platforms/aws-lambda/src/fixtures/captured/` and an ALB parity case in `aws-captures.test.ts` are a
possible later follow-up from the JOURNAL notes, not part of this run. The scrub checker stays the gate: nothing
leaves the capture function's output into a file, a note or a JOURNAL entry unless `check-clean.mjs` reports zero hits
on it, and the capture function's raw output is never saved at all.

### 3.5 Anything captured that cannot be redacted

If a check needs a field the redactor does not know how to keep (a new header the ALB adds), keep only its name
and length; add a rule to the redactor and re-run. Never loosen the checker.

## 4. Setup

### 4.0 The scaffold (A0, its own approval point)

Before anything of errtraq exists, the owner applies `scripts/aws-verify/alb-provisional/` from a copy in
`$RUN_DIR/scaffold` with its own state (README: commands, variables, cost). The plan must show only: the load balancer,
its security group and the ingress rules of the operator CIDR (443 only), the listener (HTTPS, default action fixed
404), the self-signed key, certificate and its ACM import, the Cognito pool, domain and the two app clients, with data
reads of the default VPC and subnets; the tag `albb-run = $ALB_STACK` everywhere it is supported. The owner then
creates the test user with the CLI (README), writes `run.env` from `terraform output`, and checks in the browser that
`https://$ALB_HOST/` answers the fixed 404 (after accepting the certificate warning). Only then the run values (A1) and
the saved rule list (only the default rule) follow.

### 4.1 Run order summary

| Order | Step | Pass criterion |
| --- | --- | --- |
| 1 | AWS profile, region, operator CIDR, stop time, spending ceiling (A2, A1) | Recorded in `$RUN_DIR` |
| 2 | **Scaffold plan and apply** (A0), test user, `run.env` | Applied; the listener answers the fixed 404; rules list saved (default only) |
| 3 | Build UI (proxy mode), build stack, generate root, init, **plan** (A3, A4) | Section 4.2 plan review passes |
| 4 | Apply errtraq stack, repeat plan empty (A5) | Applied; second plan exit 0 |
| 5 | Capture target plan and apply (A6) | Applied |
| 6 | First browser sign-in; get `$GRANT_SUB` from the capture record (5.2); regrant | Browser reaches `/__capture/headers` after the Cognito login |
| 7 | **Variant 1, Cognito (core)**: checks 5.1 to 5.8 and 5.10, plus the JWT client of 5.6 | Each pass criterion |
| 8 | **Variant 2, function URL `urlAuth: "AWS_IAM"`** (A7): check 5.9 | As stated; revert and re-plan empty |
| 9 | **Variant 3, `alb-oidc`** (A8): destroy the capture root first, re-apply with the OIDC `alb` setting, check 5.12 | As stated |
| 10 | **Variant 4, forward-only** (A7): re-apply with `alb.auth: "none"` and the token-mode UI, check 5.13 | As stated |
| 11 | Capture destroy (if still up), errtraq destroy, scaffold destroy, inventory (A9) | Section 8 |

### 4.5 Variants: one errtraq root, re-applied

All four variants are **re-applies of the same errtraq root** (the run copy of the stack, edited in place and
re-planned), not separate roots. Why this is cheaper and safer:

- Only one host exists (the scaffold's load balancer name), and a second root would put a second set of rules on the
  same host and priorities, so two roots cannot run side by side; sequential variants of one root can.
- A re-apply changes the listener rules in place (the target group, function, tables, queue and bucket stay), so it is
  minutes and cents rather than a second full stack, a second target group and a second set of CloudWatch groups.
- One state to protect and one destroy plan; the secret of the OIDC variant enters only that one state, and only from
  step 9.
- A change of `alb.auth` replaces the rules (create and destroy at the same priorities); the plan of each re-apply is
  reviewed like A3/A4 and must show only the rule, the API function's environment (`ERRTRAQ_AUTH_CONFIG`) and, for
  step 8, the function URL's auth type.

Order and reasons:

1. **Cognito** (the stack as planned, `alb.auth.cognito` with the scaffold's `$POOL_*` and client 1). Everything else
   depends on this and its checks need the open function URL (5.6, 5.10), so it comes first with the capture rule up.
2. **`urlAuth: "AWS_IAM"`** next, on the Cognito configuration (`settings: { api: { urlAuth: "AWS_IAM" } }`): it changes
   only the function URL, needs the capture rule for the ALB-path half, and must come after 5.6 and 5.10 which need the
   open URL. Revert it before the next variant.
3. **OIDC** next: destroy the capture root first (its rule signs in with `authenticate-cognito` under the same
   session cookie name, which would conflict with the OIDC rule), then replace the Cognito rule action with
   `authenticate-oidc` using the scaffold's **app client 2** (`$OIDC_*`, `TF_VAR_alb_oidc_client_secret`). The UI stays
   in proxy mode, so no UI rebuild is needed between steps 1 to 3. The assertion's `iss` and `client` shape for OIDC are
   read from the stack side only if the owner asks for an OIDC-capable capture root (a follow-up; mark NOT RUN
   otherwise); the check that matters, browser sign-in end to end, uses the UI.
4. **Forward-only** (`alb.auth: "none"`, `issuers`, no `proxyAuth`) last: it needs the **token-mode UI** (a rebuild and
   a function update), which is why it follows the proxy-mode variants; it removes the sign-in rules and ends with one
   plain forward rule.

The `alb-no-rule` variant (5.11) was not requested; it stays optional and would be a fifth re-apply (a hand rule).

### 4.2 Plan review (A3, A4)

Generate and plan from the run copy of the stack:

```sh
node packages/cli/dist/bin.js infra generate --stack "$RUN_DIR/stack/stack.ts" --out "$RUN_DIR/root"
cd "$RUN_DIR/root" && terraform init && terraform plan -out=tfplan
terraform show -json tfplan > ../plan.json
```

(The `--out` and flags follow the earlier runs' commands; check `errtraq infra generate --help`.) The run copy of the
stack sets `protection: "disposable"` **before the first apply** (as the G8 plans did). Run 1 kept the default
`"production"`, so the teardown was blocked by `prevent_destroy` on the store's production metadata item and by table
deletion protection, and needed `terraform state rm` plus an extra apply; flipping a production table to disposable
later is also refused by errtraq's conditional write on the metadata item. The `plan.json` and `tfplan` above are
written next to `root/`, not into it. Run every `terraform apply` one at a time, never two in parallel (the scaffold,
errtraq and capture roots share the listener and its rule priorities). Review privately:

- `aws_lb_listener_rule.api["api_calls"]` and `aws_lb_listener_rule.api["catch_all"]` are the **only** rules created
  (two, ALB-a2); no `aws_lb_listener` resource in the plan;
  no resource of type `aws_lb`, `aws_lb_listener_certificate` or `aws_acm_*` anywhere; the plan reads the listener
  through `data.aws_lb_listener` only.
- Both have the host condition `$ALB_HOST`, action 1 `authenticate-cognito` (`scope = "openid"`, the same session
  cookie named `errtraq-$ALB_STACK`) and action 2 `forward` to the run's target group. `api_calls` has priority
  `$ALB_PRIORITY`, an extra `path_pattern` condition `/api/0/*` and `on_unauthenticated_request = "deny"`;
  `catch_all` has priority `$ALB_PRIORITY + 1`, only the host condition and `on_unauthenticated_request =
  "authenticate"`. Both priorities were free on the listener before the plan (saved rule list).
- The target group has `target_type = "lambda"` and `lambda_multi_value_headers_enabled = true`; the permission's
  principal is `elasticloadbalancing.amazonaws.com` and its `source_arn` is that target group's ARN (not the load
  balancer's and not `*`).
- Only the API function sits behind the target group; ingest keeps its function URL.
- `ERRTRAQ_AUTH_CONFIG` shows `preset aws-alb` and a `signer` that equals the load balancer ARN (visible only after
  apply, since it comes from a data source; check 5.4).
- No plaintext secret in the plan JSON (the Cognito variant has none; grep the JSON for the pool client id value
  only to confirm it is not a secret, and for `client_secret`, which must be absent).
- No unrelated resources, wildcard IAM or public invokers beyond the function URLs the stack declares.

Stop on any unexplained difference; do not edit and retry ad hoc: obtain approval for a concrete change and a fresh
plan.

### 4.3 Apply (A5)

`terraform apply tfplan`, timed; then `terraform plan -detailed-exitcode` must exit 0. Export
`terraform output -json > $RUN_DIR/outputs.json` (mode 0600). The `alb_api_url`, `alb_target_group_arn` and
`alb_load_balancer_arn` outputs are used by the checks. Read the listener's rules again and diff against
`listener-rules-before.json`: the only changes are the two new rules (the default rule is the scaffold's fixed 404).

Bootstrap the stack through the CLI as in earlier AWS runs (`errtraq bootstrap --remote`, see the AWS bootstrap
page), with the organization and project slugs in `$ERRTRAQ_ORG` and `$ERRTRAQ_PROJECT`. Generate the errtraq
JWT key (`errtraq keys generate`) for the function-URL client of check 5.9; add its issuer to the stack's
`issuers` in the run copy before the first apply if it is not already there, so it is not a second apply.

### 4.4 Capture target (A6)

Create it from `scripts/aws-verify/alb-capture/` into `$RUN_DIR/echo/`, with its own state, on the scaffold's listener (`$ALB_LISTENER_ARN`; the capture root's `cognito` variable takes `$POOL_ARN`, `$POOL_CLIENT_ID` (client 1, which has a secret: the ALB refuses `authenticate-cognito` for a client without one) and `$POOL_DOMAIN`; its `name` variable is the **errtraq stack name** `$ALB_STACK` (the root appends `-capture` itself, so the session cookie `errtraq-$ALB_STACK` is shared with the errtraq rules); leave `reserved_concurrent_executions` at its default, unreserved, unless the account allows a reservation; add the tag `albb-run` to its provider's default tags in the run copy). Its rule has priority
`$ECHO_PRIORITY` (lower than `$ALB_PRIORITY`), conditions `host_header = $ALB_HOST` and `path_pattern = /__capture/*`,
and the same `authenticate-cognito` block as the errtraq rule. Review as in 4.2: exactly one new rule (priority below `$ALB_PRIORITY`), a lambda
target group with multi-value headers on, a permission scoped to the target group, a function with a 1 day log
retention. After apply, re-read the listener's rules and diff against `listener-rules-before.json`: three new rules (two errtraq, one capture).

## 5. Checks

Each check records: what was done, what was observed (redacted structure only), and PASS, FAIL or NOT RUN. Pause and
report any FAIL or unexpected result; do not claim a pass from an INFO.

### 5.1 Which headers reach the Lambda target, and their shape and casing (TODO item 1)

With a signed-in browser (check 5.2), request `https://$ALB_HOST/__capture/headers?probeA=a%20b%2Bc%26d&probeB=1&probeB=2`
and save the response to `$RUN_DIR/captures/headers.json`. Also request it with `curl` with the session cookie from
the browser (stored in `$RUN_DIR/cookie`, mode 0600, never printed) and two repeated test headers
`-H 'probe-repeat: one' -H 'probe-repeat: two'`.

Observe, from the redacted record:

- the event has `multiValueHeaders` (target group attribute on), not `headers`, or both, and which;
- the **casing** of every header key (ALB lowercases? keep as received) and whether `x-amzn-oidc-data` is present
  under that exact key;
- whether `x-amzn-oidc-identity` and `x-amzn-oidc-accesstoken` arrive (the design doc notes the documentation does
  not say so in plain words);
- the `cookie` header shape (one element or several) and the cookie names (the `AWSELBAuthSessionCookie` shard
  names);
- `queryStringParameters` values as received (URL-encoded or decoded) and
  `multiValueQueryStringParameters`;
- `requestContext` keys (only `elb`?), `httpMethod`, `path`, `isBase64Encoded` for a GET and for a POST of a small
  body (`curl -d '{"a":1}'`; body length and base64 flag only).

Pass: the header key `x-amzn-oidc-data` is present in the shape and case that `packages/http/src/identity-proxy.ts`
and `alb-fixtures.ts` assume (compare with the redacted capture and with `albEvent`), and the event's top-level key
set differs from `albEvent` only in documented ways. **Any difference is a finding**: record it, and file a code
change (section 11) before the next release. A header that is absent but the preset needs it is a FAIL of
the exposure design, not of the run.

### 5.2 Sign-in end to end in a browser with a proxy-mode UI (TODO item 5, first part)

1. In a private window open `https://$ALB_HOST/__capture/headers`. Expect the redirect to the Cognito hosted UI
   (`$POOL_DOMAIN`), sign in as the test user, expect to land on the capture JSON, with `x-amzn-oidc-data` present.
2. Read `sub` for the test user from the captured record's payload claim summary: the record never has the value, so
   the owner reads it from the user pool (the owner's own console) into `$GRANT_SUB`. Put it in the run stack copy's
   grant, re-plan (A3), apply (A5; an update of the API function's environment only) and verify the plan changed
   only that.
3. Open `https://$ALB_HOST/` (the UI served by the API function through the ALB). The UI has no login page in proxy
   mode. Confirm: the page loads, no console error about a missing token, the organization list and an issue list
   render (seed one event first through the ingest function URL with an SDK or `sentry-cli send-event`), and every
   API call in the network panel answers 200 with no `Authorization` header from the UI (the browser sends only the
   ALB's session cookie).
4. Open the network panel for the UI's JS and CSS: the largest file loads (200, correct content type, base64
   decoded, no `x-errtraq-internal-ui` header visible) - this proves the ALB-a `finalizeHttpResult` fix of the
   multi-value header shape on a real target group.

Pass: the UI loads and works after exactly one Cognito login, the API calls are authorized by the assertion alone, the
internal marker header never reaches the browser. FAIL on a 401 from the API (then read 5.4 first), on a login
loop (check the callback URL and the cookie name; section 7), or on a UI file served as base64 text.

### 5.3 `exp` in the payload or the JWT header (TODO item 1, and the UI-e follow-up)

From the derived record of 5.1: is `exp` present in the **payload**, in the **header**, in both or in neither? The
preset (UI-e follow-up in TODO) takes `exp` from the JWT header when the payload has none. Record `lifetimeSeconds`
(expected about 60 seconds if the documented short lifetime holds; the actual value matters for 5.7). Pass: `exp` is
present as an integer in at least one place, and the observed place is one the preset reads. If it is in neither, FAIL:
the preset would reject every real assertion and the design needs a code change (section 11).

### 5.4 `signer` equals the load balancer ARN, and the key endpoint (TODO item 2)

- The derived record's `matchesLoadBalancerArn` must be `true` (the capture function is configured with
  `EXPECTED_SIGNER` set by the operator to `$(terraform output -raw alb_load_balancer_arn)`, passed through its own
  Terraform variable; it is the scaffold's load balancer ARN, in state of the echo root only).
- That the errtraq API function's own signer value equals it: from the errtraq root `terraform output -raw
  alb_load_balancer_arn` against `aws lambda get-function-configuration` for the API function's
  `ERRTRAQ_AUTH_CONFIG` `signer` (read it into a shell variable and compare, never print).
- The regional key endpoint serves the PEM by `kid`: `curl -s https://public-keys.auth.elb.$AWS_REGION.amazonaws.com/<kid>`
  (the `kid` in a shell variable, read from the header segment of an assertion on the operator's machine, never
  printed) returns a `-----BEGIN PUBLIC KEY-----` PEM, the signature of the assertion verifies with it (a short
  throwaway script on the operator's machine that reads the assertion from a pipe), and the same `kid` is used for the
  preset's cache key.
- The real proof is that the API call succeeds with the signed-in session (check 5.2); the negative proof is check 5.10.

Pass: `signer` equals the load balancer ARN, the key URL serves a PEM that verifies the signature, and the API
accepts the assertion. FAIL if the signer carries a different form (for example a listener ARN or a different
region) and so the derived `signer` is wrong.

### 5.5 Real event shape against `albEvent`, URL encoding and joined headers (TODO item 3)

From the redacted capture, compare key by key with `albEvent` (and with the `HttpResult` the handler produces for an
ALB event): add or fix fixtures in a follow-up. Specifically:

- URL-encoded query values: the probe `probeA=a%20b%2Bc%26d` arrives as encoded or decoded? Then the **errtraq** side:
  call an API route that filters by a query value with a space or plus (for example the issues list with a `query`
  containing a space and `+`) through the ALB and confirm the same answer as the same call through the function
  URL (which gives decoded values). A difference is a FAIL (a decoding bug in Hono's ALB path).
- Hono's `ALBProcessor` joining of repeated headers: the capture shows `probe-repeat` as an array of two elements;
  Hono joins them with `; ` (ALB-a finding 1). Prove the effect on a real route: send a request with two `Accept`
  headers, or two `x-forwarded-for`-like probes, to an errtraq API route that echoes or depends on one, and compare
  with the function URL. If no route reads a repeated header other than `cookie`, record "joined as documented,
  no errtraq route depends on it" and add a unit test over the captured event instead: replay the redacted capture
  (after merging the sentinel values back from the `probe-*` headers) through `createHandler` in the follow-up.
  The one repeated header errtraq depends on is `cookie`, where "; " is correct; confirm the **sharded session
  cookie** (multiple `cookie` elements or one header) is handled.

Pass: no unexplained difference between the capture and the fixture builders, URL-encoded values give the same
API answers via the ALB and the function URL, and repeated headers join as ALB-a assumes (or the difference is
recorded as a finding with a test).

### 5.6 `sentry-cli` and a JWT client through the function URL (TODO item 6; decision A-3)

- Mint an errtraq JWT (`errtraq token mint`) with the key of step 4.3.
- `sentry-cli --url "$API_FUNCTION_URL" --auth-token "$JWT" info` (or `organizations list`) returns the organization:
  a request **without** the ALB header falls through to `issuers` (design doc section 2, `auth.ts:257`).
- Upload source maps or a debug file through the **function URL**: a small file, then a file larger than 1 MB
  (the chunk upload sends up to about 3 MiB per request); both succeed. Then try the same chunk upload through
  `https://$ALB_HOST` with a valid assertion cookie is not possible with sentry-cli; instead send a raw 1,100,000
  byte `POST` to an API route that accepts a body, through the ALB, with the cookie, and record the ALB's
  answer (a 413? 502?). That is the request-side 1 MB limit (optional, record only).
- With the signed-in browser session, a `Bearer` JWT is not sent by the UI; confirm a request to the **ALB** host
  with a valid JWT and without a session is redirected to sign in (the ALB runs first, so JWT clients cannot use the
  ALB host): record the 302.

Pass: sentry-cli and the JWT client work against the function URL including a body over 1 MB; the ALB host does not
take a JWT without sign-in (documented in `alb.mdx` as "the function URL stays for JWT clients"). FAIL if the
function URL rejects an ALB-free request because the proxy source took precedence.

### 5.7 Session expiry or sign-out with the UI open (TODO item 5, second part)

ALB-a2 changed the module to two rules: `/api/0/*` with `on_unauthenticated_request = "deny"` (a 401 to an XHR without
a session) at `$ALB_PRIORITY`, and the catch-all with `authenticate` at `$ALB_PRIORITY + 1`; the proxy-mode UI also
treats a network error or an opaque redirect on an API call as a 401. This check verifies both fixes against the real
ALB. Procedure, after the browser has signed in and the UI is open on an issue list:

1. Invalidate the session without the browser's help: in the browser delete **only** the cookies named
   `errtraq-$ALB_STACK*` (the session cookie, possibly sharded `-0`, `-1`) for `$ALB_HOST` (developer tools,
   application tab). Alternatively sign out of Cognito in another tab (the ALB cookie stays valid until its timeout, so
   this does **not** log the user out of the ALB: record that).
2. In the open UI click to another list page or trigger a refresh of data. Observe in the network panel:
   a. what the XHR to `/api/0/...` received: **expected a 401 with the API rule's `deny`** (record the status, whether
      the body is the ALB's or errtraq's, and the response headers); a 302 to the Cognito hosted UI would mean the
      `deny` is not honoured for this request;
   b. whether the UI's 401 handler runs (it reloads once) and whether the reload re-enters the ALB login (a navigation,
      served by the catch-all rule) and, after sign-in, returns the user to the UI with the **same cookie** covering the
      API again (no second sign-in for the XHR);
   c. whether, after a successful reload, a second 401 within a minute shows the UI's error state (see
      `docs/content/docs/auth/web-ui.mdx`: "a second 401 within a minute shows an error").
3. With no session cookie, `curl -s -o /dev/null -w '%{http_code}' -H 'Accept: application/json' https://$ALB_HOST/api/0/`
   must answer 401 (record the code; no secret is involved). Record what the `deny` rule does for a plain browser
   navigation to `/api/0/` without a session (a 401 page is acceptable; the UI never navigates there).
4. **Network-error path of the UI**: to confirm the fallback without the module's `deny`, temporarily (A7) set the API
   rule's `on_unauthenticated_request` to `authenticate` in the run copy of the module and repeat step 2: the XHR is
   then a cross-origin redirect; record whether the UI treats it as a failure and reloads once (the opaque-redirect
   or network-error handling), then restore `deny`. Optional; mark NOT RUN if skipped.
5. Check the assertion's own validity window: wait longer than `lifetimeSeconds` from 5.3 with the page idle, then
   use it without reloading: the ALB signs a fresh assertion per request, so a live session should keep working;
   record whether it does.

Pass: after the session is gone, the XHR gets a 401 and the open UI recovers by itself to a signed-in UI with no manual
URL entry, or the observed behaviour is recorded precisely and a code or docs change is filed. A silent failure (UI
stuck, XHR redirect swallowed) is a FAIL of the ALB-a2 fix.

Also confirm the 15-minute login window: start a sign-in, wait more than 15 minutes on the hosted UI, complete it and
record the error the ALB shows (TODO item 7). Optional if time allows; mark NOT RUN otherwise.

### 5.8 The 1 MB response guard and the ALB's own limit (TODO item 4)

Two separate probes.

**(a) The ALB's own behaviour and the unit of "1 MB", via the capture function.** `/__capture/size?bytes=N&pad=ascii`
returns a JSON-envelope response whose total serialized size (the whole Lambda response JSON, as the function
computes it, and logs as `envelopeBytes`) is exactly `N`. Request, through the signed-in session, N = 900,000,
999,999, 1,000,000, 1,000,001, 1,048,576, 1,048,577 and 1,100,000, recording status and the ALB's body for each.
The boundary between pass and failure tells whether "1 MB" is 10^6 or 2^20 bytes and whether it is the envelope
or the body that is measured (repeat with `pad=controlchars`, which makes `\u00XX` escapes so the JSON-escaped size
is larger than the string, to see which one the ALB counts). Observe also the ALB's answer to the oversized
response (a 502, status text, `x-amzn-errortype` if any) and, in CloudWatch metrics for the load balancer
(`HTTPCode_ELB_5XX_Count`, `TargetResponseTime`) and the Lambda's own logs, whether the invocation succeeded. This is
the only way to learn what the ALB does, since the documentation is silent.

Pass: a table of N against status, a conclusion for 10^6 versus 2^20 (and body versus envelope), and the observed
oversized-response behaviour recorded for `alb-limits.ts` and `alb.mdx`.

**(b) The errtraq guard (A-5) on a real route.** A deliberately large response from the errtraq API: ingest events
with large stored JSON through the ingest function URL and list them with a large page size through the ALB so the
page exceeds 1 MB, or download a release file larger than 1 MB (upload it first through the function URL with
`sentry-cli`, 5.6; use the file route in the API reference). Expect a 502 with the JSON body
`{"error":"response_too_large", ...}` at the guard's threshold of 1,000,000 bytes, and one error log
`Response exceeds the load balancer limit` in the API function's log group with method, path, status, bytes and limit
(read it with `aws logs filter-log-events`, only the fields named here). The same request through the function URL
succeeds, showing the response itself is valid.

Pass: the guard answers a 502 with its own body before the ALB does, for any response that the ALB would refuse, as
found in (a); if (a) shows the ALB's real boundary is larger than 1,000,000 (2^20), the guard is too strict by at
most 4.8%: record it and decide whether to raise `ALB_RESPONSE_LIMIT_BYTES`. FAIL if there is a response size between
the guard's accept threshold and the ALB's refusal (the ALB's failure is then what the user sees).

### 5.9 The API function URL with `urlAuth: "AWS_IAM"` (requested; decision A-3; variant 2 of section 4.5)

(A7.) In the run copy add `settings: { api: { urlAuth: "AWS_IAM" } }`, plan, review,
apply. Observe: an unsigned request to the function URL is 403; a SigV4-signed one with the run's credentials
reaches the function; a JWT client such as `sentry-cli` (which cannot sign SigV4) is locked out, **by design**; the
ALB path keeps working because the ALB invokes the function through the permission, not the URL. This documents the
cost of closing the URL (the JWT clients lose access) and is a pass when exactly that is observed. Revert and
re-plan to a clean state before the next check.

### 5.10 A forged or replayed header sent directly to the function URL is refused

The function URL is public (`urlAuth: NONE`). Since ALB-a2 the `aws-alb` source runs only for requests that came
through the load balancer (the event's `requestContext.elb`); on the function URL the `x-amzn-oidc-data` header is
ignored and the request falls through to a Bearer JWT (design doc, ALB-a2). With the function URL:

1. **Forged**: `curl -H 'x-amzn-oidc-data: <a token signed with a locally generated ES256 key>' "$API_FUNCTION_URL/api/0/..."`
   (a throwaway key and token generated in the shell, with the real `signer` placed in the header and a `sub` of the
   real grant): must answer 401.
2. **Replayed (the ALB-a2 fix)**: take a genuine assertion the browser path produced (read in memory on the operator's
   machine from the capture function's raw path, or a response with `x-amzn-oidc-data` echoed by a **throwaway**
   variant of the capture function **used only on the operator's request, never logged**) and send it to the function
   URL directly while it is still within `exp` (compare with the lifetime from 5.3). Expected: **401**, because the
   header is ignored there. Then repeat with the same header **and** a valid errtraq Bearer JWT: **200**,
   authenticated as the JWT's principal (the header changes nothing). Pass requires both; an accepted bare assertion on
   the function URL is a FAIL of the fix.
3. **Spoofed signal**: add headers and query values that imitate the signal (`x-amzn-elb: 1`, `?requestContext.elb=1`)
   to the replayed request: still 401. (The signal is the Lambda event's request context; nothing a client sends
   reaches it.)
4. **Wrong signer**: the ALB overwrites a client's `x-amzn-oidc-data`, so a wrong signer cannot be sent through it;
   the unit tests cover it, and on the function URL it is ignored like the others (401).
5. The precedence rule (a bad assertion is final even beside a valid Bearer token) holds for ALB events only and is
   covered by the unit tests; it cannot be produced through the real ALB, which signs its own header.

Pass: 1, 2 (both halves) and 3 are 401 or 200 as stated; no response body or log line contains the assertion or key
material (check the function's log group for the substring `eyJ` using a count only, no output).

### 5.11 The `alb-no-rule` variant (optional; not requested by the owner, 2026-12-01)

Only if the owner asks for it later (A7). A separate stack name, apply the `alb-no-rule` root (no rule is created), then the
owner creates their own `authenticate-cognito` rule forwarding to the output `alb_target_group_arn` (a **third**
rule on the scaffold's listener, created by hand or by a small Terraform root of the owner's; record it). Confirm: the
plan creates no `aws_lb_listener_rule`; the target group exists and has no listener rule until the owner's; after
the owner's rule exists, check 5.2 works unchanged. Destroy order: the owner's rule first, then the stack.

### 5.12 The `alb-oidc` variant and the client secret (requested; decision A-2; variant 3 of section 4.5)

(A8.) The OIDC client is the scaffold's app client 2 (Cognito as a generic OIDC provider, with a secret, disposable,
deleted with the scaffold); the issuer and endpoints come from `run.env`.

1. Export the secret in the operator's shell only: `export TF_VAR_alb_oidc_client_secret="$(terraform output -raw
   oidc_client_secret)"` run in the scaffold directory (never written to a file, never on a command line, never in
   shell history, never in `run.env`). Same errtraq state directory as the other variants (section 4.5).
2. Confirm the variable is declared `sensitive: true` in the generated root (the stack validation refuses otherwise)
   and that the plan output shows it as `(sensitive value)`.
3. **Confirm the secret is in state and nowhere else.** After apply:
   - the state file contains it (expected: `grep -c` the secret value against `terraform.tfstate`, count only);
   - it is **not** in `plan.json`, the saved `tfplan` (a plan file does contain sensitive values in its binary; so
     the plan file is treated as secret like state: mode 0600, deleted after apply), the generated root's `.tf` and
     `.tfvars` files, `outputs.json`, the terminal output of `plan`/`apply`, `terraform show` text output, the Lambda
     environment (`aws lambda get-function-configuration` for every function), CloudWatch Logs (a count of the
     secret in the run's log groups through `aws logs filter-log-events` with the pattern, count only), and the
     tagged resources' tags. Check each by counting matches of the value, never printing.
   - `aws elbv2 describe-rules` **does** return the OIDC rule's `ClientSecret` field masked? Record what the API shows
     (the secret is part of the action), so the owner knows who can read it from the listener rule.
4. Sign in through the OIDC IdP in a browser, as 5.2. Assertion `iss` and `client` in the header describe the
   IdP: record their shape.
5. Destroy: after the destroy, delete the state files (errtraq root and scaffold) securely (owner's decision); the
   secret disappears at the IdP with the scaffold's app client.

Pass: the secret is in state only, and every other place has a count of 0; sign-in works. FAIL on any other location.

### 5.13 The `alb-forward` variant (requested; ALB-a2; variant 4 of section 4.5)

(A7.) The same errtraq root re-applied, shaped like the `alb-forward` root (`alb.auth: "none"`, `issuers`, no
`proxyAuth`; the UI built in token mode, the default). Confirm: the plan creates exactly **one**
`aws_lb_listener_rule` (`api["forward"]`, host condition, priority `$ALB_PRIORITY`, one `forward` action, no
authenticate action) and `ERRTRAQ_AUTH_CONFIG` has no `proxy`; a JWT client (the errtraq key of 5.6) reaches
`https://$ALB_HOST/api/0/` with `Authorization: Bearer` and gets 200 (under 1 MB), and a request without a token gets
the API's 401 (not the ALB's); an `x-amzn-oidc-data` header sent by the client, whatever its content, changes nothing
(401 without a JWT, the JWT's principal with one), because no proxy source is configured. Destroy as usual: one rule.

## 6. Owner approval and isolation of manual checks

Every manual change (cookie handling, session deletion, size probes that invoke the Lambda hundreds of times, a
URL auth change) is reviewed first. Do not print, persist or log: the session cookie, the assertion, the OIDC secret,
bearer tokens, account ids, the load balancer or listener ARNs, domains, emails, the user's `sub`, or raw events.
Cookie files are mode 0600 under `$RUN_DIR`, never copied into the repository, deleted at the end. Use `curl` with
`-b "$RUN_DIR/cookie"` and `--silent --show-error --output` to files in `$RUN_DIR/captures/`, never `-v` or `-i`
without piping through the redactor-aware filter (headers of responses carry `set-cookie`).

## 7. Failure handling

Stop on a failed control, an unexpected plan difference, a leaked secret, an unexplained 401 or 5xx, a failed apply or an
elapsed stop time. Preserve state and the saved listener rule lists. Do not fix listener, certificate, Cognito or
stack code ad hoc: obtain owner approval for a concrete change and a fresh plan before retrying.

Likely failures and what they mean:

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `redirect_mismatch` at the hosted UI | callback URL on the app client lacks `https://$ALB_HOST/oauth2/idpresponse` (the scaffold sets it from the ALB's DNS name; a Route53 host differs) | fix the scaffold variable and re-apply it, no errtraq change |
| Apply fails on the rule: priority in use | collision with an existing rule | pick another priority, re-plan, new approval; do not touch the existing rule |
| Apply fails `ValidationError` on the rule action | hosted UI domain is a prefix vs a full domain; the module passes `domain` as given (`$POOL_DOMAIN` is the prefix) | record the exact accepted form as a finding for `alb.mdx`; a client without a secret rejected for `authenticate-cognito` is a finding for the scaffold (README) |
| Browser certificate warning, `curl` SSL error on the ALB host | the scaffold's certificate is self-signed | accept it in the browser, `curl -k` for the ALB host only; expected |
| Apply fails on the permission | `source_arn` form (`aws_lb_target_group` ARN) | record the error; part of TODO item 5 |
| 502 with no body from the ALB at once | the target group has no healthy target or lacks permission, or the function error | check the Lambda log group, the permission and the attachment |
| `x-amzn-oidc-data` missing at the function | the listener rule has no authenticate action in front of the forward, or the capture rule is evaluated before the sign-in rule | check the rule order and priorities |
| Login loop | cookie too large (sharding) or `Set-Cookie` blocked; session cookie name collision | record the cookie names, clear cookies, try another browser; note the shard count |
| Repeated 401 from the API but a good assertion in the capture | signer or key mismatch | compare section 5.4 values |
| 500 from the ALB after sign-in | claims plus access token over 11 KB | note the claim sizes (lengths from the record) for TODO item 7 |
| Terraform refresh fails mid-run | expired credentials | reauthenticate the same profile and re-plan; do not use another identity |

Anything inconclusive is recorded as inconclusive, not as a pass.

## 8. Destroy and leftover inventory

Time-box: begin at the stop time at the latest. The owner approves each destroy plan.

1. Remove temporary state: delete the cookie file, restore any `urlAuth` change (5.9) and the temporary variant
   (5.11) before destroying. The errtraq root is whatever variant was applied last (forward-only, step 10).
2. **The listener rules first.** Destroy the capture root (`$RUN_DIR/echo`, unless step 9 already did) with a new
   `terraform plan -destroy` reviewed by the owner: it must show only the capture Lambda, target group, permission,
   the rule, the log group and the role. Then destroy the errtraq root: the plan must show the errtraq listener
   rule(s) among its destroys. Verify after each that the **listener's rules are exactly `listener-rules-before.json`**
   (only the default rule): re-run `aws elbv2 describe-rules` and compare normalized and sorted. Any other difference
   is an incident for the owner. If an errtraq rule remains after a failed destroy, the owner removes **only that
   rule** (known ARN from the state) by hand with `aws elbv2 delete-rule`, after approval, and logs it.
3. Then the rest of the errtraq stack (target group, permission, functions, tables, queues, bucket: non-empty
   buckets and DynamoDB deletion protection follow the earlier runs' AWS destroy notes; the stack is `disposable`
   protection, set in the run copy from the start: a `production` stack cannot be destroyed without state surgery, see 4.2). Back up state first.
4. **The scaffold last**, from `$RUN_DIR/scaffold` with a new `terraform plan -destroy` reviewed by the owner: the
   load balancer, listener, security group, certificate and key, Cognito pool, domain and clients (the pool domain must
   go before the pool; Terraform orders it). The load balancer is the one billing resource, so this is not skipped when
   time runs out. Delete the state files, saved plans, `run.env` and the cookie file securely (owner's decision),
   since the scaffold's state holds the certificate's private key and both app clients' secrets.
5. Inventory of leftovers, written to `$RUN_DIR/inventory.md` (private, names only):
   - Terraform-owned: `terraform state list` of all three roots is empty, and the resource-tagging API by tag
     `albb-run=$ALB_STACK` (the scaffold, errtraq and capture all carry it) shows nothing (it may keep **stale entries** for a while for deleted resources: M3h run 3);
   - the load balancer, listener, security group, ACM certificate, Cognito pool and domain of the scaffold are gone
     (`describe-load-balancers`, `list-certificates`, `list-user-pools`, security group lookup by tag);
   - the capture and errtraq target groups are gone
     (`describe-target-groups`), the Lambda permissions are gone with their functions;
   - CloudWatch log groups of the run's functions (Terraform-owned log groups are deleted; retained ones are not),
     including the capture function's log group which held only redacted data;
   - IAM roles and policies of the run, the function URLs, DynamoDB tables, SQS queues and the S3 bucket;
   - what is outside Terraform: local files under `$RUN_DIR` (state, plan files, `run.env`, the cookie file, the
     captures once the JOURNAL notes are written), and any Route53 records if mode 2 was used (they are in the
     scaffold's state);
   - an unfinished deletion or retention, recorded separately.
5b. Record the final spend against the ceiling.
6. Revoke only the run's scoped credentials with the owner's approval.

## 9. Mapping results to open items

| Item | Result goes to |
| --- | --- |
| TODO "ALB exposure ALB-b" (1): headers, casing, `x-amzn-oidc-identity` and accesstoken, `exp` | 5.1 and 5.3. Update `alb.mdx` (remove the "only fixtures" callout when confirmed), `docs/.../auth/web-ui.mdx` ("not been run against a real ALB"), and the `alb-fixtures.ts` header comment |
| UI-e follow-up (TODO line "AWS ALB preset takes `exp` from the JWT header ...") | 5.3: close or file the code change; the Pomerium note stays open (not part of this run) |
| (2) `signer` and the key URL | 5.4. Update the `aws-alb` preset note in the design doc |
| (3) event shape, query encoding, joined headers | 5.1 and 5.5: findings go into the JOURNAL entry (captures are not committed); fix `albEvent` and add tests built from the written findings if they differ |
| (4) oversized response, 10^6 or 2^20 | 5.8. Update `alb-limits.ts` comment and `ALB_RESPONSE_LIMIT_BYTES`, `uiFileLimitBytes`, `alb.mdx` "The 1 MB limits", design doc facts |
| (5) permission `source_arn`, rule priority collisions, cookie sharding, session expiry with the UI open | Apply (4.3) and 5.2, 5.7, section 7. Module README and docs |
| (6) `sentry-cli` through the function URL | 5.6 and 5.9 |
| (7) the 15-minute login window and the 11 KB claims limit | 5.7 (optional) and section 7 |
| ALB-a: a presigned S3 redirect for large raw-event responses (A-5, later slice) | 5.8(b): open it as a slice only if the guard fires on a route users need |
| Decision A-2 (secret in state) | 5.12; keep the docs wording if the secret is in state only, otherwise fix |
| Decision A-3 (function URL kept) | 5.6, 5.9, 5.10 |
| Decision A-4 (multi-value headers on) | 5.1, 5.5 |
| Decision A-1 (three modes) | 5.2, 5.11, 5.12 |

## 10. What to record in the JOURNAL afterwards

Append one dated entry `## YYYY-MM-DD - ALB-b: real-account run (owner)` (use the repository's em dash style) with
only durable findings: the exact header set, key casing and shape the ALB sent; where `exp` lives and its
lifetime; the signer form; the query encoding; the repeated-header outcome; the measured response limit and the ALB's
response to an oversized one; the cookie shard names and sizes; the session-expiry behaviour of the proxy-mode UI;
the rule/permission apply behaviour and any provider error text; the cost and wall time actually spent; the secret
locations found in 5.12; what the capture mechanism got right or wrong; the final listener-rule diff result; leftovers.
The redacted captures are deleted after this entry is written (section 3.4); the scaffold's findings (the self-signed
certificate behaviour, `authenticate-cognito` with a secretless client, the real cost) belong in it too. Not routine
progress. Then update `TODO.md` (mark the ALB-b item done or split what remained), the design doc status
line, `alb.mdx` and the web-UI doc callouts, and queue the follow-ups listed in section 11.

## 11. Findings from preparing this plan: code that needs a change before the run

Observed by reading ALB-a; none is applied by this plan.

1. **No capture hook exists** (and the chosen design deliberately adds none to the handler): the run needs the
   capture target of section 3, which is new offline work under `scripts/aws-verify/alb-capture/` with tests.
   It is part of the pre-run build (1.6), not product code (the same holds for the provisional scaffold), and must go through the layering rules (it is a script, not
   a package under `packages`).
2. **Resolved by ALB-a2 (check 5.7 verifies it).** The module now creates two rules: `/api/0/*` with
   `on_unauthenticated_request = "deny"` at the stack's priority and the catch-all with `authenticate` at priority + 1,
   sharing the session cookie; and the proxy-mode UI treats a network error or an opaque redirect on an API call as a
   401 (one reload, then the error state). What stays open is how the real ALB behaves (the 401 for the XHR, the
   cookie shared by both rules).
3. **The capture rule needs a path condition.** The capture root is hand-written
   (`scripts/aws-verify/alb-capture/terraform`), so the run does not depend on a module feature. (The module itself
   now has a path condition on its API rule, for another reason, ALB-a2.)
4. The stack variable defaults in `stacks/aws-dynamodb-alb-ui.ts` hold placeholder ARNs; the run copy must set
   real values through variables, not by editing the tracked file.
5. `finalizeHttpResult` logs the guard error with method, path, status and bytes only; the path may carry an
   identifier from the URL (organization or project slugs). That is acceptable for the owner's own log group; no change
   is proposed.
6. `ALB_RESPONSE_LIMIT_BYTES` (1,000,000) is a guess at the ALB's limit; 5.8 replaces it with a measurement.
7. **Resolved by ALB-a2: the replayed assertion on the function URL.** The `aws-alb` source runs only for ALB events;
   check 5.10 verifies it on the real function URL. Question 6 of section 12 is answered by the fix.

## 12. Questions for the owner (answered 2026-12-01 unless marked open)

1. ~~Which listener, host name and Cognito pool?~~ **Answered**: the run creates its own disposable ALB (the
   provisional scaffold, `scripts/aws-verify/alb-provisional/`), so there is no existing listener to protect; its
   listener serves nothing but the run. Host: the ALB's DNS name with a self-signed certificate (a Route53 host
   optional); Cognito pool and clients: the scaffold's.
2. ~~Is a temporary capture rule acceptable?~~ **Answered: yes**, the path `/__capture/*` rule of section 3.
3. ~~Which variants?~~ **Answered**: Cognito (core), forward-only (`alb.auth: "none"`), OIDC (the scaffold's app
   client 2) and the function URL with `urlAuth: "AWS_IAM"`; order in section 4.5. `alb-no-rule` not requested.
4. **OPEN: the AWS profile, region, operator CIDR, stop time and spending ceiling.** These are the only open items.
5. ~~May the redacted captures be committed?~~ **Answered: no.** They stay in the run directory and are deleted after
   the JOURNAL notes are written; the scrub checker remains the gate (section 3.4).
6. (Answered by ALB-a2: the assertion is ignored on the function URL, so no exposure remains and `AWS_IAM` stays
   optional.)
