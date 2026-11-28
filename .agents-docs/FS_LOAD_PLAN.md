# Firestore grouped-ingest comparison plan

This is an operator-run plan, not an authorization to access a cloud account. Nothing in this
plan has been run against a real project. Use the disposable project, access controls, budget
alert, plan review, bootstrap and inventory procedures in [G8 run 1](./G8_RUN1_PLAN.md). Choose
the same project, region, stack name, Pub/Sub and Cloud Run settings for both images. Set the
run stack to grouped recording and disable the ingest rate limit for this controlled comparison;
do not mix unrelated traffic into the project. Verify `record` has its own ordered subscription.
This is separate from the open G8b Cloud SQL connection-cap load question.

## Images and isolation

Build one image from `948b61d`, immediately before FS-stats, and one from the current reviewed
HEAD. The newer image also includes REC-bytes and the probe's logging hooks, so the result is the
combined effect of those changes, not a perfectly isolated statistics-only experiment. The old
image lacks the logging hooks and its retry and redelivery counts are unavailable. The hooks log
at `warn`, so keep the current stack's Cloud Run `logLevel` (CR-log, `c8c80ad`) at `info` or
`debug` for the run; `error` would hide them.

From a clean repository, prepare an isolated baseline worktree under the ignored workspace:

```sh
git worktree add --detach .agents-workspace/worktrees/fs-load-baseline 948b61d
cd .agents-workspace/worktrees/fs-load-baseline
pnpm install --frozen-lockfile
pnpm build
node scripts/gcp-verify/stack.mjs --rate-limit disabled --out .agents-workspace/tmp/fs-load
node packages/cli/dist/bin.js build --stack .agents-workspace/tmp/fs-load/stack.ts --out .agents-workspace/tmp/fs-load/build
node scripts/gcp-verify/image.mjs --build-dir .agents-workspace/tmp/fs-load/build
```

The last command is a dry run. After the owner reviews its output, the operator repeats it with
`--execute`, and records the digest; follow G8 run 1 for registry credentials and image handling.
Repeat the stack/build/image commands from the current checkout with the same flags and record its
digest separately. Never mix packages or generated bundles from the two revisions. Diff the
generated function roles, environment, bindings, queue settings and runtime configuration; stop
if any differ beyond the expected statistics infrastructure and image. Newer G8 changes can
otherwise invalidate the comparison even when the same command-line flags are used.

For each image and profile, start with a **fresh store database and fresh Sentry project**, and
the same stack configuration, index state, limits, region and service concurrency. Generate the
root and review a Terraform plan before each operator-controlled apply, bootstrap, and capture
outputs as in G8 run 1. A fresh database per profile avoids historical issue counts and list-page
contamination. Firestore database IDs may have a reuse delay; wait or use a fresh disposable
project. Do not infer that `--disposable` verifies the actual cloud resource: it is an explicit
operator assertion, and the reviewed plan is the authority. Keep both image digests, revision,
stack config, database identity, traffic and start/end times with the results.

## Commands

Export `PROJECT` and `REGION` for the disposable project, and set the G8 bootstrap JWT key and
access-token settings as in run 1. `--project`, `--stack`, and `--disposable` are mandatory. Use
the same profile flags for both images. Set `BASELINE` to `--baseline` only for `948b61d` and to
an empty value for the newer image. Use a distinct `--run-id` for each invocation and ensure the
output file does not exist; the probe refuses to overwrite results.

```sh
node scripts/gcp-verify/run.mjs --probes load --project "$PROJECT" --region "$REGION" --stack gcp-g8 --disposable --outputs .agents-workspace/tmp/g8/outputs.json --profile hot --events 200 --issues 1 --concurrency 8 --cardinality 4 --size 1024 --metric-wait 300 --run-id hot-old --baseline
node scripts/gcp-verify/run.mjs --probes load --project "$PROJECT" --region "$REGION" --stack gcp-g8 --disposable --outputs .agents-workspace/tmp/g8/outputs.json --profile spread --events 200 --issues 20 --concurrency 8 --cardinality 4 --size 1024 --metric-wait 300 --run-id spread-old --baseline
node scripts/gcp-verify/run.mjs --probes load --project "$PROJECT" --region "$REGION" --stack gcp-g8 --disposable --outputs .agents-workspace/tmp/g8/outputs.json --profile wide --events 20 --issues 1 --concurrency 4 --cardinality 4 --size 800000 --metric-wait 300 --run-id wide-old --baseline
```

For the new image repeat each command with a new database and project, the same flags, replace
`old` in `--run-id` with `new`, and omit `--baseline`. Results go under `--state-dir` (default
`.agents-workspace/tmp/g8`). Compare corresponding files without cloud access:

```sh
node scripts/gcp-verify/load.mjs --compare .agents-workspace/tmp/g8/fs-load-hot-old-hot.json .agents-workspace/tmp/g8/fs-load-hot-new-hot.json
```

`--timeout` bounds the drain poll in seconds (default 300, maximum 3600); `--events` is capped at
5000, `--issues` at 100, `--concurrency` at 64, `--cardinality` at 10, and `--size` at 900000
padding bytes. Total padding is capped at 128 MiB. The wide profile approaches the ingest
envelope limit, but cannot be assumed to exercise REC-bytes: payloads larger than 200000 bytes
are moved to blob storage before recording, and Pub/Sub push invokes the record handler with one
delivery at a time. The handler's existing 3 MiB decoded-prefix bound also precedes the store
budget. Exercise REC-bytes with its explicit adapter and grouped-handler regression tests; this
deployed probe measures the realistic large-envelope path, not a guaranteed split.

The probe polls for exact issue counts and checks every event ID, the 24-hour series, and four
allow-listed facet distributions. Baseline statistics, index and TTL checks are unavailable.
For the new image the Firestore admin API checks the facet composite index, TTL policy and one
bucket's expiry field; TTL deletion is not tested. The probe never deletes or acknowledges DLQ
messages. Log counts are observed lower bounds: ingestion delay, truncation, missing delivery
attempts and unrelated traffic can undercount or contaminate them. Pub/Sub and Firestore Monitoring
samples are per service/database over minute-aligned windows, can include adjacent traffic, and
include the probe's own polling and correctness reads. They can lag by several minutes.
`--metric-wait 300` is outside the end-to-end timing and improves but
does not guarantee coverage. Missing or inaccessible data is reported unavailable, not zero.
See [Monitoring metrics](https://cloud.google.com/monitoring/api/metrics_gcp_d_h) and
[Pub/Sub monitoring](https://cloud.google.com/pubsub/docs/monitoring).

## Time and cost estimate

Allow 5 minutes of metric wait plus up to the 5-minute drain timeout per profile; deployment,
index creation, database recreation and teardown add variable time. Six image/profile runs thus
need at least 30 minutes of metric waiting, plus infrastructure setup and any retries. A timeout
or a skipped metric is not a performance result.

Illustrative **us-central1**, on-demand USD list-price calculation checked 2026-11-28, before free
tiers: 840 total events over six runs, assuming 10 Firestore writes and 20 reads per event, gives
8,400 writes and 16,800 reads. At $0.09 and $0.03 per 100,000 respectively, those operations are
about $0.0126. Assuming three billed seconds at 1 vCPU and 0.5 GiB per event gives 2,520
vCPU-seconds and 1,260 GiB-seconds. At $0.000024/vCPU-second and $0.0000025/GiB-second plus
$0.40/million for an illustrative 2,520 requests, Cloud Run is about $0.065; together about
**$0.08**. These are assumptions, not a ceiling: grouping, retries, cold starts, test queries,
storage, TTL deletes, Pub/Sub, network, logs, image builds and idle resources add costs; prices
and region differ. Check [Firestore pricing](https://cloud.google.com/firestore/pricing) and
[Cloud Run pricing](https://cloud.google.com/run/pricing) for the chosen region and billing mode.

After the owner-approved run, the operator follows G8 run 1's reviewed destroy and
`inventory.mjs --expect empty` procedure, including its list of resources outside Terraform.
Save the result JSON, skipped measurements, duration, cost observations, image digests and inventory
outcome. The probe itself never performs teardown.
