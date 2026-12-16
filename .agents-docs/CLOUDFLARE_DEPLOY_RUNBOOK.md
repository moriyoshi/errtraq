# Cloudflare Workers deployment runbook (operator)

Status: prepared in M6i (2026-11-28). Run 1 on 2026-12-01 (stack `cfv1`, `workers.dev` routes, owner's disposable account;
an agent ran it with the owner's explicit approval): sections 1 to 7 and 11.1 to 11.3 done, 11.4 partly (probe, apply, end to
end, erasure), see the JOURNAL entries of that date. **No agent runs anything in this document without the owner's explicit approval**: it touches
a real Cloudflare account. It is the operator procedure for deploying an Errtraq stack on Workers (D1, Queues, R2), plus the verification list
(section 11) that the emulated run (`CLOUDFLARE_EMULATOR_GAPS.md`) cannot give. It is the Cloudflare analogue of
`M3H_RUN3_PLAN.md` and `G8_RUN1_PLAN.md`. Use a disposable account or zone first.

Example stack files: `stacks/cloudflare.ts` (base), `cloudflare-bootstrap.ts` (adds the bootstrap Worker), `cloudflare-erasure.ts`,
`cloudflare-ui.ts` and `cloudflare-archive.ts`. Copy one into your own project and replace the placeholder `accountId`,
hostnames and zone ids; the examples validate with placeholders only.

## 1. Prerequisites

- A Cloudflare account on a plan that allows Workers, D1, R2 and Queues (Queues needs the Workers Paid plan), and a zone whose
  DNS Cloudflare serves for the custom hostnames (or `workers_dev` exposure with an account subdomain).
- An API token for Terraform in `CLOUDFLARE_API_TOKEN`, with Workers Scripts Write, D1 Write, Workers R2 Storage Write, Queues
  Write, Workers Routes or custom domain edit on the zone and, for the UI, Access edit; plus, for the archive, R2 Data Catalog
  write. The modules take no credential themselves. Terraform state and the token are yours to keep safe.
- On a new account, two dashboard steps the API cannot do: enable R2 (until then every R2 call fails with "Please enable
  R2 through the Cloudflare Dashboard"), and open Workers & Pages once to create the account's `workers.dev` subdomain
  (`GET /accounts/<id>/workers/subdomain` returns it; it is the `workersDevSubdomain` value). An account-owned API token
  verifies at `/accounts/<id>/tokens/verify`, not `/user/tokens/verify`.
- Node `^22.18.0 || >=23.6.0`, pnpm, Terraform (the modules are validated at provider `cloudflare/cloudflare` 5.29.0, pinned `~> 5.29`).
- Decide up front, because they are immutable in practice: D1 `primary_location_hint` or `jurisdiction`, the R2 `location` and
  `jurisdiction`, the stack name (resource names derive from it), and `protection = "production"` (default, `prevent_destroy`) or
  `disposable`.

## 2. Build

```sh
pnpm install --frozen-lockfile
pnpm build
# For a stack with the UI (cloudflare-ui.ts): build the UI first; the proxy sign-in needs VITE_ERRTRAQ_AUTH=proxy.
VITE_ERRTRAQ_AUTH=proxy pnpm --filter @moriyoshi/errtraq-ui build
pnpm exec errtraq build --stack <your-stack>.ts
```

`errtraq build` writes one ES module bundle per Worker role under `dist/<stack>/` (and copies the UI next to them). Check each
bundle is under the Workers size limit (the emulated run prints "Worker bundles (bytes, gzipped)").

## 3. Generate and validate the Terraform root

```sh
pnpm exec errtraq infra generate --stack <your-stack>.ts
pnpm infra:validate          # offline: terraform validate and test with mock providers
cd infra/generated/<stack>
terraform init
terraform plan -out plan.tfplan -var public_ingest_url=https://ingest.example.com   # plus the stack's other variables
```

Read the plan before applying. Expect: D1 databases (`store`, `kv`), the R2 bucket and its lifecycle rules, queues (and DLQs),
Worker scripts, custom domains or `workers.dev` routes, cron triggers. Nothing in the plan should contain a secret value.

## 4. Apply order

One root, one `terraform apply`; Terraform orders the dependencies itself: D1 and R2 and queues first, then the Worker
scripts (their bindings need the database ids, bucket names and queue names), then the consumers (which need an existing
script), domains and cron triggers. If you want a staged first apply on a fresh account (recommended once, to surface the
unverified ordering items of section 11):

1. `terraform apply -target=module.<d1 modules> -target=module.<r2 module> -target=module.<queues module>` for the
   stateful resources (find the module addresses in the plan).
2. A full `terraform apply`.
3. Record the outputs: `ingest_url`, `api_url`, `bootstrap_url` (when the bootstrap role is deployed), `script_names` and
   `secret_names`. The root has only the outputs the stack declares in `outputs`; the example stacks declare them (run 1
   found they did not).
4. A second `terraform plan` must report no changes (run 1 fixed three perpetual diffs in 8577b8c).

New `workers.dev` routes and cron triggers take time to reach the edge: in run 1 the api and bootstrap hostnames answered
a plain `error code: 1042` 404 for about 9 minutes (ingest worked at once), and the first `*/5` tick did not fire.

Stateful resources are created with `prevent_destroy` in production mode. Terraform sets no `secret_text` binding;
`keep_bindings = ["secret_text"]` on each script stops later applies from removing the ones you set below.

## 5. Set the secret bindings (not Terraform)

`terraform output -json secret_names` lists, per Worker, the `secret_text` bindings that Worker needs. The Worker script name is
`<stack>-<function id>` (the `script_names` output). Set each binding with `wrangler` or the Workers API, never in a file in the
repository, and never echoing the value into shell history (read it from a prompt or a secrets manager):

```sh
npx wrangler secret put <NAME> --name <script-name>
# or: PUT /accounts/<account>/workers/scripts/<script-name>/secrets  with {"name", "text", "type": "secret_text"}
```

| Secret | Set on | Value |
| --- | --- | --- |
| `ERRTRAQ_BOOTSTRAP_TOKEN` | the `bootstrap` Worker | A random bearer token of at least 32 characters (for example `openssl rand -base64 48`). Keep a copy for section 7: the CLI reads it from the environment. Without it (or shorter) the Worker answers 503. |
| Pepper secrets (for example `ERRTRAQ_SECRET_PEPPER_1`) | every Worker named in `secret_names` (erasure stacks) | A random secret per pepper id declared in `subjectIndex.peppers`; the name is that pepper's `secretId`. Losing or changing a pepper makes existing subject-index entries unreadable: rotate by adding a pepper id, never by editing one. |
| Suppression secret (for example `ERRTRAQ_SECRET_ERASURE`) | every Worker named in `secret_names` | A random secret; the name is `suppressionSecretId`. |
| Alert channel secrets (for example `ERRTRAQ_SECRET_ALERTS_OPS`) | the `notifier` Worker only (alerts stacks) | The destination URL of a channel (and, for a webhook, its signing secret), one secret per `urlRef` and `signingSecretRef` of the stack's `alerts.channels`; the name is the reference. The URL must be https, a public host name, no credentials; a Slack, Discord or Teams incoming-webhook URL is itself the secret. No other Worker holds them. |
| `ERRTRAQ_ARCHIVE_CATALOG_TOKEN` | `archive` (a token that can write the catalog) and `api` (a read-only token) | R2 Data Catalog API tokens (section 8). Set a different token per Worker. |

A new secret reaches the Worker's instances gradually: in run 1 one `migrate` passed and the next `bootstrap` still got
503 "no token" for about a minute. Retry.

Auth configuration (`ERRTRAQ_AUTH_CONFIG`, from the stack's `issuers` and `proxyAuth`) is a plain variable, not a secret: it
carries public keys and rules only. Check that `secret_names` lists no binding you have not set: while one is missing, that Worker
answers 503 to every request and logs only "Initialization failed" (the deployed plan checks every `secret_names` entry at
start; run r1216c, 2026-12-16). Re-run `terraform plan` after setting them: it must show no change to bindings.

## 6. Health

```sh
curl -i https://<ingest host>/_errtraq/health        # 200
curl -i -X POST https://<bootstrap host>/_errtraq/migrate    # 401 without the token
```

Before the route has propagated both answer Cloudflare's plain-text 404 (`error code: 1042`); before the secret is live
the second answers 503.

## 7. Migrate and bootstrap

D1 is reachable only from inside Cloudflare, so migration and bootstrap run through the bootstrap Worker, which migrates the
store and the KV (`store.migrate()` and `kv.migrate()`) and then bootstraps idempotently. Both calls use the bearer token of
section 5 from `ERRTRAQ_BOOTSTRAP_TOKEN` and the bare HTTPS URL of the bootstrap Worker (`bootstrap_url`).

```sh
export ERRTRAQ_BOOTSTRAP_TOKEN=<the token>        # from your secrets manager, not typed into history
pnpm exec errtraq migrate --stack <your-stack>.ts --service-url <bootstrap_url>
pnpm exec errtraq bootstrap --remote --stack <your-stack>.ts --service-url <bootstrap_url> \
  --org <org slug> --project <project slug> --ingest-url <public ingest origin, https>
```

The bootstrap prints the project's DSN (the project key is public by design). A deployment has exactly one bootstrap identity: a
second run with the same inputs returns the same DSN; different inputs are rejected ("Bootstrap secret does not match this
deployment"). Re-running `migrate` is the recovery for an interrupted first migration. After bootstrap, remove the
`bootstrap` entry from `exposure` (and the `bootstrap_url` output) and apply: the Worker keeps its secret and has no public
route (run 1: subdomain `enabled: false`, public 404, `secret_text` still bound). Or remove the role, or keep it on an
operator-only hostname.

## 8. The first SDK event

Use the printed DSN in any Sentry SDK, then read the issue through the API Worker with a JWT from one of the stack's issuers
(`errtraq token mint`, see the README) or through the UI:

```sh
# Node, for example: Sentry.init({ dsn }); Sentry.captureException(new Error("first event")); await Sentry.flush(5000)
curl -H "authorization: Bearer $TOKEN" https://<api host>/api/0/projects/<org>/<project>/issues/
```

Expect the issue within a few seconds (queue batch wait plus consumer). If none appears, check in order: the ingest Worker's
logs (`wrangler tail`), the queue's backlog and DLQ in the dashboard, the consumer Worker's logs, then D1.

### Dead-letter queues

Each queue's dead-letter queue has an HTTP pull consumer (`dlqPull`, default true), so no deploy step changes: the next apply
creates it. The cron Worker holds a producer binding `ERRTRAQ_DLQ_<KEY>` to each dead-letter queue and, on the `*/15` tick,
logs the error `Dead-letter queue is not empty` (fields `queue`, `backlog`, `oldestMessageTimestamp`) while one holds messages;
alert on it in Workers Logs. The check relies on the Queues binding's `metrics()` call, which has only been exercised against
Miniflare: confirm it on the first real deploy by sending a message to a DLQ (or `retry()` a message past `max_retries` on a
disposable stack) and watching the cron Worker's logs at the next tick. To move messages back, with the same
`CLOUDFLARE_API_TOKEN` as Terraform: `errtraq queue replay-dlq --stack <file> --queue notifications` (dry run), then `--execute`.
A dry run pulls and returns the messages, which uses one of each message's attempts (the pull consumer allows 100).

### Enabling the UI and Access

With a stack that sets `ui` (see `cloudflare-ui.ts`): the UI is served as static assets of the API Worker. Create a Cloudflare
Access application for the API hostname (Zero Trust), copy its AUD tag and your team name into the stack variables
`access_audience` and `access_team`, and set `proxyAuth.maxLifetimeSec` to match the Access session length (Access sessions can
last a month; the limit is 30 days). It must not be shorter: an Access assertion's `exp - iat` is the session length, and the
Worker refuses any assertion whose lifetime exceeds `maxLifetimeSec`, so a shorter value refuses every request (run 1: a 30m
session against 900 s answered 401 to fresh sign-ins). Re-apply. The Worker verifies `Cf-Access-Jwt-Assertion` against
`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`. Without Access, drop `proxyAuth` and sign in with a JWT issuer.
List every browser origin in `apiCorsOrigins` if the UI is served from another origin, and turn on the Access application's
`options_preflight_bypass` (CORS settings, "Bypass options requests to origin"): otherwise Access answers every preflight with
its own 403, even one carrying a service token (run 1). Programmatic API clients behind an Access application need an Access
service token or a bypass policy; the platform has no separate split. A service token's assertion has no `email`: grant it on
`claim: "common_name"` with the token's client id as the value.

Rotating the Access signing key (Zero Trust settings, or `POST /accounts/<id>/access/keys/rotate`) ends every session at once:
Access itself sends the old cookie to the sign-in page, so the Worker never sees a stale assertion. In proxy mode the UI turns
that redirect into one reload and the user signs in again. For roughly 45 to 60 s after a rotation Access signs with the new key
before `/cdn-cgi/access/certs` publishes it, so new sign-ins get 401 from the Worker until it refetches (at most once a minute
per instance). Rotate outside busy hours, or leave it to the automatic rotation.

### Enabling the archive

With a stack that sets `archive: r2CatalogArchive(...)` (see `cloudflare-archive.ts`): the apply creates the `<stack>-archive`
bucket and enables its R2 Data Catalog, and adds the `archive` Worker. Then:

1. Run the owner-run probe (`M6K0_PROBE_RUNBOOK.md`) once, to confirm the catalog URI, warehouse and location forms. If they
   differ from the module's derived defaults, set `catalog_uri`, `warehouse`, `locationBucket` or the `locations` mapper and
   re-apply.
2. Create two catalog API tokens (write for `archive`, read-only for `api`) and set `ERRTRAQ_ARCHIVE_CATALOG_TOKEN` on each
   Worker (section 5). Run 1 scoped them to `com.cloudflare.edge.r2.bucket.<account>_default_<stack>-archive` with "Workers
   R2 Data Catalog Write" plus "Workers R2 Storage Bucket Item Write" (archive) and the two "Read" groups (api), the catalog
   group also on the account; the read token gets 403 on any create. The account grant is required: run r1216c's
   bucket-only tokens passed `GET .../v1/config` but got 403 "Insufficient permission for R2 Data Catalog Warehouse" on
   every namespace and table call, and the archival run failed (`loadTable failed (403)`). An account token that may create tokens can mint them
   with `POST /accounts/<id>/tokens`.
2a. Turn the catalog's compaction off (`POST /accounts/<id>/r2-catalog/<stack>-archive/maintenance-configs` with
   `{"compaction":{"state":"disabled"}}`): a new catalog has it on, and R2 refuses the `write.metadata.metrics.*` properties
   that would keep subject values out of manifests another writer produces (ARCHITECTURE, "No subject bounds in metadata").
   Terraform does not fight it (`maintenance_config` is computed). The catalog setting does not reach a table: the
   `events` table that the first append creates has compaction **enabled** in its own config (run 1, 2026-12-03, catalog
   disabled at the time). After the first archive run, turn it off on the table too
   (`POST .../r2-catalog/<stack>-archive/namespaces/<ns>/tables/events/maintenance-configs`, same body) and check
   `GET` on that path shows `"next_eligible_reason": "disabled"`.
3. Give the project a `retentionDays` shorter than the age of some events (see the retention setting in `ARCHITECTURE.md`),
   so that they move to the archive; confirm a federated read through the API returns an archived event.

## 9. Operations

- Re-deploy: `pnpm build`, `errtraq build`, `errtraq infra generate`, `terraform plan`, `terraform apply`. A bundle change updates
  the script (the `content_sha256` changes); a UI change with an unchanged bundle needs the `ERRTRAQ_UI_ASSETS_SHA256`
  variable to change (the module computes it).
- Do not turn on Smart Placement for an Errtraq Worker in the dashboard or by API: with provider 5.29 every later
  `terraform apply` that updates that script then fails ("failed to serialize multipart http request", the placement
  `target`), and an apply that does go through resets placement to none (run 1, 2026-12-02; `TODO.md`).
- Rotating the bootstrap token: `wrangler secret put ERRTRAQ_BOOTSTRAP_TOKEN` again; the CLI's environment variable follows.
- Logs: `ERRTRAQ_LOG_LEVEL` is a plain variable; use `wrangler tail <script-name>`.

## 10. Teardown

Production-mode D1 databases and R2 buckets carry `prevent_destroy`; destroying needs the stack changed to `disposable` (a
replacement, so only on an empty store) or the resources removed from state deliberately. For a disposable account:

```sh
terraform destroy      # buckets must be empty: delete objects first (wrangler r2 object delete / the dashboard)
```

Then delete the Access application, the catalog tokens and the Terraform API token, and any `wrangler` login.

Run 1 destroyed and recreated `cfv1` (2026-12-02); what happened:

- `terraform destroy` with objects still in the buckets destroyed the other 24 resources, both D1 databases included, and
  stopped at the two R2 buckets (409, code 10008, "not empty"). Empty the buckets first: by then the data in D1 is gone
  anyway. After deleting the 22 objects left, a second `terraform destroy` removed the buckets and left an empty state.
- Survivors outside Terraform: the Access application (bound to the hostname), the Access service token and the catalog API
  tokens. Nothing else named after the stack remained.
- Recreate: one apply of 26 resources, no drift afterwards. Then, as on a first deploy: set every secret again (they go
  with the scripts; list each Worker's `secret_text` names before destroying), expose `bootstrap` for `errtraq migrate`
  and `errtraq bootstrap --remote`, then remove the exposure. The bootstrap creates a new DSN key (the old one gets 403);
  with the same organization and project slugs the Access grants and Errtraq JWTs (by org slug) keep working.
- The catalog tokens scoped to the bucket by name worked on the recreated bucket unchanged. The new catalog came up
  with compaction disabled and no maintenance credential (the M6k0 probe's catalog, enabled by API, had compaction
  enabled); check `maintenance-configs` after every recreate rather than assume either.
- **The catalog outlives the bucket.** Destroying `cloudflare_r2_data_catalog` only disables it: the recreate enabled
  the same catalog (`81344f84-ed54-...`, same id before and after) with the old `errtraq.events` table, whose metadata
  points at objects deleted with the bucket. Every operation that reads past the table head then fails
  (`BlobCorruptError: Missing object .../snap-....avro`): the hourly `retention` job threw from the first `:15` tick,
  and the first `append` would fail too, because `ensureTable` sees a table and creates none. Before destroying, drop
  the tables (`DELETE <catalog>/v1/<prefix>/namespaces/<ns>/tables/<table>` with the write token); after a recreate,
  list `<catalog>/v1/<prefix>/namespaces/<ns>/tables` and drop any table older than the bucket.

Run 1's final teardown (2026-12-04) in that order, with nothing left but the Terraform API token:

1. Drop the catalog's tables, then the namespace (`DELETE .../namespaces/<ns>`, 204), with the write token.
2. Empty both buckets (`DELETE /accounts/<id>/r2/buckets/<bucket>/objects/<key>`, keys with `/` unescaped).
3. `terraform plan -destroy -out=...` (it still needs every required variable), show it, apply it: 26 destroyed, empty
   state, and the catalog `inactive`.
4. Delete the catalog tokens, the Access application and the Access service token. The catalog vends the calling
   token's own R2 key (its access key id is that token's id, with no session token), so deleting a catalog token
   revokes every key the catalog vended for it.

An account API token with R2 Data Catalog permission reaches any catalog in the account, which is how buckets outside the
catalog tokens' scope get their tables dropped. Its `GET <catalog>/v1/config` needs
`?warehouse=<account id>_<bucket>` and answers with the `prefix`. `POST /accounts/<id>/r2-catalog/<bucket>/disable`
answered with an empty body. The catalog read `inactive` afterwards, and deleting the bucket did not need it.

## 11. Real-account verification list (the M3h / G8 analogue)

Items the emulated run cannot prove (from the M6g, M6h and M6k5 follow-ups in `TODO.md` and `CLOUDFLARE_EMULATOR_GAPS.md`).
Record each outcome as a dated `JOURNAL.md` entry; expected results are in the right column.

### 11.1 Terraform and provider (M6g)

| Check | Pass |
| --- | --- |
| First apply on a disposable account, staged as in section 4 | Applies cleanly; no consumer or DLQ ordering error; a second plan is empty. |
| `keep_bindings = ["secret_text"]` | After setting a secret and re-applying with a changed bundle, the secret is still bound (the Worker still authenticates the bootstrap call). |
| `content_sha256` format | The provider accepts `filesha256` output as given; an unchanged bundle plans no change. |
| `workers.dev` and custom-domain exposure | Both route to the right Worker; hostnames in `*_url` outputs resolve. |
| Provider 5.29 behaviours: `cloudflare_d1_database` `num_tables` deprecation, `prevent_destroy` literals | No new deprecation failure on `plan`. |
| Startup CPU and bundle size of the roughly 1 MB bundles | No "script startup exceeded CPU time limit" on any Worker; record `cpu_ms` headroom. |

Run 1 (2026-12-01): all pass on `workers.dev` routes, after 8577b8c fixed three perpetual diffs (R2 lifecycle rule order,
D1 `read_replication`). Bundles about 1.0 MB raw, 250 KB gzipped; CPU p99 at most 70 ms per Worker. `keep_bindings` held
across a re-upload of every script (metadata change, same bundle code). Custom domains not tried (no zone).

### 11.2 Data plane (M6c to M6g)

| Check | Pass |
| --- | --- |
| 500 concurrent events for one issue through the ingest URL (Node SDK or a script), both `direct` queue mode | Issue `count` is exactly 500; no lost events; D1 batch conflicts, if any, are retried. |
| Queue redelivery: stop the consumer (a bad deploy or paused delivery), send events, resume | Every event recorded once; redeliveries idempotent on `eventId`; nothing stuck in the DLQ. |
| Queue consumer concurrency and cron wall time | Tune `max_concurrency`, `maxBatchWaitSec` and `DEFAULT_CRON_BUDGET_MS` from the observed values; record them. |
| Large envelope (over the queue message limit) | Goes through R2 overflow; recorded; the R2 object is deleted by retention or erasure. |
| Duplicate event id replay | Count unchanged. |
| D1 limits: a very large event, many statements in one batch | Within the documented limits or rejected with a clear error, never silently truncated. |
| Cron jobs | Each schedule fires on time; retention and housekeeping run once per tick under the lease. |

Run 1 (2026-12-01): the default ingest limit held at exactly 60 of 500 concurrent requests; with the limit off 500
concurrent events counted exactly 500 (no D1 conflicts surfaced); paused delivery then resume recorded every event once,
DLQ untouched; duplicate ids counted once; events over 128,000 bytes go to R2 (D1 keeps a 320-byte row), 2 MB gets 413;
500 distinct issues in one burst all created. Cron: each schedule once per tick, 0 to 3 s late. The stack has no archive,
so no cron lease applies (that is 11.4). Defaults kept (`batch_size` 10, `max_wait_time_ms` 5000, automatic concurrency).
**Open**: R2 overflow deletion by retention (needs `retentionDays` 1 set in the D1 `projects` row and a day's wait).

### 11.3 UI, Access and CORS (M6h)

| Check | Pass |
| --- | --- |
| A changed UI file with an unchanged bundle | New assets are uploaded after the `ERRTRAQ_UI_ASSETS_SHA256` variable changes (and, if possible, whether the provider re-reads the directory without it). |
| `assets.config.headers` on the shell fetched through the `ASSETS` binding | The security headers are present on the served `index.html`. |
| Missing static file | A 404 for `/assets/missing.js`; the shell only for `Accept: text/html` navigations. |
| Access key rotation | Rotating the Access signing key leaves existing sessions valid and new ones work (the Worker refetches `/cdn-cgi/access/certs`). |
| Access session length | A session older than `proxyAuth.maxLifetimeSec` is refused. |
| CORS preflight from `apiCorsOrigins` through Access | The preflight succeeds or the documented bypass is needed; record which. |

Run 1 (2026-12-01; Access application `cfv1-api` on the api `workers.dev` hostname, which Access gates like a custom domain):
- UI change: a changed shell with an unchanged bundle plans a change to the api script only and is served after the apply
  (`/` within about 10 s, edge revalidation). Provider 5.29 also detects it on its own: its computed
  `assets.asset_manifest_sha256` changes, so `ERRTRAQ_UI_ASSETS_SHA256` is redundant but harmless.
- Headers: `index.html` at `/` and through the binding at deep links carries the three `_headers` headers; hashed assets
  are `immutable`. The Worker does not add them itself.
- Missing file: `/assets/missing.js` is a 404; with `Accept: text/html` it is the shell, by design (the shared handler rule).
- Access first refused every token: `fetch(..., { redirect: "error" })` is a TypeError on workerd, so every remote key
  fetch failed (inline-JWKS issuers were unaffected). Fixed in 76caf41 (`redirect: "manual"`).
- Session length: `exp - iat` equals the Access session length, so `maxLifetimeSec` below it refuses every request, and a
  session older than `maxLifetimeSec` is already expired at Access. Pass with the two equal (900 s).
- Rotation: existing sessions end at Access (302 to the sign-in page, cookie and navigation alike; the UI reloaded to the
  login page); new sessions got 401 for about 45 s, until the certs published the new key, then 200. The pre-published second
  key in the certs was not the one Access switched to, and the previous key left the certs at once.
- CORS: the documented bypass is needed. Without `options_preflight_bypass` Access answers 403 to every preflight; with it the
  Worker answers 204, `Access-Control-Allow-Origin` only for a listed origin, and real requests stay gated.

### 11.4 Archive (M6k5, with the M6k0 probe)

| Check | Pass |
| --- | --- |
| The probe's answers recorded (catalog URI, warehouse, location URI form, commit validation, stale requirement, v3 and DV support) | `M6J_WORKERS_ARCHIVE.md` section 1.5 and `M6_PLAN.md` updated; add a `LocationMapper` if the URI is not `s3://<bucket>/...`. |
| `cloudflare-archive` apply on a disposable account | Catalog enabling, `secret_text` keeping and the archive queue consumer order work in one apply. |
| End to end | An event past `retentionDays` moves to the archive and is served by the API from there. |
| Erasure by subject | The subject index finds the events; `hardErase` removes them from the archive; verify by reading the data files. |
| Catalog maintenance | Enabling R2's own compaction and expiry does not break reads, deletes or the sweep (the probe's `stale-requirement` and `commit-validation` answers decide fencing). |
| Orphan grace | The store's grace (fixed at creation) exceeds the Workers invocation budget plus the lease; nothing in-flight is swept. |
| Cost | Record Class A and B operations and catalog operations for a day of traffic. |

Run 1 (2026-12-01; the archive added to `cfv1`, which had run with a shared queue):
- Probe: run `cf02` answered every question but the maintenance ones (M6J 1.5); the location form needs no mapper. It
  found that R2 refuses every `write.metadata.metrics.*` table property; the R2 archive now creates the table without them
  (5811d2a) and keeps compaction off (owner's decision). `M6_PLAN.md` is not updated yet.
- Apply: catalog enabling, `keep_bindings` (the two catalog tokens survived every later apply) and the archive queue's
  consumer worked. Switching `shared` to `per-topic` failed (11005, a bound queue cannot be deleted; Terraform destroyed
  the old consumer and DLQ first); fixed for later deployments in dddf472, finished by hand here (`state rm`, apply,
  delete).
- End to end: 1,171 events backdated two days moved to the archive at the next `0 * * * *` tick within a minute, as one
  v3 append (one data file); the API served archived events, the 200 KB overflow event included, and R2 overflow objects
  were deleted. Reads touching the archive took 5 to 7 s (hot reads about 3 s); profiled on 2026-12-02 (`TODO.md`,
  "Cloudflare run 1 follow-ups"): one archived event costs 8 sequential round trips of about 200 ms, and the issue list
  (100 issues, all archived) took 61 to 74 s.
- Erasure: an `email` erasure purged the hot events through the subject index but masked nothing in the archive and moved
  on to `archive-erased` (request `e18c0ee2`, left to finish): with the default `raw` storage the archive holds plaintext
  and the selector held only HMAC digests. Fixed in 1298aed; the retest (`fdf7c59f`, stored `" Subject2@CFV1.invalid "`,
  erased as `Subject2@cfv1.invalid`) masked 3 rows (`delete` snapshot tagged with the erasure id), rewrote them (`replace`),
  the API answered 404, a bystander 200. An `eventIds` erasure passed the same way. The decode scan (`scanTableForSubject`
  over the S3 API) found the subject only in the masked original data file until `expireSnapshots` ran (run by hand with
  cutoff now, as the request's own `done` step does after the main queue's 4-day retention plus 1 h or a
  `confirm-drain`), then nowhere in 17 objects.
  Before erasure the subject was in the data file only, never in a manifest, without the table properties.
- Proxy-mode clients need `X-Errtraq-Csrf: 1` on writes (a 403 "CSRF check failed" otherwise), and the erasure scopes in
  the grant: with Access in front, a valid assertion takes precedence over a Bearer token.
- Orphan grace (2026-12-03, by the deployed values): the `archive` Worker has `cpu_ms` 300000, so its budget is 300 s,
  its lease 600 s and the cron sweep's grace 1,200 s (lease plus the 10-minute margin); the store's own expiry grace is
  `orphanGraceMinutes` (60). A queue consumer or cron invocation stops at 15 minutes of wall time (Workers limits page),
  so no upload of a live invocation reaches either grace. R2's snapshot expiry never removes orphans ("Files that were
  not previously referenced by a snapshot will not be cleaned up"), so the store's sweep is the only one.
- Catalog maintenance (started 2026-12-03 on the recreated stack): catalog credential set to the `archive` write token,
  snapshot expiry enabled with `min_snapshots_to_keep` 1 and `max_snapshot_age` `1h` (both must hold for a snapshot to
  go), compaction left off. R2 deletes the data files of the snapshots it expires. Pass when reads, an erasure and the
  sweep work after R2 has expired snapshots; checked once the archive table exists again.
  R2 runs maintenance well behind the `interval` (`GET .../tables/<table>/maintenance-runs` lists the runs): the
  table's first run came at 10:39Z, an hour and a half after the table was created, and the next was still not run 15
  minutes past its `next_eligible_at`.
- Recreated stack (2026-12-03): the 160-event batch moved to the archive at the 17:00Z tick as one append (one data
  file; the D1 `events` table empty afterwards); the API served the issue list (56 issues, about 2 s), per-issue events
  (5, 100 and 1, the triple-sent event once) and the 200 KB event. Two `email` erasures (`324f9e50`, and `4d2bcf88`
  given as `Subject2@cfv1.invalid` for the stored `" Subject2@CFV1.invalid "`) reached `archive-erased` in 9 minutes:
  a `delete` and a `replace` each (160 to 155 to 152 rows), every subject event 404, bystanders 200. Before snapshot
  expiry the decode scan found the subjects only in the two data files the rewrites dropped, in no manifest.
- Cost (2026-12-02 16:40Z to 2026-12-03 16:40Z, 160 events and the idle schedule): Workers about 930 invocations;
  D1 `store` about 3,000 read and 700 write queries; Queues about 590 operations; R2 about 920 Class A (424 of them
  `ListObjects` on the blob bucket, mostly the 5-minute `staged-recovery`) and 390 Class B. All inside the free
  allowances; the idle schedule alone costs about 13,000 Class A a month. Catalog operations are not in the GraphQL
  datasets queried (`r2OperationsAdaptiveGroups` shows only bucket actions).
- Catalog maintenance passes (2026-12-03, expiry only; compaction stays off by the owner's decision, so R2's compaction
  is not verified): R2's run at 18:39Z (33 minutes past `next_eligible_at`) expired 5 snapshots and kept the current
  one, deleted the two data files the erasures had dropped, and left no subject value in the 17 objects (decode scan).
  The API reads (issue list, event lists, the 200 KB event) and the erasures' 404s held afterwards, and the store's
  own housekeeping (hard retention, its expiry and the orphan sweep) at 19:15Z succeeded on the table R2 had expired.
- **Open**: none in 11.4 (compaction not verified, by decision).
