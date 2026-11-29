# G8 run 3: Firestore, Cloud SQL identity and remaining checks

Status: plan only. Nothing here has been run against Google Cloud. The owner reviews and approves every
resource-creating operation, Terraform plan and apply, temporary service or IAM change, restoration, and destroy.
Agents prepare and review; they do not touch the cloud or run an apply. Record actual results and inconclusive
checks in a later journal entry; a plan or a successful offline test is not a run result.

## 1. Scope, time and prerequisites

Run **two disposable stacks sequentially**, not concurrently: first the Firestore store with grouped recording,
then a Cloud SQL private-IP stack using a per-instance server CA. Both have six split roles including bootstrap
and record. Use separate run-specific names and state directories. Reuse the project, region, operator identity,
registry and signing key only after the owner reviews their scope. The Cloud SQL stack retains Firestore for KV.
The second SQL instance in section 6.5 is a short-lived negative-control resource, not another errtraq stack;
create it only if no owner-approved disposable instance is available. Never use a production instance as a test
or delete an instance merely because this plan mentions it.

Budget at least **3 to 5 hours** including an uninterrupted hour without queue traffic, index creation,
instance provisioning and audit-log delay; it can take longer. A Direct VPC egress address persisted for over two
hours after service deletion in run 2, so final network cleanup may continue beyond the measurement window.
Delete billable SQL instances promptly after their checks and keep the stack lifetimes disjoint. Enable a budget
alert and set an owner-approved spend and stop time before creation; stop creating billable resources when either
is reached, then follow section 8. Estimate using the chosen region and current tier prices at execution time,
including SQL instance hours, storage, any IPv4 address, both instances during a negative control, Firestore,
Cloud Run, and logging. A budget alert is not a spending cap.

Use the tools, API list, permissions, JWT key setup and secrets handling in `G8_RUN1_PLAN.md` sections 1.1 to 1.3
and `G8_RUN2_PLAN.md` sections 1.1 to 1.3, with the scoped credentials below. Cloud Logging read access and
permission to review and modify the selected audit configuration are required. The operator reads Cloud Logging from the operator machine; no in-project diagnostic service is needed.

Choose and export run-specific values in the operator's shell, never in this tracked plan: `$PROJECT`, `$REGION`,
`$FS_STACK`, `$SQL_STACK`, `$FS_RUN_DIR`, `$SQL_RUN_DIR`, `$SQL_INSTANCE`, `$OTHER_SQL_INSTANCE`, `$NET`,
`$SUBNET`, `$PSA_RANGE`, `$SQL_ADMIN_SECRET`, `$OPERATOR_SA`, `$OPERATOR_KEY_FILE`, `$ERRTRAQ_ADC_DIR` and
`$DOCKER_CONFIG`, plus `$FS_BOOTSTRAP_SECRET` and `$SQL_BOOTSTRAP_SECRET`. Set `$CAPTURE_START`, `$AUDIT_START`, `$AUDIT_END` and
`$NEGATIVE_START` to the appropriate UTC timestamps immediately before their checks. The run directories must be separate, new directories under `.agents-workspace/tmp`; protect
state, plan JSON, the private JWT key and the temporary service-account key with mode 0600. Stack names must start
with a lowercase letter and fit Cloud Run's 20-character limit. Do not print credentials, tokens, DSNs, database
passwords, private addresses or raw audit entries. Keep a private run inventory of names and ownership.

Use run 2 sections 1.3 and 3 for **scoped application default credentials** and an isolated Docker config that
preserves the selected context and CLI plugins. In particular, configure `GOOGLE_APPLICATION_CREDENTIALS` for the
scoped ADC, unset `GOOGLE_OAUTH_ACCESS_TOKEN` and `ERRTRAQ_GCP_ACCESS_TOKEN`, and set:

```sh
export ERRTRAQ_GCP_ACCESS_TOKEN_CMD="env CLOUDSDK_CONFIG=$ERRTRAQ_ADC_DIR gcloud auth application-default print-access-token"
```

The scoped directory must contain no whitespace because the probe splits that command without a shell. Reauthenticate
that same scoped ADC if it expires; never silently fall back to the main gcloud login. Generate the errtraq JWT key
as in run 2 section 1.3; set `ERRTRAQ_GCP_ERRTRAQ_JWKS_FILE` and `ERRTRAQ_GCP_ERRTRAQ_KEY`. The Firestore checks
must use the resulting JWT issuer and a freshly minted token, not a legacy opaque API token.

For the operator-key check, the owner creates a short-lived key for `$OPERATOR_SA` only if project policy permits,
sets `ERRTRAQ_GCP_OPERATOR_MEMBER` to that account's IAM member and records the key ID. Keep its file at
`$OPERATOR_KEY_FILE` under `.agents-workspace/tmp`, mode 0600. Create it only for this run using umask 077, confirm mode 0600, record its IAM key ID, and delete that key from IAM during teardown. This is a separate credential from the scoped ADC. If key
creation is prohibited, mark that check **not run**, not passed; do not weaken organization policy.

## 2. Run stacks and image

Set `ERRTRAQ_GCP_PROJECT`, `ERRTRAQ_GCP_REGION`, `ERRTRAQ_GCP_AR_REPO`, `ERRTRAQ_GCP_OPERATOR_MEMBER`, the JWT
variables and the scoped credential variables as in run 2. Set `ERRTRAQ_GCP_STACK` and `ERRTRAQ_GCP_STATE_DIR`
for the stack currently under test, and set `ERRTRAQ_GCP_IMPERSONATE_SA` to `$OPERATOR_SA` for normal probe
calls. Set `ERRTRAQ_GCP_BOOTSTRAP_SECRET` to the current stack's chosen bootstrap secret so probes and the
generated stack agree. Generate the Firestore stack with:

```sh
node scripts/gcp-verify/stack.mjs --stack-name "$FS_STACK" --secret-name "$FS_BOOTSTRAP_SECRET" --out "$FS_RUN_DIR"
```

The helper does not set a platform log level. In the **generated, ignored run stack**, add `logLevel: "debug"`
to `cloudRun({ ... })` before building, and leave ingress and the two invoker-account IDs unset so G8c defaults
are actually exercised. Verify the derived stack has grouped `record`, all six roles, disposable protection,
`operatorMembers`, the JWT issuer, and debug at the platform level. `--ingress-internal` is not used: explicitly
setting it would not test the default. An owner reviews this temporary stack and the generated plan. Debug logs
must contain only bounded field names and verified token age/audience result; never enable token or message-value logging.

For SQL, use the private network and one disposable per-instance-CA Cloud SQL instance from run 2 sections 1.3.2
to 1.3.5, with the same no-authorized-networks and secret rules. Set `ERRTRAQ_GCP_SQL_INSTANCE`, network variables,
`TF_VAR_SQL_ADMIN_SECRET` and the SQL stack/state variables. Generate only private IP, not the run 2 socket and
shared-CA matrix:

```sh
node scripts/gcp-verify/sql.mjs --only ca
. "$SQL_RUN_DIR/sql.env"
unset ERRTRAQ_GCP_SQL_SERVER_NAME
node scripts/gcp-verify/stack.mjs --sql private-ip --stack-name "$SQL_STACK" --secret-name "$SQL_BOOTSTRAP_SECRET" --out "$SQL_RUN_DIR"
```

Add `logLevel: "debug"` to this ignored generated SQL stack too. Confirm the CA is per-instance, the host is the
private address, the CA file is the one just read, `serverName` is absent, the SQL instance connection name is
correct, and the VPC settings are present. `sql --only ca` writes public CA material and an env file; its old
comment about skipping identity predates G8d. The G8d adapter now checks the leaf CN when no name is supplied.
The `--only ca` step uses the SQL probe's own flags and state directory; it does not require Terraform outputs.

For **each** stack, use the same clean worktree at a recorded commit for its CLI, stack, build and image. Validate
and build using the appropriate `$RUN_DIR` and then run `scripts/gcp-verify/image.mjs --build-dir "$RUN_DIR/build"`
first as a dry run and, after owner approval, with `--execute` as in run 1 section 3 and run 2 section 3. Use the
isolated Docker config and pin the resulting image by digest in `TF_VAR_CLOUD_RUN_IMAGE`. A changed stack binding
may need a new image: record its digest and rebuild before deploying. Do not reuse an image
built from uncommitted shared-worktree changes.

## 3. Audit logging, plan review and apply

Before any audit check, the owner records the project's existing IAM audit configuration and etag in a protected
run file and approves the precise changes. Enable Data Access `ADMIN_READ`, `DATA_READ` and `DATA_WRITE` for the
services exercised by the two stacks, including Firestore, Cloud Storage, Secret Manager, Pub/Sub and Cloud SQL
Admin, where each service exposes those categories. Preserve existing audit configs and exemptions. Record the
execution window and enabled categories. The owner applies the reviewed policy change with the current etag;
if a concurrent edit changes it, re-read and review a merge rather than overwriting another policy change. Audit
logging may incur cost and carry sensitive metadata: restrict readers and do not export payloads or tokens.

Use run 1 section 4 and run 2 section 4 to generate the root, initialize, save a plan and inspect its JSON. Those
plans describe **past** fixed invoker names, token-creator grants and bootstrap defaults; use the G8c rules below
instead. Show each plan to the owner, and execute only the exact approved plan. Re-plan and obtain approval again
after any change, drift or failed apply. Record apply times and 401s; the `invalid_rapt` reauthentication in run 2
is distinct from run 1's Firestore `GetOperation` 401. A repeat plan must exit 0 before checks proceed.

Review these specific properties on **both** stacks:

- `consumer`, `record` and `cron` have internal ingress; `ingest`, `api` and `bootstrap` have all ingress.
  Ingest and API alone disable invoker IAM; bootstrap remains IAM-protected for the named operator member.
- Push and Scheduler identities derive from `$STACK` as `$STACK-push` and `$STACK-scheduler`, and the subscription
  and jobs use those accounts and the unchanged OIDC audience. There is no module-created Pub/Sub service-agent
  token-creator grant; a pre-April-2021 agent may need a separately reviewed manual grant. If added, record it and
  do not report the no-grant delivery check as passed.
- Platform `logLevel` delivers `ERRTRAQ_LOG_LEVEL=debug` to each role. Check no unrelated log override or key file
  is delivered. Firestore has two databases and the intended conditioned roles; the SQL stack has the per-instance
  condition and per-function IAM database users, the private IP VPC route and no socket volume. Check the two-instance
  cap and the connection budget (four pool connections per function instance plus administrative connections).
- Confirm no unrelated resources, primitive roles, public invokers or secret values in the reviewed plan. Inspect
  security-sensitive plan output privately. Stop on an unexplained difference.

Export Terraform outputs to a protected JSON file using `terraform output -json`, then pass its path via `--outputs`
to probes. Use the run's own stack name, state directory and JWT variables on every command; do not mix the two
outputs files. For Firestore, unset `ERRTRAQ_GCP_SQL_INSTANCE` so the deploy probe expects the non-SQL cap.

## 4. Run order and pass criteria

| Order | Stack / action | Pass criterion and evidence |
| --- | --- | --- |
| 1 | Firestore: apply and repeat plan, then `deploy --only settings,agent` and `push --only inspect` | Six service settings and subscriptions match; inspect actual ingress, identities and IAM policy in addition to probe output. Agent grant absent; otherwise the no-grant check is inconclusive. |
| 2 | Firestore: operator key and bootstrap (6.1) | From the operator machine, the CLI obtains its own ID token from the key and remote bootstrap succeeds; no `ERRTRAQ_GCP_ID_TOKEN` or impersonation fallback. IAM and audience remain enforced. |
| 3 | Firestore: run the run 1 checks with JWT auth | `node scripts/gcp-verify/run.mjs --outputs "$FS_RUN_DIR/outputs.json" --probes deploy,sdk,push,firestore,gcs,cron,iam --operator "$ERRTRAQ_GCP_OPERATOR_MEMBER"`; every applicable required check passes. The service-key test is separate. Observe actual push, Scheduler recovery and dead-letter delivery under default internal ingress. The handler-level direct-call probe intentionally skips: an external operator cannot reach internal ingress; actual Pub/Sub and Scheduler deliveries exercise the private handlers. |
| 4 | Firestore: grouped push capture | Generate a fresh grouped-record delivery, note UTC start, then `node scripts/gcp-verify/logs.mjs --outputs "$FS_RUN_DIR/outputs.json" --only envelope --since "$CAPTURE_START"`. A complete, names-only record entry must show `orderingKey` in message fields. A missing, truncated, stale or ambiguous entry is inconclusive; the probe prints field presence as INFO, not an assertion. |
| 5 | Firestore: quiet hour, token age and private cold starts (6.2) | Measure the actual token age and accepted delivery, plus first and second private-service request latencies. Wait at least an hour without push or Scheduler traffic; prove cold start from instance evidence. Do not infer token age from elapsed idle time. |
| 6 | Firestore: audit review (6.6), inventory, owner-approved destroy | Save only a sanitized summary of observed permissions. Apply the Firestore destroy procedure from run 1 section 9 with a newly reviewed destroy plan; verify its Terraform-owned inventory is empty before provisioning the SQL stack. Preserve the shared audit configuration and shared prerequisites until the SQL phase ends. |
| 7 | SQL: provision network and per-instance-CA instance, build private-IP stack, review/apply/repeat plan | `sql --only instance,users,databases,bindings --variant private-ip` passes; bootstrap from operator and `sql --only app` record/read an event. Confirm default ingress, identities and grant absence as in step 1. |
| 8 | SQL: leaf and CN negative control (6.3 and 6.4) | A new verified G8d connection without serverName succeeds; a wrong connection name on the same host and CA fails with the instance-identity message, then the correct configuration recovers. |
| 9 | SQL: other-instance IAM negative control and audit (6.5 and 6.6) | On a separate disposable instance, compare the same permission for the conditioned function principal with positive controls. Record actual denial attributable to IAM, not network, absent SQL user or TLS. Review observed access logs. |
| 10 | SQL: owner-approved teardown and audit restoration (section 8) | Destroy and inventory both Terraform-owned and operator-created resources; restore only the audit-policy changes this run added. Record pending Direct VPC address release separately. |

For step 3, the deploy probe's historical direct-call assumptions do not make an external call internal. A 404 on
an internal service is not a handler-level authentication result. Pause and report any FAIL or unexpected SKIP;
record intentional skips and why. Do not claim a positive assertion from a probe that reports only INFO.

## 5. Owner approval and isolation of manual checks

The owner reviews every temporary service and IAM change, its restoration, and all plans and applies. Use real callers and Cloud Logging as described below. Do not print, persist or log bearer tokens or message bodies. No service-account key is installed in a deployed service.

## 6. Detailed manual checks

### 6.1 Bootstrap using the operator key

After recording that the key file belongs to the configured `$OPERATOR_SA`, invoke the **CLI directly**, not
`bootstrap.mjs`: that helper always supplies an ID token and would mask this credential path. Run in a subshell
whose environment has `GOOGLE_APPLICATION_CREDENTIALS="$OPERATOR_KEY_FILE"`; unset `ERRTRAQ_GCP_ID_TOKEN`,
`ERRTRAQ_GCP_IMPERSONATE_SA` and any access-token override in that subshell. Pass the Firestore stack file, the
`bootstrap_url` and `ingest_url` from that stack's output JSON, and the same organization and project slugs as the
normal bootstrap command in `G8_RUN1_PLAN.md` section 6.1. Do not echo the key or token. Exit 0 and a created-or-
existing summary from the remote service are required. Restore the scoped ADC in the parent shell afterwards.
A successful impersonated helper call alone does not satisfy this check.

With the organization and project slugs exported as `$ERRTRAQ_GCP_ORG` and `$ERRTRAQ_GCP_PROJECT_SLUG`:

```sh
(
  unset ERRTRAQ_GCP_ID_TOKEN ERRTRAQ_GCP_IMPERSONATE_SA ERRTRAQ_GCP_ACCESS_TOKEN ERRTRAQ_GCP_ACCESS_TOKEN_CMD
  export GOOGLE_APPLICATION_CREDENTIALS="$OPERATOR_KEY_FILE"
  node packages/cli/dist/bin.js bootstrap --remote --stack "$FS_RUN_DIR/stack.ts" \
    --service-url "$(jq -er '.bootstrap_url.value' "$FS_RUN_DIR/outputs.json")" \
    --ingest-url "$(jq -er '.ingest_url.value' "$FS_RUN_DIR/outputs.json")" \
    --org "$ERRTRAQ_GCP_ORG" --project "$ERRTRAQ_GCP_PROJECT_SLUG"
)
```

### 6.2 Aged Pub/Sub token and private cold starts

Pause the run's Scheduler jobs after owner approval, drain both subscriptions, record their original settings, and
stop other traffic to the private services for at least 60 minutes. Record `$CAPTURE_START` immediately before the
first triggers. Publish an event that exercises both consumer and record; trigger cron using `gcloud scheduler jobs
run` for the run's job. Verify event delivery and cron execution. Then, from the operator machine, read the logs:

```sh
node scripts/gcp-verify/logs.mjs --outputs "$FS_RUN_DIR/outputs.json" --only token,cold --since "$CAPTURE_START"
```

The verified push token log gives its actual age and whether its audience matched. A fresh token after the quiet hour
is an observed fresh token; report its age instead of calling that observation inconclusive. It does not prove an
old token was accepted. The cold probe reports first and second successful request latencies and seeks an instance
start with the same revision and instance ID by the end of the first request. Latency is Cloud Run request latency, not
client round-trip time. If the log fields do not correlate, report latency only; do not claim a proven cold start.
Restore Scheduler jobs and verify delivery. Allow for log ingestion and retry with the same window as necessary.

### 6.3 Verified per-instance leaf identity

With the per-instance CA, private host and correct connection name, omit `serverName` and force a new SQL connection
by deploying a fresh revision. Run `sql --only app --variant private-ip` and the settled `logs --only errors` scan.
Successful verified connection and application read/write demonstrate indirectly that the leaf CN matched
`<project>:<instance>`: G8d rejects other instance identities after validating the CA. A warm pool is insufficient.
This is an application-verifier observation, not an independent certificate capture.

### 6.4 Wrong instance identity

Keep the same private host, port and CA, and change only the consumer revision's `ERRTRAQ_POSTGRES_INSTANCE` to a
syntactically valid connection name for another instance, or a deliberately wrong name if none exists. Record the
original revision and binding; obtain owner approval for the precise update and restoration. Do not change Terraform
IAM users, host, CA or grants. Force a fresh connection, publish an event, and run:

```sh
node scripts/gcp-verify/logs.mjs --outputs "$SQL_RUN_DIR/outputs.json" --only errors --expect identity --since "$NEGATIVE_START"
```

Require the specific G8d `invalid instance identity` message, not merely any TLS failure; the event must not be
recorded during the negative window. Restore the original binding, verify recovery with the application probe and
review Terraform drift. If the specific failure cannot be attributed to this control, do not claim a pass.

### 6.5 Other-instance IAM condition

The IAM control requires a second owner-approved disposable SQL instance, even when section 6.4 uses a fictional
connection name. Configure its private network, CA, IAM authentication and a test database user for the function
account; configure a separately authorized control principal and user. With a reviewed temporary SQL variant, point
the consumer to the second instance using its actual host, CA and connection name, without granting the function
account access to it. Confirm the control principal can log in to that instance and the function account succeeds on
the original instance, ruling out network, TLS and missing-user failures. Publish an event and run:

```sh
node scripts/gcp-verify/logs.mjs --outputs "$SQL_RUN_DIR/outputs.json" --only errors --expect login --since "$NEGATIVE_START"
```

Require login failure and corroborating IAM denial evidence; a login failure alone does not establish its cause.
Check effective inherited and unconditional grants and, where supported, use IAM Policy Troubleshooter on both
instances. Restore the original variant after owner approval, verify recovery and review drift. A network, TLS,
missing user or SQL privilege failure is not an IAM denial. Remove the second instance and test resources promptly
with owner approval.

### 6.6 Data Access usage

Record `$AUDIT_START` before each stack's workload and `$AUDIT_END` after it. Allow audit-log ingestion, export a protected `terraform show -json` file, and run:

```sh
node scripts/gcp-verify/logs.mjs --only audit --state "$RUN_DIR/state.json" --since "$AUDIT_START" --until "$AUDIT_END"
```

The Logging API query scopes Data Access entries to the run's function service accounts and window. It reports
observed granted and denied permission names per function against its custom role permissions, without raw entries.
Record the exact window and audit categories. Predefined roles and resource conditions require separate review;
missing categories, ingestion gaps or empty results are not proof of no usage. Observed permissions only describe
the exercised workload; unobserved permissions are not automatically unnecessary.

## 7. Failure handling

Stop on a failed control, unexpected IAM grant, leaked credential, unexplained 401 or failed apply; preserve state,
timestamps and the scoped credentials needed for cleanup. Do not fix cloud policy, networking, ingress or stack
code ad hoc. Obtain owner approval for a concrete change and a fresh plan before retrying. Absent audit entries, an uncorrelated startup or an unattributed negative control is an explicit incomplete result, not a pass. Record whether run 1's Firestore `GetOperation` 401 recurs separately from `invalid_rapt`.

## 8. Destroy and leftover inventory

The owner reviews each destroy plan and each non-Terraform deletion. Firestore teardown follows run 1 section 9;
SQL disposable-instance teardown follows `G8_RUN2_PLAN.md` section 9 **in its stated order**, including instance
deletion before removing only that deleted instance's `google_sql_user` state addresses, a protected state backup,
a new destroy plan, and the delayed Direct VPC address wait. Do not use that disposable-instance procedure on a
shared or production database. Remove the second SQL control instance and its test users and grants as separately
approved run resources. Preserve state and credentials on failure; regenerate and review plans before retries.

Restore paused Scheduler jobs and any temporary consumer revision before destroy; verify recovery. Remove temporary IAM controls and delete the run-created operator service-account key from IAM; list keys and verify its recorded ID is absent. Restore the project's Data Access
audit configuration to its pre-run state by removing **only** this run's additions, preserving any pre-existing or
concurrently added audit configuration and exemptions; re-read the current policy and etag before an owner-reviewed
merge. Verify the resulting policy. If restoration is blocked, record Data Access logging as an explicit leftover
and continue safe cleanup; do not say it is disabled or restored. The owner removes run-specific bootstrap/admin
secrets, images, registry, operator account and grants only when no longer needed, following run 2 section 9.

Run `node scripts/gcp-verify/inventory.mjs --expect empty` with the appropriate stack and state variables **for each
stack**. It covers Terraform-owned categories only: separately inspect SQL instances and users, VPC peering, range,
subnet, network, any lingering serverless addresses, the recorded operator key ID, audit settings, IAM grants,
Artifact Registry images and local protected run files. Record soft-deleted roles, Firestore database-name retention,
enabled APIs and any unfinished deletion. Keep scoped credentials until the final inventory and network cleanup,
then revoke only the run's scoped credentials and retire its local files with owner approval.

## 9. Mapping to open items

| Item | Run 3 evidence |
| --- | --- |
| G8 G5: aged push token, operator key, private cold starts | Firestore steps 2 and 5; sections 6.1 and 6.2. Verified token age and Cloud Run request/startup evidence are read from logs. |
| G8 G6: Cloud SQL wrong-instance condition, least-privilege usage | SQL step 9 and both audit windows; sections 6.5 and 6.6. The service negative needs a second target and controls. |
| G8 G7: real grouped `orderingKey` | Firestore step 4, debug platform setting and complete record-field capture. |
| G8d: per-instance leaf CN | SQL step 8; sections 6.3 and 6.4, including G8d's verified correct and wrong connection-name cases; the leaf CN is inferred from the verifier. |
| AUTH-a GCP portion | Firestore step 3 repeats run 1's probes with the errtraq JWT issuer and fresh signed tokens. AWS verification remains separate. |
| G8c defaults | Both stacks: plan and service/subscription/IAM readback, real push and Scheduler delivery, operator bootstrap; no-grant status must be observed. |

## 10. Lessons from run 3

Operator procedure:

- Keep the operator machine awake for the whole run. It slept twice, which suspended the session and left both
  stacks up about 20 hours past the agreed stop time.
- In zsh, write `${var}:` before a URL verb: `$j:resume` applies the `:r` modifier.
- The Data Access audit service for Cloud SQL is `cloudsql.googleapis.com` (`sqladmin.googleapis.com` is rejected).
- A policy with conditional bindings needs `version: 3` on `setIamPolicy`; a concurrent `terraform destroy` changes
  the etag, so re-read the policy before each merge.
- `servicenetworking ... :deleteConnection` failed with "Producer tenant project not found" after the instances were
  deleted, while `compute networks.removePeering` removed the peering.
- Scoped application default credentials needed reauthentication twice; check them before long waits.

Cron cold-start reading (not obtained in run 3). The offline review found no probe bug: the cold check selects
`POST` request entries of the `<stack>-cron` service with status 2xx and a `latency` field in the window
(`--since`, default 3 hours), and Cloud Run request logs carry `httpRequest.latency` for Scheduler requests like any
other. The likely causes are a window that started after the `jobs:run` request, or a non-2xx response. The probe now
reports how many POST entries the window held, their statuses and how many lacked latency. In the next run: record
`$CAPTURE_START` before `gcloud scheduler jobs run`, pass `--since` earlier than that, run the cold check only after
log ingestion (about a minute), and if the cron entry shows a non-2xx status read the cron service log for the cause.

