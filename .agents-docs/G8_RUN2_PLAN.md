# G8 run 2: Cloud SQL, private IP, and the side experiments

G8c changed the defaults after this run: invoker accounts are stack-specific, consumer, record and cron use internal ingress, Cloud SQL instance caps are lower, and Terraform no longer restores the Pub/Sub token-creator grant. Probes accept `--push-service-account-id`, `--scheduler-service-account-id` and `--max-instances` when those defaults are overridden.

Status: pre-run build done (G8b, 2026-11-26), run pending. Written without any cloud access: the probes and
helpers below are unit tested offline against mocked `fetch`, and nothing in this plan has been executed
against a real project. The operator (Claude Opus with the owner) runs it. Read `G8_RUN1_PLAN.md` first: this
plan only states what differs, and refers to its sections for the shared machinery (probes, scrubbing, image,
plan review, failure handling).

Scope of run 2 (owner decisions, not re-opened here):

1. The Cloud SQL for PostgreSQL instance is created by the operator with gcloud, outside Terraform, before the
   apply: smallest shared-core tier, `cloudsql.iam_authentication=on`, no backups, deleted in the teardown.
   The stack only attaches to it; the module never creates an instance.
2. Both connectivity variants: (A) public IP without authorized networks and Cloud Run's built-in unix socket
   proxy; (B) private IP over Direct VPC egress with TCP and the pinned server CA. The network pieces (VPC,
   subnet, private services access range) are operator gcloud setup too, each a leftover to remove.
3. Side experiments: Firestore TTL deletion lag (plant at the very start), the Pub/Sub service agent token
   creator experiment (G8_RUN1_PLAN 6.4a), and a push envelope capture (debug log of field names only).
4. Long applies use application default credentials, not `GOOGLE_OAUTH_ACCESS_TOKEN`; the run records whether the
   unexplained run 1 401 recurs.

The Firestore store of run 1 is not used: the active store is Cloud SQL. Firestore remains only the KV (rate
counters), which is also where the TTL document lives. Pub/Sub, GCS, Cloud Run, Scheduler and Secret Manager are
the same as run 1, so the run 1 probes apply to the non-store parts unchanged (section 6.2).

## 1. Prerequisites

### 1.1 Tools on the operator machine

As run 1 (Node, pnpm, Terraform 1.9 or newer, gcloud, a Docker daemon for the image). New: nothing is required
beyond gcloud for the instance and network. Optional, for the grant inspection of 6.8: the Cloud SQL Auth Proxy
(v2) and a `psql` client. The Auth Proxy reaches a public IP instance through the Admin API with an ephemeral
client certificate, so it works with no authorized networks; it does not need an allow-list entry and must not
get one. Do not use `gcloud sql connect` (it temporarily allow-lists the operator address).
`pnpm install --frozen-lockfile && pnpm build` first.

### 1.2 APIs: the run 1 list plus

| API | Why |
| --- | --- |
| `sqladmin.googleapis.com` | the instance, its users (Terraform creates one IAM database user per function account), the probes' reads, the Cloud Run socket proxy |
| `compute.googleapis.com` | variant B: the network, subnet and the address range; Direct VPC egress |
| `servicenetworking.googleapis.com` | variant B: the private services access peering |
| `logging.googleapis.com` | on by default; the `logs` probe reads it (the operator needs `roles/logging.viewer`) |

### 1.3 Operator setup (outside Terraform; each item is a leftover, section 9)

Placeholders: `$PROJECT`, `$REGION` (explicit, GCP_PLAN D7), `$SQL_INSTANCE` (a run specific name with a suffix:
a deleted Cloud SQL instance name cannot be reused for a while, documented behaviour not re-fetched here, so
never reuse names between runs), `$NET`, `$SUBNET`, `$PSA_RANGE`, `$SQL_ADMIN_SECRET`. Keep the socket path under
108 characters: `/cloudsql/$PROJECT:$REGION:$SQL_INSTANCE/.s.PGSQL.5432` (the adapter refuses longer).

1. Everything from run 1 section 1.3: environment, Artifact Registry repository, the operator service account
   (`ERRTRAQ_GCP_OPERATOR_MEMBER`, `ERRTRAQ_GCP_IMPERSONATE_SA`), the token creator grants for the iam probe and
   the agent experiment (the experiment needs your user to hold `iam.serviceAccounts.setIamPolicy` on the push
   account; project owner does), the budget alert. New environment (never typed into a file):

   | Variable | Value |
   | --- | --- |
   | `ERRTRAQ_GCP_STACK` | `gcp-g8sql` (a new name: run 1 left Firestore database ids and soft-deleted roles blocked) |
   | `ERRTRAQ_GCP_STATE_DIR` | `.agents-workspace/tmp/g8sql` |
   | `ERRTRAQ_GCP_SQL_INSTANCE` | `$SQL_INSTANCE` |
   | `ERRTRAQ_GCP_VPC_NETWORK`, `ERRTRAQ_GCP_VPC_SUBNET`, `ERRTRAQ_GCP_PSA_RANGE` | `$NET`, `$SUBNET`, `$PSA_RANGE` (variant B; also make the inventory list them) |
   | `ERRTRAQ_GCP_ACCESS_TOKEN_CMD` | `env CLOUDSDK_CONFIG=$ERRTRAQ_ADC_DIR gcloud auth application-default print-access-token` (the probes rerun it every 40 minutes; export it as shown below) |
   | `ERRTRAQ_GCP_ERRTRAQ_JWKS_FILE`, `ERRTRAQ_GCP_ERRTRAQ_KEY` | AUTH-a: the API takes JWTs only. `errtraq keys generate --out .agents-workspace/tmp/g8sql/keys`, then the public key set file and the private key file (never in a cloud resource). The run stack's `errtraq` issuer (`errtraq:<stack name>`) trusts the public half; the probes mint their JWT from the private half. Not run by AUTH-a. |
   | `TF_VAR_CLOUD_RUN_IMAGE` | from the image step |
   | `TF_VAR_SQL_ADMIN_SECRET` | `projects/$PROJECT/secrets/$SQL_ADMIN_SECRET` |

   Configure the scoped `ERRTRAQ_ADC_DIR` and `GOOGLE_APPLICATION_CREDENTIALS` for the same application default
   credentials used by Terraform, then export the probe command (the directory must contain no whitespace: the
   probe splits the command on whitespace and does not run a shell):

   ```sh
   export ERRTRAQ_GCP_ACCESS_TOKEN_CMD="env CLOUDSDK_CONFIG=$ERRTRAQ_ADC_DIR gcloud auth application-default print-access-token"
   unset ERRTRAQ_GCP_ACCESS_TOKEN GOOGLE_OAUTH_ACCESS_TOKEN
   ```

   The explicit access-token variable takes precedence over the command; keep it unset so refreshes use the scoped
   credentials. Reauthenticate that scoped application default credential when required, and note every apply and
   401 time (section 5).
2. Variant B network (create before the instance, because the instance attaches to it):

   ```
   gcloud compute networks create $NET --subnet-mode=custom
   gcloud compute networks subnets create $SUBNET --network=$NET --region=$REGION --range=<a /24 range>
   gcloud compute addresses create $PSA_RANGE --global --purpose=VPC_PEERING --prefix-length=24 --network=$NET
   gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com --ranges=$PSA_RANGE --network=$NET
   ```

   Use a range that does not overlap anything in the project. Direct VPC egress needs a subnet with room for the
   instances (the docs recommend a /26 or larger; a /24 is safe). The peering and the address range are the
   slowest things to remove (section 9). The private services access range size and flag set are standard gcloud
   usage that this plan did not re-fetch; if `gcloud compute addresses create` rejects a flag, follow its help.
3. The instance (confirmed flags from the gcloud reference: `--server-ca-mode` takes `GOOGLE_MANAGED_INTERNAL_CA`,
   `GOOGLE_MANAGED_CAS_CA` or `CUSTOMER_MANAGED_CAS_CA`; `--tier`, `--edition enterprise`, `--database-flags`,
   `--no-backup`, `--network`, `--assign-ip`, `--authorized-networks`, `--ssl-mode` with `ENCRYPTED_ONLY`,
   `--availability-type zonal`, `--storage-size`, `--storage-type SSD`):

   ```
   gcloud sql instances create $SQL_INSTANCE --region=$REGION --database-version=<a current PostgreSQL version> \
     --edition=enterprise --tier=db-f1-micro --availability-type=zonal --storage-type=SSD --storage-size=10 \
     --no-backup --database-flags=cloudsql.iam_authentication=on --ssl-mode=ENCRYPTED_ONLY \
     --server-ca-mode=GOOGLE_MANAGED_INTERNAL_CA --assign-ip --network=projects/$PROJECT/global/networks/$NET
   ```

   One instance serves both variants: it has a public address (no `--authorized-networks`, so nothing can reach
   it except through the proxy mechanisms) and a private address. Shared-core tiers exist only in the
   Enterprise edition; whether `db-f1-micro` is offered for the chosen PostgreSQL major version was not checked
   (`gcloud sql tiers list` shows what the project can create). Creation takes several minutes: start it first,
   build the image meanwhile. Check the result with `node scripts/gcp-verify/sql.mjs --only instance` (section 6).
   The server CA mode of an existing instance cannot be assumed changeable (not confirmed): the shared CA test
   of 6.6 uses a second instance, created the same way with `--server-ca-mode=GOOGLE_MANAGED_CAS_CA`. The
   customer-managed mode needs a Certificate Authority Service pool and is not part of this run (open question,
   section 12).
4. The application database and the built-in administrator that the bootstrap role uses to prepare the schema
   (`cloudsqlsuperuser`, via `gcloud sql users create`, which grants that role):

   ```
   gcloud sql databases create errtraq --instance=$SQL_INSTANCE
   gcloud sql users create errtraq_admin --instance=$SQL_INSTANCE --password="$ADMIN_PASSWORD"
   printf '{"username":"errtraq_admin","password":"%s"}' "$ADMIN_PASSWORD" | \
     gcloud secrets create $SQL_ADMIN_SECRET --replication-policy=automatic --data-file=-
   ```

   Generate `$ADMIN_PASSWORD` in the shell (`openssl rand -base64 24` with the `+/=` characters removed), never echo
   it and unset it afterwards. The stack variable `SQL_ADMIN_SECRET` carries only the secret's resource name;
   the module grants the bootstrap function account accessor on exactly that secret. The secret name starts with
   `errtraq-` so the inventory lists it.
5. The instance condition of `roles/cloudsql.instanceUser` and `roles/cloudsql.client` is created by Terraform
   (`cloudsql-iam-access`); there is nothing to prepare, the `sql --only bindings` step reads it back.

## 2. The run stacks

`node scripts/gcp-verify/stack.mjs --sql socket --out .agents-workspace/tmp/g8sql` (variant A) and
`--sql private-ip` (variant B) write `stack.ts` and the `gcp-env.ts` helper into the ignored directory. Both are
derived from `stacks/gcp-cloudsql.ts` plus the run 1 changes (all six roles including `record` and `bootstrap`,
grouped recording, `protection: "disposable"`, the stack name `gcp-g8sql` with the bootstrap secret
`errtraq-bootstrap-gcp-g8sql`, the operator member) and two additions the example lacks: the `adminSecret`
(variable `SQL_ADMIN_SECRET`, delivered to the bootstrap role only) that the migration needs, and for variant B the
`vpc` block with `tcp` connection, the pinned server CA read from a file at load time and an optional `serverName`.
The Firestore store of run 1 is absent; the KV stays Firestore. Variant switches on the same stack name are in
place applies (the KV database and the IAM database users stay).

Environment read when the stack loads (nothing is written into it): `ERRTRAQ_GCP_SQL_INSTANCE`; variant B also
`ERRTRAQ_GCP_SQL_PRIVATE_IP`, `ERRTRAQ_GCP_SQL_SERVER_CA_FILE`, optionally `ERRTRAQ_GCP_SQL_SERVER_NAME`,
`ERRTRAQ_GCP_VPC_NETWORK`, `ERRTRAQ_GCP_VPC_SUBNET`. `sql --only ca` writes the CA file and a `sql.env` into the
state directory (the private address never reaches the terminal); `source` it before generating variant B.

```
node scripts/gcp-verify/stack.mjs --sql socket --out .agents-workspace/tmp/g8sql
node packages/cli/dist/bin.js validate --stack .agents-workspace/tmp/g8sql/stack.ts
node packages/cli/dist/bin.js build --stack .agents-workspace/tmp/g8sql/stack.ts --out .agents-workspace/tmp/g8sql/build
```

Both variants were validated, built and run through `errtraq infra generate` offline while writing this plan
(placeholder environment, no cloud access). The generated root has the variables `CLOUD_RUN_IMAGE` and
`SQL_ADMIN_SECRET`; variant A sets `ERRTRAQ_POSTGRES_INSTANCE`, `_DATABASE` and `_SOCKET_DIR` on every store
function, variant B sets `_HOST`, `_PORT` and `_SERVER_CA` instead and the `vpc_network` and `vpc_subnetwork`
inputs.

## 3. Image

As run 1 section 3, the same command with `--build-dir .agents-workspace/tmp/g8sql/build`. Build from a clean
worktree at a recorded commit: the CLI bundles the checkout's current sources. A global Docker `credHelpers` entry
for the registry takes precedence over a token-based `docker login`; use a separate `DOCKER_CONFIG` under the
ignored workspace, preserve the intended Docker context metadata and CLI plugins there, and verify the active
context and plugins before the push. Log in to that isolated config using a token from the same scoped application
default credentials as the probes; do not modify machine-wide Docker or gcloud settings. The image is rebuilt
because the Cloud Run entry point honours `ERRTRAQ_LOG_LEVEL` (section 6.4).

## 4. Plan and review

As run 1 section 4, with these differences (read `plan.json` with `jq`):

1. Public exposure, primitive roles, custom roles: as run 1, except there are no `gcp_g8sql_fs_store_*` roles and
   no store database; the KV roles and condition `projects/<p>/databases/gcp-g8sql-kv` remain.
2. Cloud SQL: no `google_sql_database_instance` (the module never creates one). Six `google_sql_user` resources of
   type `CLOUD_IAM_SERVICE_ACCOUNT` named after the function accounts. For each function account one
   `roles/cloudsql.instanceUser` binding with the condition naming `projects/<p>/instances/<instance>` and
   `sqladmin.googleapis.com/Instance`; variant A also one `roles/cloudsql.client` binding with the same condition,
   variant B none. No binding without that condition, none for the push and Scheduler accounts.
3. The bootstrap function account is the only one that can read the admin secret
   (`secretAccessor` on `$SQL_ADMIN_SECRET`).
4. Variant A: services with `/cloudsql` volume (`cloud_sql_instances` set to the connection name). Variant B:
   `vpc_access` with `network_interfaces` on every function and egress `PRIVATE_RANGES_ONLY`, no Cloud SQL
   volume, the server CA PEM and private address as plain environment values (public data).
5. Switching A to B: only the services change (new revisions), the `cloudsql.client` bindings are destroyed, no
   replacement of the users, the KV database or any role.

Anything unexpected stops the run.

## 5. Apply

Terraform with application default credentials. Time it and record, as run 1 did, the longest resource and the
clock time; unlike run 1 there are no Firestore store indexes, so the apply should be much shorter than 880 s.
Record explicitly: whether a 401 from any Google API occurs during the apply (run 1 saw one on a Firestore
`GetOperation` with `GOOGLE_OAUTH_ACCESS_TOKEN` and 58 minutes of lifetime left). With only the KV database this
apply may not even last long enough to meet it; say so in the journal either way, and do the variant B apply at
least 45 minutes after the variant A apply so the credentials are well into their life.

Then the repeat plan (`terraform plan -detailed-exitcode`, exit 0 means no drift) and the output files as run 1.
Immediately after the apply, before the bootstrap, plant the TTL document (6.5).

## 6. Run

`P="node scripts/gcp-verify"`, `C="--outputs .agents-workspace/tmp/g8sql/outputs.json"`. With
`ERRTRAQ_GCP_STACK`, `ERRTRAQ_GCP_STATE_DIR` and `ERRTRAQ_GCP_SQL_INSTANCE` exported, every probe finds the
right names. New probes: `sql`, `logs`, `ttl`, `agent-grant` (selectable in `run.mjs --probes`, never part of the
default order). Add `--variant private-ip` to `sql` for variant B.

### 6.1 Order

| Step | Command | What it checks |
| --- | --- | --- |
| 0 | operator setup (1.3), then `$P/sql.mjs $C --only instance,databases` | the instance and database as designed (the IAM users come with the apply) |
| 1 | variant A apply (section 5), then `$P/ttl.mjs $C --only policy,plant`, note the clock time as T0 | TTL policy ACTIVE, document planted at the very start |
| 2 | `$P/sql.mjs $C --only users,bindings` | IAM database users and the instance conditioned roles |
| 3 | `$P/deploy.mjs $C --only cold`, then `$P/bootstrap.mjs $C --stack-file .agents-workspace/tmp/g8sql/stack.ts`, repeat, then three at once and `deploy --only secret` | cold start, the bootstrap: the admin prepares the schema, the bootstrap user migrates, grants the others; idempotence and secret convergence |
| 4 | `$P/sql.mjs $C --only app` and `$P/logs.mjs $C --only errors` | an event through ingest, consumer, record and api: every role logged in |
| 5 | `$P/run.mjs $C --probes deploy,sdk,push,gcs,cron,iam --state .agents-workspace/tmp/g8sql/state.json --as-push-sa --operator $ERRTRAQ_GCP_OPERATOR_MEMBER --sql-instance $ERRTRAQ_GCP_SQL_INSTANCE` | the run 1 checks that do not need a Firestore store (the `firestore` probe is skipped) |
| 6 | the envelope capture (6.4), then `$P/logs.mjs $C --only envelope` | `orderingKey` and `deliveryAttempt` presence |
| 7 | the agent experiment (6.3): `$P/agent-grant.mjs $C` | token creator grant needed or not |
| 8 | the expiry soak: `$P/sql.mjs $C --only expiry --minutes 75` | token expiry against pooled connections, variant A |
| 9 | grant inspection (6.8), optional | tables, owners and privileges |
| 10 | variant B: `sql --only ca`, `source` the env file, regenerate with `--sql private-ip`, plan, review, apply, then steps 2 (with `--variant private-ip`), 3 (bootstrap idempotence only), 4, 5 again; a 20 minute expiry soak | the private IP path, with the pinned per-instance CA |
| 11 | certificate matrix (6.6) | server CA modes and hostname behaviour |
| 12 | `$P/ttl.mjs $C --only check` (or `--only watch --minutes 30`), then `run.mjs --probes inventory --expect present` | TTL lag bounds; what exists before the destroy |

### 6.2 Checks and pass criteria

The run 1 probes keep their criteria (G8_RUN1_PLAN 6.2) for deploy, sdk, push, gcs, cron and iam. In a Cloud SQL
run the `iam` probe expects the two predefined Cloud SQL roles on function accounts (with `--sql-instance`) and
skips the Firestore store database. The `firestore` probe is not run. New and changed:

| Probe and check | Pass criterion |
| --- | --- |
| sql: instance | PostgreSQL, RUNNABLE, in the region; `cloudsql.iam_authentication=on`; tier `db-f1-micro` (or `--tier`); no backups, no point-in-time recovery; no authorized networks; variant A public IPv4 on, variant B a private network and a private address; server CA mode and SSL mode recorded (INFO) |
| sql: users | one `CLOUD_IAM_SERVICE_ACCOUNT` user per function (six, named as the account without `.gserviceaccount.com`) and no other; built-in users counted (INFO) |
| sql: databases | `errtraq` exists |
| sql: bindings | every function holds exactly one `cloudsql.instanceUser` with the instance condition and, in variant A only, one `cloudsql.client` with it; the push and Scheduler accounts hold no Cloud SQL role |
| sql: ca | the server CA PEM is readable and written (public data) with an env file; a shared CA must report a DNS name |
| sql: app | the push delivery check of run 1: an event posted to ingest is recorded through consumer and (grouped) record and read back through the API with count 1 |
| sql: expiry | rounds of event plus read every 5 minutes for 75 minutes, all recorded and read back (the run passes the one hour token lifetime) |
| logs: errors | no login, TLS or privilege failure in warnings and errors since the window start; connection errors are INFO with a sample |
| logs: envelope | field names logged by consumer and record, no values; presence of `deliveryAttempt` and `orderingKey` recorded |
| ttl | policy ACTIVE; planted document deleted, lag bounds recorded (or SKIP with the minutes) |
| agent-grant | the result line (needed, not needed, inconclusive) and the binding restored |
| bootstrap | exit 0; created everything once, "already existed" on repeat, one secret version after the concurrent run; the admin secret was read (observed only as success) |
| inventory | the Terraform-owned categories empty after the destroy; the SQL and network pieces listed as leftovers |

The error scan waits 60 seconds for log ingestion by default (`--settle` changes the delay) and gives its scan and quota retries up to 120 seconds; ingestion can still take longer. For a negative control use `logs --only errors --expect tls` (or `login` / `privilege`), with `--wait` to bound polling; it passes only when the expected failure is seen.

Record for the journal: the INFO numbers, apply timing, the second plan result, any 401 and its time since the
credentials were issued, instance creation time and the first-login latency of each variant (the first record in
`logs`).

### 6.3 Experiment: the Pub/Sub service agent token creator grant

`$P/agent-grant.mjs $C [--settle 120 --timeout 300 --recover 600]`. It saves the removed members under the state
directory, removes the agent's unconditioned `roles/iam.serviceAccountTokenCreator` from the push account through
the IAM API, waits for propagation, posts one event through ingest and watches for it. In a `finally` it puts the
members back and verifies. Results: delivered while removed means the grant is not needed (tighten the module,
record the agent's creation date, older agents behave differently); delivered only after the restore means it is
needed; neither is inconclusive (Pub/Sub backoff, or another fault; check the consumer log). If the process dies,
`agent-grant.mjs --only restore` repairs from the saved list, and a Terraform apply would re-add it anyway.
Run it with variant A up and with no other traffic in flight (the expiry soak must not run at the same time).

### 6.4 Experiment: the push envelope capture

Product change (G8b): `queue-pubsub` logs the sorted field names of the push envelope and of its message, never
values, through `logger.debug`; the generated Cloud Run entry point prints debug logs only when
`ERRTRAQ_LOG_LEVEL=debug` (production stays quiet). The stack has no environment setting for this, so set it by
hand on the two push services after an apply (an apply or a variant switch resets it; re-set it then):

```
gcloud run services update gcp-g8sql-consumer --region=$REGION --update-env-vars=ERRTRAQ_LOG_LEVEL=debug
gcloud run services update gcp-g8sql-record   --region=$REGION --update-env-vars=ERRTRAQ_LOG_LEVEL=debug
```

Then drive events (`$P/sql.mjs $C --only app` and the sdk probe) and read `$P/logs.mjs $C --only envelope`: for each of
the shared subscription (consumer) and the ordered record subscription (record) it prints the envelope fields and
the message fields and whether `deliveryAttempt` (envelope level) and `orderingKey` (message level) are present.
Expected, from the Pub/Sub documentation: `deliveryAttempt` present on both (both have dead-letter policies),
`orderingKey` present on the record subscription only. A different outcome is a finding (the decoder tolerates an
absent `orderingKey`). The checked-in fixture work this feeds (replace hand-written push fixtures with scrubbed
captures, GCP_PLAN G2) is a follow-up, not part of this slice: the log shows names only.

### 6.5 Experiment: Firestore TTL lag

`$P/ttl.mjs $C --only policy,plant` right after the first apply, before anything else: it checks that `kv.expireAt`
has an ACTIVE TTL policy (no index), then writes `kv/g8-ttl-lag-<run>` with `expireAt` equal to the plant time
into the KV database. The probe keeps `plantedAt` and the last time the document was seen in the state directory.
`ttl.mjs --only check` can be run at any time (each look that finds the document updates `lastSeenAt`), and at
the teardown reports "lag between X and Y minutes": X is the last time it was still there, Y the first time it
was missing, both relative to `expireAt`. Pass `--only watch --minutes N` at the end to poll while the stack
winds down. Run 1's document survived 48 minutes after expiry; Firestore documents TTL deletion as typically
within 24 hours of expiry, so a SKIP at destroy time is possible and is itself the measurement (the document is
then deleted with the database; record "at least N minutes"). Plan the stack's lifetime so the soak steps give
the lag at least 3 hours if the owner wants a real number, otherwise accept the bound.

### 6.6 Private IP certificates and server CA modes

What is certain (Cloud SQL "server certificate" documentation, fetched 2026-11-26, and the gcloud reference):

- Three server CA modes exist: per-instance (`GOOGLE_MANAGED_INTERNAL_CA`), shared (`GOOGLE_MANAGED_CAS_CA`) and
  customer-managed (`CUSTOMER_MANAGED_CAS_CA`). Per-instance CAs are unique per instance, so verifying the CA
  verifies the instance; its server certificate lifetime is 10 years. The shared CA's certificate lasts one year
  and its SAN carries the instance DNS name. A customer-managed CA lasts one year or the CA's validity if
  shorter and may carry custom DNS names.
- DNS name verification: per-instance CA only for Private Service Connect instances (not private services
  access, which this run uses); shared CA for Private Service Connect, private services access and public IP;
  customer-managed for any instance type.
- The adapter pins the CA with `rejectUnauthorized: true` and skips only the hostname comparison when no
  `serverName` is given (per-instance CA, where the certificate names neither address nor DNS), and compares the
  hostname with `serverName` otherwise (shared and customer-managed CA).

What is not confirmed (could not be checked in the documentation, and cannot be observed from outside):

- Which mode a new instance gets when `--server-ca-mode` is omitted: the pages disagree between console and
  command line defaults (per-instance by command line, Terraform and API on one page, shared by console on
  another); the plan always passes the flag.
- The exact SAN of a private IP server certificate and whether a customer-managed CA instance accepts our
  `serverName` unchanged; the Admin API's `dnsName` of `connectSettings` is what `sql --only ca` uses.
- Whether the mode of an existing instance can be changed in place.

Observable only through the app (the operator machine is outside the VPC and cannot open a TLS session to the
private address; the public address with no authorized networks accepts none): a connection works or the consumer
log shows a `tls` class error in `logs --only errors`. The matrix to run (each is a configuration change and a
re-apply of variant B, a bootstrap rerun where the schema is new, then `sql --only app` and `logs --only errors`):

| Case | Instance | `serverName` | Expected |
| --- | --- | --- | --- |
| B1 | per-instance CA | unset (the adapter default) | works |
| B1-neg | per-instance CA | the instance DNS name | fails (TLS) if the documentation is right: confirms hostname checking is real and that per-instance certificates carry no DNS name |
| B2 | shared CA (second instance, same flags with `--server-ca-mode=GOOGLE_MANAGED_CAS_CA`) | the instance DNS name | works |
| B2-nohost | shared CA | unset | works (hostname skipped, chain still verified) |
| B2-neg | shared CA | a wrong name | fails (TLS) |

For B2 point the stack at the second instance (`ERRTRAQ_GCP_SQL_INSTANCE`): Terraform recreates the IAM users and
the instance conditions for it. Its schema is empty, so delete the bootstrap secret first (`gcloud secrets
delete errtraq-bootstrap-gcp-g8sql`) and rerun the bootstrap, otherwise the secret carries a DSN key that the new
database does not know. The customer-managed mode is not run (open question 12.2).

### 6.7 Token expiry against pooled connections

The adapter's pool closes idle connections after 10 seconds and caps `max` at 4, and asks the token source for a
fresh token on each new connection; the source (G0) caches the metadata server token with an expiry skew. What
can go wrong in a real run is therefore the token source, not a long-lived pooled connection: a token cached past
its expiry, a metadata server that stops issuing the Cloud SQL login scope, or a connection kept open that the
server closes at the expiry. `sql --only expiry --minutes 75 --interval 300` keeps events and API reads flowing for
75 minutes against the same warm instances (the interval is inside Cloud Run's idle window); every round must be
recorded and read back. Run it after step 5 so the instances already exist, and read `logs --only errors`
afterwards. A pass means: no login failure after the first hour. It does not by itself prove that the token
changed; the metadata server renews it, and that is where the guarantee comes from.

### 6.8 The grant model, inspected (optional)

Model: the bootstrap function's IAM user migrates and owns the tables; the administrator (`cloudsqlsuperuser`)
prepares the schema and connection level grants; the bootstrap function then grants select, insert, update and
delete (and sequence usage) on existing tables and as default privileges to every other function user, given in
`ERRTRAQ_POSTGRES_GRANT_USERS`. `cloudsqlsuperuser` is not a superuser and cannot grant on tables another user
owns, hence the owner does it. The deployed evidence: the bootstrap exits 0, then every role records and reads
(`sql --only app`, the sdk probe) and `logs --only errors` shows no `privilege` class entries. That is indirect:
a missing grant would show as a failure in the one role that lacks it, which is why every role must be exercised
(ingest through the project lookup, consumer and record by recording, api by reading, cron through the forced
`staged-recovery` run, bootstrap by its own run).

For a direct look, start the Auth Proxy against the public address and connect as the administrator with the
password from the secret (read it into a shell variable, never print it); read-only queries only: the owner of
each table (`select tablename, tableowner from pg_tables where schemaname = 'public'`), the privileges of each
function user (`select grantee, privilege_type from information_schema.role_table_grants where table_schema =
'public'`), `select rolname from pg_roles where rolname like '%.iam'` (the six users), and
`select has_table_privilege('<function user>', '<table>', 'insert')`. Record the answers, not the host. The
Cloud SQL Admin API may offer an `executeSql` method that would do this without a proxy; it was not confirmed for
PostgreSQL and nothing here depends on it.

## 7. Failure handling

As run 1 section 7. Cloud SQL specific:

- A bootstrap failure with a connection error on variant A: the instance connection name, the `cloud_sql_instances`
  annotation and the `roles/cloudsql.client` binding are the first suspects; on variant B the private address, the
  VPC attachment and the server CA file. The CLI prints only error classes; read the bootstrap service log.
- `ROLE_MISSING` from the admin step means Terraform has not created the IAM database user yet (check the
  `google_sql_user` resources in the state) or the admin secret names another instance.
- A `tls` class error on variant B: first compare with the matrix of 6.6 before changing code.
- If the 401 during apply recurs with application default credentials, stop and record it; do not work around it.

Fix forward only for product bugs that block the rest of the run, with a regression test, committed on the run
branch.

## 8. Cost guard

The Cloud SQL instance (one shared-core `db-f1-micro`, 10 GB SSD, no backups, no high availability) bills by the
hour while it exists; a public IPv4 address on it also bills. Direct VPC egress adds no charge of its own and
there is no NAT or connector. The private services access range and the peering are free. The second instance of
6.6 doubles the instance line for its lifetime. Prices were not looked up in this slice; they are cents per hour,
so a same-day run is expected to cost a few dollars at most, dominated by instance hours and by the idle time if
the run is left up. The budget alert is the backstop, and nothing in this run is left overnight: destroy and delete
the instances the same day. Stack scale to zero (max 20 instances per service, pool 4) can exceed a `db-f1-micro`
connection limit under load; this run sends no load (open question 12.4).

## 9. Destroy and leftover inventory

This order is **only for disposable run instances whose databases may be destroyed**. It implements option 3 in
[CLOUDSQL_USER_REMOVAL.md](./CLOUDSQL_USER_REMOVAL.md): deleting an instance discards all its databases and IAM
users. Do not use this procedure for a shared or production instance; use an owner-approved retirement and data
preservation plan instead. Confirm the run's instance names and resources with the owner before deleting anything.
Keep the scoped credentials and section 1.3 environment available through the final inventory and network cleanup.

1. From the repository root, delete each disposable Cloud SQL instance created for this run, including the second
   instance from B2 if used. Wait for each deletion operation to finish and confirm the instance is gone before
   continuing. The instance name may remain unavailable for reuse for a while.

   ```sh
   gcloud sql instances delete "$SQL_INSTANCE" --project "$PROJECT"
   # Repeat with the recorded B2 instance name, if that instance was created.
   ```

2. The IAM database users hold PostgreSQL privileges, and the bootstrap user owns the migrated tables, so Terraform
   cannot delete those users while the instance exists. Once the instance is gone, the provider's refresh of
   `google_sql_user` returns 404; back up the state to a new protected local file, inspect the addresses, then
   remove **only** the run's `google_sql_user` addresses for the deleted instance or instances from state. Do not
   remove other resource addresses; state removal forgets a resource and does not delete it.

   ```sh
   (cd .agents-workspace/tmp/g8sql/root && umask 077 && set -o noclobber && terraform state pull > ../state-before-sql-user-removal.json)
   (cd .agents-workspace/tmp/g8sql/root && terraform state list | grep 'google_sql_user')
   # For each exact address shown above, after checking it belongs to the deleted run instance:
   (cd .agents-workspace/tmp/g8sql/root && terraform state rm '<exact google_sql_user address>')
   ```

   Keep the backup private: state can contain sensitive values. Choose a fresh backup filename if it already exists.
3. Generate a **new** destroy plan after state changes or any failed apply or destroy; a saved plan can be stale.
   If the shell lost `TF_VAR_*` values, recover the required values from the previous plan JSON's `.variables`
   (for example `CLOUD_RUN_IMAGE` and `SQL_ADMIN_SECRET`), keeping any sensitive values out of terminal output
   and protecting the plan JSON. For example, from the repository root, restore these two values only if needed:

   ```sh
   export TF_VAR_CLOUD_RUN_IMAGE="$(jq -er '.variables.CLOUD_RUN_IMAGE.value' .agents-workspace/tmp/g8sql/plan.json)"
   export TF_VAR_SQL_ADMIN_SECRET="$(jq -er '.variables.SQL_ADMIN_SECRET.value' .agents-workspace/tmp/g8sql/plan.json)"
   ```

   Restore any other required `TF_VAR_*` values the same way, then review the new plan with the owner before
   executing it. Use a fresh filename for the JSON if it already exists.

   ```sh
   (cd .agents-workspace/tmp/g8sql/root && terraform plan -destroy -out=destroy.tfplan)
   (cd .agents-workspace/tmp/g8sql/root && umask 077 && set -o noclobber && terraform show -json destroy.tfplan > ../destroy-plan.json)
   # Show the destroy plan to the owner and proceed only after review.
   (cd .agents-workspace/tmp/g8sql/root && terraform apply destroy.tfplan)
   ```

   If apply or destroy fails, retain credentials and state, investigate, and make and review another plan before
   retrying. Destroy removes the Terraform-owned services, IAM bindings and other stack resources, not the
   operator-created leftovers below.
4. After the instance is gone, delete the private services access peering and then `$PSA_RANGE`; the run confirmed
   this order works, although Cloud SQL can hold the range temporarily. Retry a refused deletion later and record
   the delay. Then poll the addresses on `$SUBNET` until Direct VPC egress releases its serverless address; run 2
   observed it persisting for more than two hours after the services were deleted. A subnet or network delete may
   be refused while it remains. Continue the other leftover cleanup while waiting; retain credentials until the
   subnet and network are actually gone.

   ```sh
   gcloud services vpc-peerings delete --service=servicenetworking.googleapis.com --network="$NET" --project="$PROJECT"
   gcloud compute addresses delete "$PSA_RANGE" --global --project="$PROJECT"
   gcloud compute addresses list --project="$PROJECT" --format='table(name,region,subnetwork,status,users)'
   # Repeat the list and inspect all addresses on $SUBNET; only once none remain:
   gcloud compute networks subnets delete "$SUBNET" --region="$REGION" --project="$PROJECT"
   gcloud compute networks delete "$NET" --project="$PROJECT"
   ```

5. Account for the leftovers. A B2 shared-CA instance in section 6.6 does not itself name or create a separate CA
   pool in this plan. If the run **separately created** a Certificate Authority Service CA and pool, identify them
   from the run record, disable the CA, wait for the disable operation, delete the CA and wait for its deletion
   before deleting its pool. Follow the service's deletion and retention rules; do not delete a Google-managed,
   shared, or pre-existing CA or pool. Record any pending deletion as a leftover.

   | Leftover | Action or note |
   | --- | --- |
   | Run Cloud SQL instance(s) and built-in administrator | Deleted in step 1; administrator goes with the instance. |
   | Admin secret `$SQL_ADMIN_SECRET` and the run bootstrap secret | Delete the two run-specific secrets after confirming they are no longer needed; the former holds a password and the latter the DSN. |
   | Private services access peering, `$PSA_RANGE`, `$SUBNET`, `$NET` | Remove as in step 4; track any pending address release without blocking other cleanup. |
   | B2 Certificate Authority Service CA and pool | Only if separately created for the run; disable and delete in the order above. |
   | Artifact Registry images and repository, operator service account and budget alert | Remove the run-created resources as in run 1 section 9. |
   | Operator IAM grants | The owner removes the grants made to the operator's own account in section 1.3, such as a project-level token creator grant, once they are no longer needed for cleanup or inventory. |
   | Firestore database ids and soft-deleted custom roles | May remain blocked for reuse as in run 1. |
   | Cloud Run debug override, probe documents and TTL document | Revisions and the TTL document disappear with their services or database; the probes remove their own documents. |
   | Enabled APIs and local probe state | Review APIs enabled for the run; local state under `.agents-workspace/tmp/g8sql` may contain sensitive values. |

6. After the network is gone and before revoking the scoped credentials, run the final inventory from the repository
   root with the section 1.3 scoped token command still configured:

   ```sh
   node scripts/gcp-verify/inventory.mjs --expect empty
   ```

   `--expect empty` is the probe's actual flag for checking Terraform-owned categories (the default); it does not
   accept `absent` as a distinct mode. Check the outside-Terraform leftovers above separately, including CA resources,
   network resources and operator grants not covered by that probe. The owner removes any operator grants still
   needed for the inventory after it completes.
7. Finally, log out of the registry with the isolated `DOCKER_CONFIG` from section 3, then remove that isolated
   config and the run's clean build worktree. Revoke the scoped application default credentials with the same
   `CLOUDSDK_CONFIG` used in section 1.3, then delete the scoped ADC directory last. Verify the isolated paths and
   selected context before deleting local directories, and remove local run state and backups only after the owner
   has decided they are no longer needed.

   ```sh
   docker --config "$DOCKER_CONFIG" logout "${REGION}-docker.pkg.dev"
   CLOUDSDK_CONFIG="$ERRTRAQ_ADC_DIR" gcloud auth application-default revoke
   ```

## 10. Mapping of the assigned items

"Run 2" means a check above. The run 1 plan's own mapping (its section 10) assigns these to run 2.

### From G8_RUN1_PLAN section 10

| Item | Disposition |
| --- | --- |
| GCP_PLAN G8 checklist: Cloud SQL IAM login, unix socket and private IP, token expiry | run 2: the bootstrap and `sql --only app` on both variants, the expiry soak (6.7), the certificate matrix (6.6) |
| G4/G8 and G4 items: Cloud SQL login scope, grants, certificates, token expiry | login scope: indirect (a working login proves the Cloud Run metadata server honoured `sqlservice.login`; there is no direct way to ask it from outside); grants: 6.8 (bootstrap success, every role exercised, `privilege` class absent, optional direct inspection); certificates: 6.6; token expiry: 6.7 |
| G5: `sqlservice.login` scope | as above, indirect |
| G6: Cloud SQL instance condition | `sql --only bindings` reads that the conditions are as designed and the logins work; that the condition would reject another instance is NOT checkable from outside (a login to a second instance fails anyway because no IAM user exists there) |
| G7: SQL grant model on Cloud SQL | 6.8 |

### From TODO and GCP_PLAN

| Item | Disposition |
| --- | --- |
| TODO G4/G8: Cloud SQL login scope, `cloudsqlsuperuser` grants on a schema owned by another user, hostname/SAN behaviour of private-IP certificates under each CA mode, token expiry | 6.8, 6.6, 6.7. The statement "cloudsqlsuperuser cannot grant on a table another user owns" itself is only exercised through the design (the owner grants); a direct negative test needs the optional SQL inspection |
| TODO G8 (G5): `sqlservice.login`, bootstrap with an operator ID token and `custom_audiences`, etc. | the non-SQL parts were run 1; the SQL part is above |
| TODO G8 (G6): Cloud SQL instance condition on `roles/cloudsql.instanceUser` | as above |
| TODO G8 (G7): the SQL grant model on Cloud SQL | 6.8 |
| TODO: real scrubbed push capture (`orderingKey`, `deliveryAttempt`) | 6.4: field presence only, observable in Cloud Logging; fixtures with captured values remain a follow-up (the log carries names only by design) |
| TODO: the handler's operator verifier audience (`errtraq-push`, user accounts cannot mint it) | not checkable, a product decision (run 1 used the impersonated operator account again) |
| TODO: internal ingress default decision | not a check: run 1 settled the facts, the decision is the owner's |
| TODO: the apply 401 with `GOOGLE_OAUTH_ACCESS_TOKEN` | section 5: application default credentials, record whether it recurs |
| TODO: hot KV counter decision (p50 1.4 s) | not rerun: the KV is the same Firestore code and the run has no load step; the decision stays with the owner |
| TODO: TTL lag | 6.5 |
| TODO: Pub/Sub agent `serviceAccountTokenCreator` experiment | 6.3 |
| TODO: push and scheduler service accounts not named per stack | observable: this stack name differs from run 1's, so a collision shows only if run 1's accounts still exist (the inventory lists them); not a check |
| GCP_PLAN risk 9: the 100 connections per instance cap, pool versus tier connection limit | not checkable cheaply: no load step; a `db-f1-micro` limit is far below 20 instances times a pool of 4 (open question 12.4) |
| GCP_PLAN risk 9: Direct VPC egress cold starts with NAT | not checkable: no NAT in this run; the cold-start of the first variant B request is recorded without NAT (INFO) |
| GCP_PLAN risk 9: TLS name mismatch on the direct private IP path | 6.6 |
| GCP_PLAN G8: Firestore store checks (indexes, queries, hot issue, payload) | done in run 1; not repeated here |
| Ordered-publish failure behaviour | not checkable: a failure cannot be induced on demand (unchanged from run 1) |
| Cost sample against COST_ESTIMATE | manual (section 8); the Cloud SQL line is new |

## 11. What can only be observed indirectly

- A database login, the `sqlservice.login` scope and the IAM database authentication: the evidence is that a
  deployed function recorded and read an event and that no login class error appears in Cloud Logging. The
  operator machine cannot log in as a function.
- The private IP server certificate and the hostname behaviour: only through application success or a `tls`
  class log entry, never by inspecting the certificate (the private address is unreachable, the public one has no
  authorized network).
- Which SQL privileges each function user holds: indirect through role exercise, or directly through the optional
  Auth Proxy inspection as the administrator (read-only).
- That the instance condition rejects a wrong instance, that the Cloud Run metadata server renewed the token, the
  Pub/Sub retry backoff behind an inconclusive experiment: not observable.
- Push body fields: field names only, in the receiving service's log; values never.
- The apply 401: whether it recurs depends on timing the operator records; a clean apply proves nothing.

## 12. Open questions for the owner

1. Is `db-f1-micro` offered for the PostgreSQL version chosen (`gcloud sql tiers list`)? If not the smallest
   offered shared core is used instead, via `--tier`.
2. Customer-managed server CA (needs a CA Service pool, billed): leave it out (default of this plan) or add a
   B3 case.
3. Whether to stand up the second instance for the shared CA cases (it doubles the instance hours; a cheap way
   to keep it short is to create it while the A soak runs).
4. A load step for the connection cap (a `db-f1-micro` allows few connections; 20 instances times a pool of 4 can
   exceed it): not built; decide whether to add one or cap `max_instance_count` for Cloud SQL stacks.
5. `ERRTRAQ_LOG_LEVEL` can only be set by hand on a service today. Add an environment setting to the Cloud Run
   platform config?

## 13. What G8b found while building this (product notes)

- The example `stacks/gcp-cloudsql.ts` cannot migrate on a real instance: with no `adminSecret` there is nothing
  that prepares the IAM users' schema privileges (PostgreSQL 15 and later do not give `public` to everyone), and
  it has no `bootstrap` role to run the migration. The run stack adds both; whether the example should is a
  product decision (an example with an admin secret variable and a bootstrap role).
- The Cloud Run generated entry point's logger had `debug` hooked to `console.debug` unconditionally; with the
  push envelope log that would write one entry per delivery in production. It is now gated by
  `ERRTRAQ_LOG_LEVEL=debug`.
- The default bootstrap secret name of the probes was fixed to the run 1 stack; it now follows the stack name
  (`errtraq-bootstrap-<stack>`), which is what `stack.mjs` writes.
