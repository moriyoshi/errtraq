# GCP archive run 1: the Cloud Run archive role with lakekeeper-firestore

Status: run 1 done 2026-12-06 (results in JOURNAL "GCP archive run 1": A1 to A8 passed after one product fix). Below is the plan as written. The owner approves every resource-creating
operation, every Terraform plan before its apply, every temporary IAM or service change and every destroy. Agents
prepare the tooling and review; they do not touch the cloud. Results go in a later JOURNAL entry; a plan or an
offline test is not a run result.

## 0. What this run proves, and what it does not

Errtraq's Google Cloud archive exists in code only (`docs/content/docs/gcp/archive.mdx`, "Not run against a real
project"; `TODO.md`, "M7g2 follow-ups" (1) and (2)). The catalog itself (`~/Source/lakekeeper-firestore`, ac1de3b,
2026-11-25) was checked on a sandbox project with pyiceberg and STS-vended credentials. That does not cover Errtraq's
use: Errtraq's own Terraform module, `sts-enabled: false` with the services' own bucket roles, the native engine
writing Iceberg v3 with deletion vectors, the Cloud Run `archive` role, and erasure.

| # | Check | Open item |
| --- | --- | --- |
| A1 | The catalog's Firestore database: the `roles/datastore.user` IAM condition limits each identity to it; the 34 indexes are `READY` on a cold start | M7g2 (2) |
| A2 | The catalog answers 403 to a caller without `run.invoker`, and `/catalog/v1/config` to the archive and api services | M7g2 (2) |
| A3 | `ensureWarehouse` creates the warehouse with `gcp-system-identity` and `sts-enabled: false`; create and delete suffice for writes, get and list for reads | M7g2 (2) |
| A4 | Pub/Sub push reaches the `archive` service with internal ingress; Cloud Scheduler drives the planner and housekeeping | M7g2 (2) |
| A5 | End to end: events past `retentionDays` move to the archive (one v3 append per batch); the API serves them from there (a federated read, the overflow payload included); their hot rows and overflow blobs are gone | M7g2 (2) |
| A6 | Erasure by subject across both tiers: a row delete as a deletion vector (`archive-masked`), `hardErase` rewriting the files (`archive-erased`), snapshot expiry and `done` after a confirmed drain; the data files no longer hold the rows | M7g2 (2) |
| A7 | Archive timing on Cloud Run: rows per batch, wall time and memory per run against the 100 s service timeout | M7g2 (1), owner request |
| A8 | Teardown leaves nothing: the catalog service, its database, the warehouse bucket and every grant | inventory |

Not covered: several catalog instances at once (the module keeps one, `min_instances = 1`); a catalog with
`ingress: "internal"` (needs Direct VPC egress; a second run if wanted); the housekeeping's own 7-day snapshot expiry
(A6 exercises `expireSnapshots` through erasure completion instead); S3 Tables (AWS, separate).

## 1. Before the run: tooling to build (GA-a, offline, agent work)

Built and tested offline on 2026-12-06 (see "Tooling as built" below). A check whose tooling is missing is reported
**not run**, never passed.

1. `stack.mjs --archive [--erasure]`: generate the run stack from `stacks/gcp-firestore-archive.ts` with the run's name,
   disposable protection, the operator member and the JWT issuer; `--erasure` adds a `subjectIndex` whose suppression
   secret and pepper are Secret Manager resource names the operator creates (section 2.3), and the `erasure:*` scopes
   the probes need.
2. `archive.mjs`, offline-tested like the other probes:
   - `seed --count <n> --days-ago 32 [--overflow] [--users 2]`: writes events with backdated `receivedAt` through the
     Firestore store adapter from the operator machine (ADC), as the Cloudflare run backdated rows in D1. 32 days is past
     the 30-day `retentionDays` bootstrap gives a project (no command changes it; archival compares `receivedAt` with
     it). Two issues, two users (for erasure), one payload over 200,000 bytes (an overflow blob in GCS). Prints counts
     and ids only.
   - `state`: each project's archive state and lease from the store, and the table's snapshots from the catalog (ids,
     operation, added and deleted files and records). No row values.
   - `read`: through the API with a minted JWT: the issue list, an archived event, the overflow event, timing per call.
   - `catalog`: `GET /catalog/v1/config` with an ID token for a given service account (impersonation) and with none;
     reports status codes.
   - `files`: lists the warehouse's data files and checks that none still holds an erased subject's rows (reads the
     Parquet columns for the user fields; prints counts only).
3. `inventory.mjs`: add the catalog service, its Firestore database, the warehouse bucket and the archive topics,
   subscriptions and Scheduler jobs to the `--expect empty` categories.
4. `logs.mjs --only archive`: per archive run, rows, wall time and the final status from the archive service's logs;
   memory from Cloud Run's container memory utilisation metric.

### Tooling as built (2026-12-06)

What differs from the list above, or what the run must know:

- `node scripts/gcp-verify/stack.mjs --archive [--erasure] [--stack-name <name>]` writes to `.agents-workspace/tmp/ga`.
  The stack adds the `record` and `bootstrap` roles (grouped recording is the platform default) and a `catalog_url`
  output. `--erasure` reads the secret resource names from `ERRTRAQ_GCP_ERASURE_SECRET` and
  `ERRTRAQ_GCP_PEPPER_SECRET`. The `subjectIndex` alone schedules `erasure-worker` on the archive service; the
  `erasure:*` scopes come from the minted token (`ctx.apiToken(scope)`), not the stack.
- Run `pnpm build` first: outside vitest the scripts resolve the workspace packages to `dist`.
- Pass the same `--run-id` to `seed`, `read` and `state --check-gone --count <n> [--overflow]`; event ids derive from
  it. The overflow event is event 0 and counts inside `--count`.
- `state`, `files` and the catalog calls act as the api service account by default (`--as` overrides). The operator
  therefore needs `roles/iam.serviceAccountTokenCreator` on the `api` and `archive` accounts (and on `consumer` for
  the catalog denial check, skipped without it): a temporary grant, approved and removed in teardown like the others.
- `files --erased <values> --kept <values>` decodes every object under the table location with the repository's
  `scanTableForSubject` and reports objects holding each value (not row counts); a kept value must be found, so the
  scan is shown to see rows.
- The archive worker logs only `Archival run finished {projectId, batches, rows, lagMs, continued}` (plus lease lost
  and failed). `logs.mjs --only archive` takes wall time and status from the Cloud Run request log, matched by trace or
  by instance and time, and memory from Monitoring at one-minute resolution. Matching without a `trace` is untested
  against real Cloud Run; an unmatched run is reported as not determined.
- Unknown until the run: whether the catalog answers `/catalog/v1/config` without `?warehouse=` (the probe retries
  with it on 400 or 404), and whether Monitoring accepts the p99 aligner as written.

## 2. Setup

### 2.1 Time, money and the stop time

Budget **4 to 6 hours** in one sitting, plus index builds. The catalog keeps one instance warm with CPU always
allocated, billed every minute it exists, so apply late and destroy promptly. Before any creation the owner records a
spend limit and a **stop time**; before every cloud step print the minutes left, and past it stop and ask (default:
teardown). A budget alert is not a cap. Estimate at execution time from current prices: two Cloud Run services with
min instances (the catalog; the Errtraq roles scale to zero), Firestore (two databases, the index builds), GCS, Pub/Sub,
Scheduler, Secret Manager, Cloud Build for the catalog image, logging.

### 2.2 Project, identities and credentials

Use `G8_RUN1_PLAN.md` sections 1.1 to 1.3 and `G8_RUN3_PLAN.md` section 1 for the tools, the API list, scoped
application default credentials (`ERRTRAQ_GCP_ACCESS_TOKEN_CMD`, no fallback to the main login), the Errtraq JWT key
and the operator identity. Add the APIs `secretmanager.googleapis.com` and `cloudbuild.googleapis.com`. Export the run
values in the shell, never in this file: `$PROJECT`, `$REGION`, `$STACK` (20 characters at most), `$RUN_DIR` (a new
directory under `.agents-workspace/tmp`, mode 0700), `$CATALOG_IMAGE`, `$OPERATOR_SA`. Print no token, DSN, secret or
row value.

### 2.3 Images and secrets

1. The catalog image: build `lakekeeper-firestore` with its `deploy/cloudbuild.yaml` at a recorded commit into the run's
   Artifact Registry repository; pin it by digest in `ERRTRAQ_GCP_CATALOG_IMAGE` (the module refuses `:latest`).
2. The Errtraq image: from a clean worktree at a recorded commit, `scripts/gcp-verify/image.mjs` dry run, then
   `--execute` after approval; pin by digest in `TF_VAR_CLOUD_RUN_IMAGE`.
3. For the erasure variant: two Secret Manager secrets (the suppression secret and pepper `p1`, 32 random bytes each,
   created with umask 077 from a file that is then shredded); record their resource names. The stack names them; the
   services read them.

## 3. Plan, review and apply

Generate the root (`errtraq infra generate`), `terraform init`, save a plan, and show it to the owner with its JSON
inspected privately. Apply exactly that saved plan, one root per command. Re-plan after any change, drift or failed
apply; a repeat plan must exit 0 before the checks. Review in the plan:

- The catalog service: the pinned digest, `min_instances = 1`, ingress `all`, no `allUsers` invoker; `run.invoker` for
  the archive and api service accounts only.
- The catalog's Firestore database and its 34 indexes; `roles/datastore.user` for the catalog's account only, with the
  IAM condition on that database's name.
- The warehouse bucket: no versioning, no soft delete (an erasure must remove the bytes), uniform access; object
  create, delete, get and list for the archive account; get and list for api.
- The `archive.project` topic and its push subscription to `archive` with the push identity; the archive service has
  internal ingress; Scheduler jobs for the planner and housekeeping (and `erasure-worker` in the erasure variant).
- Nothing unrelated: no primitive roles, no public invoker, no secret values in the plan.

Export the outputs (`terraform output -json`) to a protected file for the probes.

## 4. Run order and pass criteria

Run the base stack first; add the erasure variant by changing the generated stack and applying again only after the
base checks pass (one more reviewed plan).

| Step | Action | Pass |
| --- | --- | --- |
| 1 | Apply, repeat plan, `deploy --only settings` | Services, subscriptions and IAM read back as planned. |
| 2 | A1: index states right after apply, then after the catalog's first request | All 34 `READY` before the archive's first call; record how long the builds took. The catalog's account reads and writes its database; a request with the archive account's identity to that database is denied by the condition (a Firestore REST call from the operator impersonating that account). |
| 3 | A2: `archive.mjs catalog` | No identity: 403. The operator without `run.invoker`: 403. Impersonating the archive account: 200 with the config. |
| 4 | Remote bootstrap, mint a JWT with `event:*` (and `erasure:*` later) | As in G8 run 3 section 6.1. |
| 5 | A3 and A5: `archive.mjs seed --count 1000 --days-ago 32 --overflow --users 2` | Seed reports 1000 rows and one overflow blob, all past the project's 30-day `retentionDays`. |
| 6 | Wait for the planner's next tick (or run the Scheduler job once with the owner's approval) | Push delivery to `archive` (A4, from its request log); the warehouse created on first use (A3, the catalog's log and the bucket); one append snapshot with the seeded rows (`archive.mjs state`); the hot rows and the overflow blob gone. |
| 7 | `archive.mjs read` | The issue list and an archived event come back; the overflow event's payload is whole; record the timings (Cloudflare: 5 to 7 s per archived read). |
| 8 | A7: `seed --count 20000 --days-ago 32`, the next tick, `logs.mjs --only archive` | Per run: rows, wall time, memory, status. Pass if every run ends well inside 100 s; if any run nears it, record it and stop the timing part (a design change, TODO M7g2 (1)). |
| 9 | Apply the erasure variant (new plan); send 10 live events for user 1 and 10 for user 2 through ingest (the SDK probe), so the subject index has active rows (seeded rows bypass ingest and are found in the archive by selector); then submit an erasure request for user 1 by email | `received` then `active-purged` (user 1's live events gone from the active store) then `archive-masked` (a snapshot adding deletion vectors): user 1's rows are gone from API reads, user 2's remain. |
| 10 | Wait for `archive-erased`, then `confirm-drain` (Pub/Sub's 7-day retention otherwise gates `done`) | `archive-erased`: `hardErase` rewrote the touched files. After the confirm, the next tick reaches `done`, which expires the older snapshots; `archive.mjs files` finds none of user 1's rows in any data file still in the bucket, and user 2's rows remain readable. |
| 11 | Inventory, teardown (section 6) | A8. |

Stop on any FAIL or unexpected SKIP and report. Intentional skips are recorded with the reason.

## 5. Failure handling

Stop on a failed check, an unexpected grant, a leaked credential, an unexplained 401 or 403, or a failed apply. Keep the
state, the timestamps and the credentials needed for cleanup. Do not fix IAM, ingress or code ad hoc: write the finding,
get the owner's approval for a concrete change and a fresh plan. A wrong catalog answer is first checked against the
catalog repository's own tests (`~/Source/lakekeeper-firestore`) before Errtraq's code is changed.

## 6. Teardown and inventory

The owner reviews the destroy plan. The stack is disposable, so the bucket and databases go with it: the catalog
module sets `force_destroy` on the warehouse bucket and allows the database's deletion outside production (check both
in the plan). Then, separately and each approved: the
Secret Manager secrets, the run's images (both repositories), the Artifact Registry repository if created for the run,
temporary IAM grants, and the scoped credentials and local run files. Run `inventory.mjs --expect empty` with the
archive categories, and record Firestore's database-name retention (a deleted database's name cannot be reused for a
while), enabled APIs and anything still deleting.

## 7. After the run

- JOURNAL entry with the results per check (A1 to A8), the timings and the cost once billing shows the day.
- `docs/content/docs/gcp/archive.mdx`: replace "Not run against a real project" with what passed; `index.mdx`'s
  Google Cloud sentence; `TODO.md` M7g2 (1) and (2) closed or narrowed.
- Fix any failure with a regression test before calling it done.
