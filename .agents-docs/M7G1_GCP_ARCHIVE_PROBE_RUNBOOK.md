# M7g1: the GCP archive probe, owner runbook

Status: prepared in M7g1 (2026-11-29), not yet run. An agent wrote the probe; only the owner runs it, against a throwaway GCP
project. Agents never run it and never touch a cloud account. The model is `M6K0_PROBE_RUNBOOK.md`.

What it answers (`M7_PLAN.md` section 3.6), in order, by driving errtraq's own code (the native Iceberg engine in
`packages/adapters/archive-iceberg/src/native`, the catalog client, and `blob-gcs`) against the BigLake (Lakehouse for Apache
Iceberg) REST catalog:

1. v3 table creation and a deletion-vector commit with `assert-ref-snapshot-id` and `assert-table-uuid`, and a `hardErase`
   replace snapshot.
2. Table location control: the catalog chooses locations (a random suffix); does a `gs://` mapper cope?
3. The OAuth scope, and whether a Cloud Run runtime service account token is accepted.
4. Vended credentials with `blob-gcs`.
5. BigQuery reading a v3 table (optional).

The output decides D9 (`M7_PLAN.md` section 7): native engine on BigLake, Lakekeeper on Cloud Run, or defer (section 7 below).

The script is `scripts/gcp-archive-probe/probe.mjs` (library `lib.mjs`). It is tested offline (`pnpm test`,
`scripts/gcp-archive-probe/probe.test.mjs`: the guards, argument parsing, the `gs://` mapping against fixture paths, and the step
logic against the in-memory fake catalog with `s3://` rewritten to `gs://`). That proves nothing about Google. It never runs in
`pnpm test` against a real project: the real path needs `ERRTRAQ_GCP_ARCHIVE_PROBE=1`, a project id and a typed confirmation.

Documentation this runbook rests on (all fetched 2026-11-29; re-check before acting, the BigLake pages are Preview-adjacent and
change):

- https://docs.cloud.google.com/biglake/docs/blms-rest-catalog (endpoints, client setup, IAM, limitations; the page carries no
  update date in the fetched text). Facts used: global endpoint `https://biglake.googleapis.com/iceberg/v1/restcatalog`, regional
  `https://biglake.LOCATION.rep.googleapis.com/iceberg/v1/restcatalog`; warehouse `bl://projects/PROJECT_ID/catalogs/CATALOG_ID`
  for multiple-bucket catalogs and `gs://BUCKET` for single-bucket ones; header `x-goog-user-project` (the billed project);
  header `X-Iceberg-Access-Delegation: vended-credentials` only for vending; Iceberg v2 GA, v3 Preview, v1 unsupported; Parquet
  only; `metadata.json` capped at 1 MB; `write.data.path` and `write.metadata.path` changes prohibited; table paths nest under the
  namespace path with a random suffix; tokens last one hour; no OAuth scope named; API `biglake.googleapis.com`.
- https://docs.cloud.google.com/lakehouse/docs/credential-vending (vending mode, the catalog service account needs
  `roles/storage.objectUser` on the buckets and the role grant can fail right after creation; clients need `roles/biglake.editor`
  to get write-scoped vended credentials; the response key names and the token lifetime are not stated: the probe records them).
- https://docs.cloud.google.com/lakehouse/docs/table-options (cited from `M7_PLAN.md` 3.6, not re-fetched: automatic compaction and
  expiry need v2, copy-on-write and default paths, so they do not apply to errtraq's v3 deletion-vector tables).

## 1. Setup

Use a throwaway project with billing, nothing else in it. Pick a region (below `REGION`) and keep catalog, bucket and Cloud Run in
it. Every resource the probe uses is named `errtraq-probe-<suffix>`; the probe refuses any other name.

```sh
export PROJECT=<throwaway project id>
export REGION=<a region, for example the one you deploy errtraq to>
SUFFIX=$(date +%m%d)
export BUCKET=errtraq-probe-$SUFFIX
export CATALOG=errtraq-probe-$SUFFIX
gcloud config set project "$PROJECT"
gcloud services enable biglake.googleapis.com storage.googleapis.com iamcredentials.googleapis.com
gcloud services enable bigquery.googleapis.com          # only for step 5
gcloud services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com   # only for the Cloud Run job variant
```

The bucket, with uniform bucket-level access, in the same location as the catalog (the docs require one jurisdiction):

```sh
gcloud storage buckets create "gs://$BUCKET" --location="$REGION" --uniform-bucket-level-access
```

IAM for the identity that runs the probe (your user, or the service account of step 3, called `$PROBE_SA` below). Per the BigLake
page: `roles/biglake.admin` on the project (catalog and table creation) and `roles/storage.admin` on the bucket (the page asks
Storage Admin for the administering identity; `roles/storage.objectUser` is enough for the data steps once the catalog exists).
Write them with `gcloud projects add-iam-policy-binding` and `gcloud storage buckets add-iam-policy-binding`. Note the exact set you
needed in the results block (question 3 depends on it).

Create the catalog. Run the probe twice, once per credential mode, because question 4 needs the vended one and questions 1 to 3 want
the end-user one (the engine writes with its own identity there, like errtraq on Cloud Run would):

```sh
gcloud biglake iceberg catalogs create "$CATALOG" --project "$PROJECT" --catalog-type biglake \
  --default-location "$REGION" --credential-mode end-user
```

For the vended run, create a second catalog (`errtraq-probe-$SUFFIX-v`, `--credential-mode vended-credentials`) and grant its
catalog service account (the console shows a `blirc-...` account on the catalog details page) `roles/storage.objectUser` on the
bucket. Wait a minute and retry if the grant fails (the service account is eventually consistent). Check the command flags with
`gcloud biglake iceberg catalogs create --help`; they are quoted from the docs page and may have moved.

Prerequisites on your machine: Node `^22.18.0 || >=23.6.0`, `pnpm install && pnpm build`, `gcloud` logged in, and for the ADC route
`gcloud auth application-default login` (or `--impersonate-service-account=$PROBE_SA`).

## 2. Cost

A run stores well under 10 MB and issues a few hundred catalog and storage requests (defaults: 6 events, 6 commits in the burst;
at most 100 with `--commits`). Storage and operations are cents. BigLake catalog operations and BigQuery on-demand bytes (step 5)
are billed: read the current pricing pages before you start. The script drops its own tables with purge, deletes its own objects,
and prints what is left; section 8 deletes the rest. Do not leave the bucket or catalogs around.

## 3. Question 3 first, by choosing the identity

The probe takes its token from one of two sources and records which scopes it carried and whether the catalog accepted it.

- `--auth adc` (the default): `gcloud auth application-default print-access-token`. Run it locally. Recommended first pass is a
  service account standing in for the Cloud Run runtime account, so the identity matches production without leaving your laptop:
  ```sh
  gcloud iam service-accounts create errtraq-probe-sa
  export PROBE_SA=errtraq-probe-sa@$PROJECT.iam.gserviceaccount.com
  # grant $PROBE_SA the roles of section 1, and yourself roles/iam.serviceAccountTokenCreator on it
  gcloud auth application-default login --impersonate-service-account="$PROBE_SA"
  ```
  An ADC token carries the scopes ADC was created with (normally `cloud-platform`); the probe cannot narrow them.
- `--auth metadata`: the metadata server of a Cloud Run job or service, through `@moriyoshi/errtraq-gcp-auth`'s
  `MetadataTokenSource`. This is the real answer to "is a Cloud Run runtime service account token accepted", and the only form that
  can request a narrower scope (the `auth-scope` step tries `cloud-platform`, then `devstorage.read_write` alone). It needs the repo
  built into an image. A sketch, untested (the repo has no image for this): a `node:22` Dockerfile that copies the checked-out,
  built workspace, with `CMD ["node","scripts/gcp-archive-probe/probe.mjs","run", ...]` and the flags below, built with
  `gcloud builds submit`; then
  ```sh
  gcloud run jobs deploy errtraq-probe-job --image "$IMAGE" --region "$REGION" --service-account "$PROBE_SA" \
    --set-env-vars ERRTRAQ_GCP_ARCHIVE_PROBE=1 --args=...   # the probe flags, see section 4
  gcloud run jobs execute errtraq-probe-job --region "$REGION" --wait
  gcloud logging read 'resource.type="cloud_run_job"' --limit 200 --format='value(textPayload)'
  ```
  The report is printed to stdout (the markdown table), so it lands in the job log; the JSON files inside the container are lost.
  If you skip this variant, say so in the results block: question 3 is then "ADC token for a service account accepted; Cloud Run
  metadata path not exercised", and D9 must keep that as an open risk (it is low: `gcp-auth`'s metadata source is already proven
  against Cloud Run for Pub/Sub, GCS and Firestore).

## 4. The run

Look at the plan first (no network, no token):

```sh
export ERRTRAQ_GCP_ARCHIVE_PROBE=1
node scripts/gcp-archive-probe/probe.mjs run --dry-run \
  --project "$PROJECT" --catalog "$CATALOG" --bucket "$BUCKET" --disposable --confirm "$PROJECT/$CATALOG"
```

Then the run. Required, and a missing or mismatched one is a refusal with exit status 2 before any request: the environment variable,
`--project`, `--catalog` and `--bucket` (both `errtraq-probe-...`), `--disposable`, `--confirm <project>/<catalog>` typed in full,
and the bucket must be empty. Optional: `--warehouse` (default `bl://projects/<project>/catalogs/<catalog>`; use `gs://<bucket>` for a
single-bucket catalog), `--catalog-uri` (the regional endpoint), `--user-project`, `--storage vended` (the engine writes with the
vended token instead of ADC; the end-user run must use `adc`), `--bigquery`, `--commits`, `--events`, `--keep` (do not clean up at
the end), `--run-id`.

```sh
node scripts/gcp-archive-probe/probe.mjs run \
  --project "$PROJECT" --catalog "$CATALOG" --bucket "$BUCKET" --disposable --confirm "$PROJECT/$CATALOG" \
  --auth adc --bigquery --run-id gp01 | tee .agents-workspace/tmp/gcp-archive-probe-run1.md
```

Second run, the vended catalog (needs an empty bucket again; the first run's cleanup leaves it empty):

```sh
node scripts/gcp-archive-probe/probe.mjs run \
  --project "$PROJECT" --catalog "$CATALOG-v" --bucket "$BUCKET" --disposable --confirm "$PROJECT/$CATALOG-v" \
  --auth adc --storage vended --run-id gp02 | tee .agents-workspace/tmp/gcp-archive-probe-run2.md
```

Exit status: 0 when no step raised an error, 1 when some step errored (a `differs` result is not an error: it is an answer), 2 on a
refusal. The run cleans up after itself; if it crashed, `node scripts/gcp-archive-probe/probe.mjs cleanup <same flags> --run-id <id>`
drops the tables, the namespace and the ledger's objects (never a listing). Reports and the ledger go to
`.agents-workspace/tmp/gcp-archive-probe/<run id>.*.json` (the wire log of every call: method, path, status, timing, rate-limit
headers, a scrubbed error body; never a credential; tokens are scrubbed from everything).

| Step | Question | What it records | How to read it |
| --- | --- | --- | --- |
| `preflight` | safety | the bucket is empty | refusal otherwise |
| `config` | 3 | `GET /v1/config` with the token and `x-goog-user-project`: effective `uri`, `prefix`, default and override keys, the `endpoints` list | an error here (401, 403) is question 3's answer: copy the body into the results block; missing roles show here |
| `auth-scope` | 3 | `tokeninfo` scopes and whether the token is a service account; with `--auth metadata`, the status of `/v1/config` under `cloud-platform` and under `devstorage.read_write` alone | `cloudPlatformScope.status` 200 means the account's token works; `devstorageOnlyScope` 401 or 403 means a catalog scope is needed (name which one the error body asks for) |
| `create-v3`, `create-v2-fallback` | 1 | whether a v3 table is created (Preview), the `format-version`, `location`, metadata location, `next-row-id`; on failure whether v2 is accepted | `differs` with a v2 table means v3 is refused; the engine then needs position deletes (`capabilities.rowDelete: "position-delete"`) |
| `load` | 2, 4 | the table location scheme, bucket and suffix; whether `gsLocationMapper` maps it and round-trips; that `s3LocationMapper` rejects it (it will: the shipped mapper is s3-only); vended-credential config key names (never values) | `gsMapper.key` set and `roundTrips` true: a `gs://` mapper (about 20 lines, in `lib.mjs`) is all question 2 needs. `differs`: the location is not in our bucket (a `bl://` or another form), so the data steps are skipped |
| `vended` | 4 | `blob-gcs` driven by the vended token: put, get, head, list and delete inside the table prefix, then a put outside it | `works` and `scopedToTablePrefix: true` is the best case. A put outside succeeding means the token is bucket-wide. A skip on the end-user catalog is expected |
| `append` | 1 | files written by `blob-gcs` are accepted in a commit; the custom summary (`errtraq.batch-id`) survives; the native reader reads the rows back; which objects the catalog wrote itself | `differs` with a rejected commit: copy the body (a manifest or metadata validation message) |
| `stale-requirement` | 1 | a stale `assert-ref-snapshot-id` and a wrong `assert-table-uuid` are rejected (status and body) | accepted means the 409 retry and stale-holder fencing do not hold: stop |
| `deletion-vector` | 1 | `deleteWhere` commits a Puffin deletion vector and the native reader hides the rows | a rejection (400 or 422 naming deletion vectors or puffin) means v3 deletes are not usable through this endpoint |
| `hard-erase` | 1 | the rewrite and `replace` snapshot; hits a decoding scan still finds before expiry | a failing `replace` commit (summary or operation validation) fails the erasure design |
| `bigquery` | 5 | with `--bigquery`: a `COUNT(*)` through the BigQuery REST API over the v3 table, against the native reader's count | equal counts mean BigQuery reads v3 and applies the deletion vector. The table name form `project.catalog.namespace.table` is UNVERIFIED: if BigQuery rejects it, find the working form in the console and record it |
| `expire` | | `remove-snapshots` through the API and which objects disappeared; no hit of the subject left | native expiry is mandatory here (the 1 MB metadata cap and no managed expiry for v3) |
| `commit-burst` | | N sequential appends: latency, commit status counts, 429 or `RESOURCE_EXHAUSTED`, then a `snapshots=all` load and the metadata bytes | extrapolate bytes per snapshot against the 1 MB `metadata.json` cap to bound how many snapshots can accumulate between expiries |
| `drop-*`, `delete-ledger-objects`, `drop-namespace`, `remaining` | safety | cleanup of what this run made, and what is left | `httpStatus` other than 2xx or 404 on a drop: delete by hand (section 8) |

## 5. Question 5, by hand if `--bigquery` was not enough

If the `bigquery` step failed on the table name only, open BigQuery in the console, find the catalog under Explorer, and run a
`SELECT COUNT(*)` on the table the probe created before cleanup (rerun with `--keep` to leave it, then `cleanup`). Record the working
table path and whether v3 and deletion vectors read correctly. BigQuery reading is a convenience for operators, not a dependency of
the archive path: a negative answer does not block D9.

## 6. Optional: the Lakekeeper-on-Cloud-Run fallback

Do this only if section 7 says the native route on BigLake is blocked. Lakekeeper is the documented fallback
(https://docs.lakekeeper.io/docs/0.13.x/storage/, cited in `M7_PLAN.md` 3.6; the deployment facts below are UNVERIFIED and are the
things to check, not instructions to trust).

What to deploy, in the same throwaway project:

- Cloud SQL for PostgreSQL (smallest tier) as Lakekeeper's database, reached through the Cloud SQL connector from Cloud Run.
- The Lakekeeper image on Cloud Run (a service, min instances 1 for the check), its runtime service account with
  `roles/storage.objectUser` on the bucket, a GCS storage profile with "GCP system identity" credentials (the Cloud Run runtime
  account) and the bucket, vended credentials turned on if you want question 4 on this route.
- Lakekeeper's own auth: for the probe, a static or service-account-token mode is enough; record which you used.

What to check. The probe refuses any catalog host that is not Google (and `--stand-in` refuses Google hosts), so it cannot be pointed
at a `*.run.app` Lakekeeper as it stands; that is deliberate for the opt-in default. For this optional section, make a one-run local edit
to `googleHost` in `lib.mjs` to accept your service host (and a bearer token your Lakekeeper accepts), and note in the results that you did. Checks: that the image starts on Cloud Run with a scale-to-zero profile or needs
a minimum instance, cold start time and Cloud SQL connection behaviour, that v3 and deletion-vector commits pass (the same table of
section 4), that the GCS profile with system identity works without a key, and the monthly cost of the always-on part (Cloud SQL
plus a minimum instance). Record whether Lakekeeper's token vending for GCS is downscoped. Tear down Cloud Run, Cloud SQL and the
secrets in section 8.

## 7. What each answer decides (D9)

- Native on BigLake is viable when: `create-v3` is `ok`; `append`, `deletion-vector` and `hard-erase` are `ok`; `stale-requirement` is
  rejected both ways; `load` shows a `gs://` location the mapper handles; and `auth-scope` shows the Cloud Run runtime account's
  token accepted (or the scope needed is a plain grant). Then M7g2 adds a `gs://` `LocationMapper` to `archive-iceberg/native`,
  an `archive-iceberg` catalog auth mode that draws its bearer token from `gcp-auth` (the catalog client has `bearer` with a lazy
  secret function, so a token function is enough; the `x-goog-user-project` header needs a small client option), and the Terraform
  grants from section 1.
- Question 1 negative (v3 or deletion vectors rejected): v2 with position deletes (supported by the engine as
  `rowDelete: "position-delete"`) if `create-v2-fallback` and a position-delete commit pass, else Lakekeeper on Cloud Run (section 6), else defer.
- Question 2: if the catalog also fixes locations so the engine cannot place its own files (it should not need to), the
  mapper is enough. If a location is in a bucket other than the probe bucket, errtraq needs one `BlobStore` per bucket: that is a design
  change, call it out.
- Question 3: if only a user token works and the runtime service account is refused, native on Cloud Run is blocked until an
  impersonation or workload route exists: Lakekeeper (system identity) or defer. A narrower scope accepted is a security note
  for the Terraform, not a blocker.
- Question 4: `scopedToTablePrefix` true plus `works` lets the Cloud Run archive role run without bucket IAM on its own account
  (least privilege, the better route). A bucket-wide vended token or no vending means the role needs `roles/storage.objectUser` on the
  archive bucket directly, as on AWS.
- Question 5: informational. Positive makes BigQuery the cheap operator query route over the archive; negative is a documented
  limitation.
- `commit-burst`: if 429s appear, size the archive worker's continuation messages and Scheduler cadence accordingly. The bytes
  per snapshot bound the maximum snapshots between expiries (1 MB cap): make the archive cron's expiry cadence explicit.
- Everything blocked: defer M7g2 and keep `supportsArchive: false` on Cloud Run (G-archive stays open).

## 8. Results block, and teardown

Paste the markdown the run printed (run 1, and run 2 for the vended catalog) into a dated `JOURNAL.md` entry together with this block,
filled in:

```
M7g1 results (date, gcloud version, node version, project region)
Endpoint form used (global or regional) and the warehouse form:
Roles actually needed (list):                       <- Q3
Token source tried (adc user / adc impersonated SA / metadata Cloud Run job) and result:   <- Q3
Scopes (tokeninfo) and the narrower-scope result:   <- Q3
v3 create: ok | differs | error (body):             <- Q1
append / deletion-vector / hard-erase: ok | error (status, body):      <- Q1
stale requirements enforced: yes | no:              <- Q1
table location form (scheme, bucket, suffix shape), gsLocationMapper ok: yes | no:   <- Q2
vended: key names, scoped to the prefix (yes/no), token lifetime seen, blob-gcs works (yes/no):   <- Q4
BigQuery: table name form, count equal (yes/no):    <- Q5
commit burst: median ms, 429s, snapshots, metadata bytes (extrapolate to 1 MB):
Lakekeeper section run (yes/no) and notes:
D9 recommendation (native | lakekeeper | defer) and why:
```

Teardown, in this order (the probe already deleted its tables, namespace and objects; check each is empty first):

```sh
gcloud biglake iceberg catalogs delete "$CATALOG" --project "$PROJECT"       # and "$CATALOG-v"; check --help for the exact name
gcloud storage rm --recursive "gs://$BUCKET"                                   # deletes the bucket and anything left in it
gcloud run jobs delete errtraq-probe-job --region "$REGION"                    # if you made it
gcloud iam service-accounts delete "$PROBE_SA"                                 # if you made it
gcloud auth application-default revoke                                         # if you logged in just for this
```

Best of all, delete the whole throwaway project (`gcloud projects delete "$PROJECT"`) and check the billing console after a day.

## 9. How the script keeps you safe

- Every refusal happens before any request: no `ERRTRAQ_GCP_ARCHIVE_PROBE=1`, no `--disposable`, a project that is not a project id,
  a catalog or bucket not named `errtraq-probe-...`, a `--confirm` that is not exactly `<project>/<catalog>`, a catalog URI that is not
  an https Google URL, and `--storage-endpoint` (a real run uses the Google storage endpoint itself). `--stand-in` is the mirror
  image: it refuses Google hosts, so the local stack cannot be pointed at a project nor the project at a stand-in.
- The bucket must be empty when `run` starts.
- It creates only a namespace `probe_<run id>` and its tables (`events`, a v2 fallback if needed), and the objects those tables
  hold. It records everything in the ledger (`<run id>.state.json`); cleanup acts on the ledger only, and refuses a ledger of another
  project, catalog or bucket. It never creates a catalog, bucket, service account or Cloud Run resource: you do, by hand, above.
- It sends the token only to the catalog, `blob-gcs` (storage), Google `tokeninfo` (in a POST body, so not in a URL or the wire
  log) and, with `--bigquery`, BigQuery. Tokens are never printed, logged or written: they are scrubbed from every recorded
  message, and the wire log keeps no headers except rate-limit ones. Credentials are never flags.
