# AWS module contracts

These modules are declarative infrastructure, not implemented AWS runtime adapters. Lambda
artifacts are ZIP files; `filename` is resolved relative to the generated Terraform root.
`runtime` and `handler` default to `nodejs26.x` and `index.handler`, and the builder must match
them. The module requires AWS provider 6.73.0 or newer (6.32.1 rejects `nodejs26.x` in its runtime enum). `runtime` accepts exactly `nodejs26.x` and `nodejs22.x` (kept for existing deployments). Direct Lambda ZIP uploads have a size limit; an S3 deployment path is M3 work.

Each HTTP function explicitly selects `NONE` or `AWS_IAM` authorization. The default is `NONE`
for both ingest and API: the URL is public, while Errtraq checks DSN keys or API bearer tokens.
Use `AWS_IAM` for signed callers where appropriate; ordinary Sentry SDKs cannot sign IAM requests.
An optional per-function reserved concurrency limits cost (zero disables the function). Ingest
URLs configure Lambda CORS for the same methods and headers as the ingest app. Lambda also adds
CORS response headers, so M3 must ensure the generated Lambda handler suppresses the app's
corresponding headers to prevent duplicates; standalone keeps its existing app CORS.

Each function role receives its derived policy documents, scoped Secrets Manager reads, and
permissions to write its own log group. The module checks the total compact inline policy size
against IAM's 10,240-character role limit. For the current per-topic stack and representative
maximum-length resource names, ingest / API / consumer / cron use about 2104 / 1408 / 2440 /
1295 characters respectively including logging, with no secrets. No managed-policy switch is
needed at those sizes. The guard enforces the real size when resource values resolve. Secret
identifiers must be complete Secrets Manager ARNs, including the generated suffix. A
customer-managed encryption key also needs its own KMS key policy or grant.

EventBridge uses UTC schedules; the current module accepts five-field Unix schedules with a
wildcard day of week. The target passes `{ "job": name }`, with configurable retry attempts,
maximum event age and optional external SQS DLQ ARN. The operator must grant the EventBridge
service permission to send to that DLQ. M2c dispatches the event to the cron handler. SQS event
source mappings request partial batch failure responses and check visibility against Lambda's
function timeout; core additionally enforces its six-times safety factor. The M3 queue handler
must return partial failures.

The DynamoDB store table uses `PK` / `SK`, with distributed `EV|project|eventId` event
keys and `IS|project|issueId` issue keys. The M3 runtime must maintain natural-key markers and
one strong issue-ID pointer per issue alongside the canonical records. Sparse GSI attributes
live on their source items and their indexes are eventually consistent. Natural-key aliases
provide organization and project slug, project key, token hash, release version and debug-ID
lookups; an issue-ID pointer partition serves cross-project issue lookup.
The store has thirteen sparse, `KEYS_ONLY` GSIs: `event-project-time`,
`event-issue-time`, `issue-id`, `issue-last`, `issue-first`, `issue-count`,
`entity-list`, `erasure-all`, `erasure-project`, `erasure-state`,
`erasure-project-state`, `project-org`, and `facet-count` (per-issue tag-value counters ordered by
count, UI-d). Their exact string attributes live in
`dynamodb/indexes.json`.
See [DYNAMODB_DESIGN](../../../.agents-docs/LTM/dynamodb-store-design.md#historical-sources) for the key encodings, per-operation access
patterns, eventually consistent hydration and the strong issue-ID pointer. No subject
index is stored in DynamoDB. KV has no GSIs and keeps its numeric `expiresAt` TTL;
the store uses numeric `ttlEpoch`, distinct from the domain's ISO `expiresAt`.

The redesigned store table uses the versioned name `<stack>-store-v2`, so upgrading an old
layout cannot silently rewrite its indexes in place. Migrating data and Terraform state needs
an explicit reviewed operation. An existing-store selection is an operator promise that the
external table already has this layout and metadata; stack validation cannot inspect it.
KV retains its `<stack>-kv` name. The store creates a
`META|schema` / `DATA` item recording `index_shards` (default 4,
range 1 to 4). Terraform preserves the initial count and rejects later changes; actual
re-sharding or migration of an older table requires a reviewed backfill and state migration.
Production metadata also has `prevent_destroy` so a refused protected-table destroy cannot
first delete the metadata. Switching production to disposable needs an explicit state
migration rather than an implicit replacement. Readers must use the persisted shard count.
The Terraform execution principal needs permission to read, put and delete this metadata
item; those provisioning permissions are separate from function-role grants.

The store read policy grants GetItem, BatchGetItem and Query on the table and named indexes;
write grants GetItem, PutItem and UpdateItem, without DeleteItem or a stage-4 fence check.
Event deletion grants BatchWriteItem only for `EV|` keys; this action can also put event
items, so it must be given only to roles that delete events. The policy cannot distinguish a
put from a delete in a batch. AWS applies `dynamodb:LeadingKeys` to every item in a
batch: [DynamoDB fine-grained IAM conditions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html).
Separate metadata-delete grants DeleteItem constrained by
`dynamodb:LeadingKeys` to the listed metadata namespaces. kv-delete grants DeleteItem
constrained to the `KV|*` namespace alone (the store's durable KV items; it is what a role
that only deletes durable KV entries, such as the archive role's erasure drain markers,
holds instead of metadata-delete). bundle-cleanup is the whole access of the cron
`bundle-cleanup` job on a function platform, in place of the generic read, write and
metadata-delete: GetItem, BatchGetItem and Query on the table under `BUNDLE|*`, `DEBUG|*`
and `PROJECT|*`, Query on the `entity-list` and `issue-id` indexes (no leading-key
condition on an index query), and PutItem and DeleteItem under `BUNDLE|*` and `DEBUG|*`
alone. project-purge is the access of the project-deletion host: GetItem, BatchGetItem and Query on
the namespaces a project owns, Query on the `entity-list`, `issue-last`, `issue-id` and `erasure-project` indexes, BatchWriteItem under
the owned prefixes (`IS|`, `ISSUEID|`, `HB|`, `FV|`, `FT|`, `REL|`, `RELEASE|`, `BUNDLE|`, `DEBUG|`, `KEY|`, `KEYID|`,
`ARCHIVE|`, `ERASURE|`, `SUBJECTMANIFEST|`; never `EV|`, `PROJECT|` or an org, KV or token item) and PutItem under `PROJECT|`,
`PROJECTSLUG|`, `KEY|` and `KEYID|` (the deletion mark, the tombstone and key revocation); no UpdateItem. kv-write grants PutItem and UpdateItem (what a durable KV `put` and `increment` issue)
constrained to the `KV|*` namespace alone: the notifier, whose only write is the last-fired
time of an alert rule, holds it instead of the table-wide write. The KV adapter's own table
keeps its PutItem/UpdateItem/GetItem and DeleteItem policies. PITR can retain erased
bytes after deletion; operators must account for backup retention.

SQS physical queues are keyed maps, each with independent visibility and DLQ settings. The
DLQ retains messages for 14 days and the source queue retains them for four. Each DLQ, the notifier's `notifications` one
included, has a CloudWatch alarm `<name>-<key>-dlq-messages` (any visible message); `errtraq queue replay-dlq` moves its
messages back. S3 blocks public
access, denies non-TLS requests, enforces bucket ownership, uses SSE-S3, and leaves versioning
disabled so ordinary object deletion does not retain old object versions. Primary permissions
cover the current `envelopes/`, `payloads/`, and reserved `artifacts/` namespaces; staging
permissions cover only the configured staging prefix. The `cron` purpose covers `cron/` alone (the
`bundle-cleanup` cursor), so a role holding it needs no write on the primary prefixes; the `archive-overflow` purpose
covers `archive-overflow/` alone (the archive worker's batch manifests), so only the archive role writes it, and neither
prefix is in the primary prefixes. (An adapter that declares no such purpose keeps the prefix under primary.) New primary
namespaces require policy updates. Abandoned envelopes expire after 14 days by default and archive staging after seven;
operators must choose retention periods longer than their recovery windows. Incomplete multipart
uploads are aborted after seven days. Grouped-record claim checks under `payloads/records/`
expire after `record_claim_retention_days` (default 30, validated at least 15 because SQS retains
messages for up to 14 days); keys are unique per publication, so age alone is a safe expiry, and a
message redriven after expiry fails as poison and lands in the DLQ. Orphaned overflow event
payloads (`payloads/<projectId>/...`) expire after `max_event_retention_days` (default 30, the
longest project retention in the stack) plus `overflow_orphan_margin_days` (default 7). Retention
deletes the event first and its blob second, so only a crash between the two leaves an orphan; the
rule is therefore never earlier than a live event's retention. Project IDs are decimal digits,
so one rule per leading digit (`payloads/0` to `payloads/9`) covers every project without
overlapping `payloads/records/` (an S3 prefix filter cannot exclude a sub-prefix, and an
overlapping shorter rule would expire claim checks early). Versioning is disabled, so expiration
removes the only copy and no noncurrent-version rule exists; enabling versioning would require
adding one for these prefixes. Archive and erasure still remove blobs themselves (M4).
`protection` defaults to `production`: DynamoDB deletion protection is on and bucket force
teardown is off. An explicit `disposable` stack allows both to be destroyed.

Blob `read` includes prefix-scoped `ListBucket` to distinguish a missing key. S3 can still return
403 for GetObject / HeadObject when a prefix condition is in use. The M3 adapter must never
interpret a 403 as missing; it must probe with an allowed exact-prefix ListObjectsV2 request and
return null only when absence is established, otherwise propagate the authorization failure.
Deployed cron requires primary blob read / list and ingest-queue produce to recover staged
envelopes; M3 must schedule and implement that recovery. Standalone already recovers at startup.

CloudWatch alarms are always created, with no topic or subscription. The SQS module has one
`<stack>-<queue>-dlq-messages` alarm per enabled DLQ (`AWS/SQS` `ApproximateNumberOfMessagesVisible`,
maximum, five-minute period, one of one datapoint, greater than 0) and one `<stack>-<queue>-queue-age`
alarm per physical source queue (`ApproximateAgeOfOldestMessage`, maximum, five-minute period, three of
three datapoints, greater than 900 seconds, so a stuck consumer is reported after about 15 minutes;
a poison message under the default redrive is dead-lettered before then). The Lambda module has one
`<stack>-<function>-errors` alarm per physical function (`AWS/Lambda` `Errors`, sum, five-minute period,
one of one datapoint, greater than 0; partial batch item failures are not function errors). Dimensions
are the real queue or function names, so FIFO queues and DLQs carry `.fifo`; shared queues have one
alarm set. Missing data is `notBreaching` everywhere: SQS emits no datapoints for an idle queue and
Lambda none without invocations. The optional `alarm_topic_arn` (stack config `alarmTopicArn` on
the SQS adapter and the Lambda platform) is a validated SNS topic ARN owned by the operator; when set
it is the only `alarm_actions` entry (no OK or insufficient-data actions), and the operator must
allow CloudWatch to publish to it. Alarms on the cron DLQ named by `cronDlqArn` are not created
because that queue is not owned by the stack.

The default TypeScript contract test checks descriptor types and referenced paths against the
committed `output-shapes.json` snapshot. `pnpm infra:validate` runs mock-provider Terraform tests
at both pinned provider versions, captures actual output values and compares their normalized
shapes with that snapshot. Output descriptions are informational and are not trusted as type
proof. The opt-in `pnpm infra:mutate` checks the contract against the reviewed fault catalog.

The `kms-signing-key` module (TI-a) creates the token issuer's signing key: an `ECC_NIST_P256`, `SIGN_VERIFY` KMS key
(asymmetric, so the private half is non-exportable and cannot rotate in place) with an alias. It outputs `key_arn`
(the value of `errtraq token mint --signer aws-kms:<arn>`), `public_key` (base64 DER, which `errtraq keys public
--signer` turns into the JWK for `issuers[].jwks`) and a `policies.sign.primary` document that allows exactly
`kms:Sign` and `kms:GetPublicKey` on that one key. No generated root references it yet (TODO(TI-c)).

The `s3tables` module provisions the archive tier's S3 Tables table bucket (default SSE-S3 or a
customer-managed key, TLS-only bucket policy, bucket-level unreferenced-file-removal maintenance)
and the Iceberg namespace. It does not create the `events` table: the archive engine creates it
with the table format version, partition spec and sort order, which a Terraform table cannot
express, so table-level compaction and snapshot settings are exported as `table_maintenance`
rather than applied by Terraform; `errtraq archive apply-table-maintenance` applies them with the operator's own credentials (the function roles hold no maintenance action). Its `read`, `write` and `delete` policies grant the Iceberg REST catalog
actions and `GetTableData` / `PutTableData` on the bucket's tables; no function role can drop or
reconfigure the bucket. `catalog_uri` and `table_bucket_arn` are the REST endpoint and warehouse
the adapter uses.

The `elasticache` module (KV slice 2) creates an ElastiCache Serverless (Valkey) cache for the KV in the operator's VPC,
authenticated by IAM; `elasticache-iam-access` is its policy-only twin for a cache the operator already runs (see each
module's README and `docs/content/docs/aws/valkey-kv.mdx`). Both output `policies` with `read`, `write` and `delete`,
the same `elasticache:Connect` document on exactly the cache and user ARNs. The module creates no VPC, subnet or NAT
gateway: the functions it serves are attached to the same operator-supplied subnets and lose internet egress without a
route.

The `memorydb` module (KV slice 7) creates a MemoryDB (Valkey) cluster for the KV, the durable sibling of `elasticache`:
a subnet group, a server security group (port 6379 from the function security groups only), an IAM-authenticated user, an
ACL that lists it, and `memorydb:Connect` on exactly the cluster and user ARNs; `create_network` reuses `private-network`
as `elasticache` does. `memorydb-iam-access` is the policy-only twin for a cluster the operator already runs (see each
module's README and `docs/content/docs/aws/valkey-kv.mdx`). Nodes bill per hour.

## Web UI (static-site)

`static-site` is called by `lambda-app` when CDN hosting is selected (`awsLambda({ ui: { directory, cdn: true } })`); Lambda serves the UI itself by default. It is also a module of its own with its contract test. It
creates a private S3 bucket (block public access, owner-enforced, SSE-S3, TLS-only) behind a
CloudFront distribution with origin access control; the bucket policy lets only that distribution
read and list. The default behavior serves the bucket, rewrites client-side routes to `/index.html`
in a viewer-request CloudFront Function (`static-site/spa-rewrite.js`, tested under Node; it rewrites
only requests whose `Accept` includes `text/html`, the standalone server's rule, so a missing image
or script is a 404; no custom error responses: they would also rewrite the
API's own 403 / 404 JSON), and applies a response headers policy (HSTS, `nosniff`,
`frame-ancestors 'none'`, `Referrer-Policy: no-referrer`). The `/api/0/*` behavior goes to the API
function URL over HTTPS with the managed `CachingDisabled` and `AllViewerExceptHostHeader` policies
(the function URL rejects a foreign `Host`) and every method. The API function URL keeps
authorization `NONE`: CloudFront origin access control signs the origin request with SigV4 in the
`Authorization` header (signing behavior `always`), which replaces the user's Bearer token, and the
API authenticates the Bearer itself. Ingest is not routed here; it stays on its own function URL
(the DSN host). Project ID 0 is rejected, so `/api/0/*` never matches an ingest path
`/api/<projectId>/...`.

The API origin read timeout follows the effective API function timeout, capped at 120 seconds when
calling the Terraform module directly. Stack validation rejects an API function timeout above 120
seconds in CDN mode: lower it or use Lambda-served UI. The standalone `static-site` module accepts
whole seconds from 1 to 120 and defaults to 30. CloudFront documents a [120-second default response
timeout quota](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html),
while the [provider implementation](https://github.com/hashicorp/terraform-provider-aws/blob/v6.73.0/internal/service/cloudfront/distribution.go)
validates a minimum of one second and lets AWS enforce the upper quota. The provider documentation
still mentions a 60-second default, which conflicts with the current AWS quota page. This module
does not expose quota increases. Read timeout measures waiting for the origin; [keep-alive](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/DownloadDistValuesOrigin.html)
is a separate idle period after the response, so it retains its default. Direct function URLs have
no separately configured origin read timeout, but [clients or intermediaries can disconnect](https://docs.aws.amazon.com/lambda/latest/dg/invocation-sync.html)
earlier than the function timeout. CloudFront and Lambda timers are independent, so matching their
values does not guarantee completion near the deadline.


CloudFront uploads only the identity files, not the build-time `.br` / `.gz` variants: the
distribution compresses eligible responses at the edge (`compress = true`). Version 1 and 2
UI manifests are accepted.

Objects come from `<build>/ui/manifest.json` (written by `errtraq build`): one `aws_s3_object` per
entry with the manifest's content type, cache control (`assets/*` immutable for a year, the rest
`no-cache`) and hash. `lambda-app` derives `<build>/ui` from the API function's artifact path
(`<build>/<function id>/...`). Without `aliases` the distribution uses the default CloudFront
domain and certificate. With `aliases` (exact host names, at most 10) it needs `certificate_arn`,
an existing ACM certificate **in us-east-1** (the only region CloudFront reads; the stack and the
module both reject any other), served over SNI with TLS 1.2 or newer; `waf_acl_arn` optionally
attaches an existing CLOUDFRONT-scope WAFv2 web ACL (also us-east-1). No certificate, validation
record or DNS record is created: point a CNAME or alias at the `domain_name` output yourself.
Outputs: `domain_name` (the UI URL),
`distribution_id`, `bucket_name`; `lambda-app` re-exports them as `ui_domain_name`,
`ui_distribution_id`, `ui_bucket_name`.

## Application Load Balancer exposure (lambda-app, alb-lambda-target)

`alb` (listener ARN, host, priority 1 to 50000, optional `auth`) puts the API function behind an existing
Application Load Balancer HTTPS listener through `../alb-lambda-target`: a Lambda target group (multi-value headers
on), the `elasticloadbalancing.amazonaws.com` invoke permission scoped to that target group, the function as the
target and, with `auth`, one listener rule (host-header condition, then `authenticate-cognito` or
`authenticate-oidc` with unauthenticated requests sent to sign in, then a forward). The load balancer, listener,
certificate and DNS are never created, and a listener that is not HTTPS is refused. The API must be a function
without ingest, which keeps its own function URL. With `auth_config.proxy` and `alb.derive_proxy_signer` (the
default) the module sets the proxy `signer` to the listener's load balancer ARN. `alb_oidc_client_secret` is
sensitive and, being part of the rule's action, lands in Terraform state (an owner-approved exception); with no `auth`
no rule exists and `alb_target_group_arn` is the operator's to forward to. `ui` is served through the load balancer
(`ui.cdn` cannot be combined with `alb`, and the API function URL may then be `AWS_IAM`). Outputs:
`alb_target_group_arn`, `alb_load_balancer_arn`, `alb_api_url`. (verify) on a real account: see `alb-lambda-target/README.md`.

## API browser access and DSNs (lambda-app)

`api_cors_origins` (exact origins, at most 20) puts a CORS block on the API function URL
(`GET`, `PUT`, `POST`; `authorization`, `content-type`; exposes `link`; max age 86400; no
credentials). The API must be exposed by a function that does not also expose ingest, whose URL
already carries the public ingest policy. The application adds no CORS headers on Lambda.
`ingest_public_url` is delivered to the functions that expose the API as
`ERRTRAQ_PUBLIC_INGEST_URL` so the key list shows DSNs; it is operator-supplied because the ingest
function URL output cannot feed the function's own environment.

`public_api_url` (an origin: scheme and host, no path) is delivered the same way as
`ERRTRAQ_PUBLIC_API_URL` (to the API and, for alert links, the notifier function); the API then builds `Link` headers, issue permalinks and the chunk-upload
URL from it instead of the request URL, which behind CloudFront is the function URL host. It comes
from configuration only: the distribution forwards viewer headers to the API, so a value taken from
`X-Forwarded-Host` could be chosen by the client. The stack sets it from `publicApiUrl`, else
`https://<first ui alias>`. The environment variables of one function share Lambda's 4 KB: the
platform adds the adapter bindings, `ERRTRAQ_AUTH_CONFIG` (at most 3072 bytes), the public ingest URL
and the public API URL (each at most 256 bytes) and refuses a stack that exceeds 4096.

## Sign-in settings (lambda-app)

`auth_config` (any object, optional) is the platform's `oidc` and `proxyAuth` settings. It is
delivered as JSON in `ERRTRAQ_AUTH_CONFIG` to the functions that expose the API, so the API can
verify OIDC Bearer JWTs and signed proxy assertions (see `ARCHITECTURE.md`, "Sign-in"). The
platform rejects a configuration whose JSON exceeds 3072 bytes (and the module validates the same
bound), because Lambda limits all environment variables of a function to 4 KB together. Only
`variable` references can appear in it, for issuer, audience, signer and team.

The API function needs outbound access to the identity provider (discovery and JWKS) unless the
JWKS is given inline (`jwks`). In a VPC without a NAT gateway use inline `jwks`, accepting that a
key rotation then needs a redeploy; otherwise keep the NAT route to the provider. An AWS ALB
assertion needs egress to `public-keys.auth.elb.<region>.amazonaws.com`, Google IAP to
`www.gstatic.com`.

`private-network` (KV slice 3) creates a VPC for the functions that hold the KV: private subnets in two zones, S3 and
DynamoDB gateway endpoints, SQS and Secrets Manager interface endpoints and an ingress-free function security group. No
NAT gateway unless `nat = true` (about 33 USD per month plus traffic); functions in the VPC otherwise have no internet
egress. `lambda-app` takes a per-function `vpc` flag (default true) so only some functions join the VPC.
