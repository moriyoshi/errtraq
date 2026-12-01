# M6k0: the R2 Data Catalog probe, owner runbook

Status: prepared in M6l3 (2026-11-28). Run on the owner's account on 2026-12-01 at the owner's request (run `cf02`; answers in
`M6J_WORKERS_ARCHIVE.md` section 1.5); the section 4 maintenance questions were not run, since compaction stays off. Run 1 used
R2 S3 credentials derived from the account API token (access key = token id, secret = SHA-256 of the token value) and the
Cloudflare API instead of wrangler (`POST /accounts/<id>/r2-catalog/<bucket>/enable`). Earlier: Owner decision (`M6_PLAN.md`, "Archive decisions after M6j", item 5): M6
closes on the local proof, and this probe stays an open TODO for the owner. Agents do not run it against any account.

What it answers: the items `M6J_WORKERS_ARCHIVE.md` section 1.5 lists as unknown, by driving the real native committer
(`packages/adapters/archive-iceberg/src/native`) against a real R2 Data Catalog (Basin Catalog) in a throwaway bucket:
create a v3 table, append, write a deletion vector, hard-erase, expire, read back, then (after you enable the catalog's own
maintenance) observe what compaction and expiry did. The script is `scripts/r2-catalog-probe/probe.mjs` (library
`lib.mjs`). It is tested offline against an in-memory catalog (`pnpm test`, `scripts/r2-catalog-probe/probe.test.mjs`) and
against the local Lakekeeper stack (`standin.opt-in.test.mjs`); neither proves anything about Cloudflare.

## 1. Prerequisites

- A Cloudflare account you may spend a little on, and a bucket that holds nothing else. The probe refuses a bucket whose name
  does not start with `errtraq-probe-` and refuses a non-empty bucket at the start of a run.
- Node `^22.18.0 || >=23.6.0` and a built workspace: `pnpm install && pnpm build` (the script imports the built packages
  `@moriyoshi/errtraq-archive-iceberg` and `@moriyoshi/errtraq-blob-s3`).
- `wrangler` (any current version) logged in to the account, only to create the bucket and enable the catalog.
- Two credentials, both scoped to the probe bucket and both short-lived (delete them in step 6):
  1. A Cloudflare API token for the catalog: the permission groups "Workers R2 Data Catalog Write" and "Workers R2 Storage
     Bucket Item Write" (the names in the Basin Catalog "Manage catalogs" page, fetched 2026-11-28; re-check them in the
     dashboard). Restrict it to the one bucket if the token form offers it. The read-write group is needed because creating
     tables and committing needs the write permission.
  2. An R2 S3 API token (access key id and secret), permission "Object Read & Write", restricted to the one bucket. The probe
     writes Parquet, Avro and Puffin files through the S3 API, which is what the data files of a Worker-written table
     look like to the catalog (see question 10 below).
- The catalog URI and warehouse name, which `wrangler r2 bucket catalog enable <bucket>` prints (the formats are not
  documented; recording them is part of question 1). Run `npx wrangler r2 bucket catalog --help` for the current
  subcommand names: the Basin Catalog docs call this area "Manage catalogs" and "Table maintenance".

## 2. Cost

The run stores under a few MB and issues a few hundred S3 and catalog requests (the defaults: 12 commits in the burst, 6
events; at most 100 commits with `--commits`). On the standard storage class that is inside the R2 free tier for storage and
operations. The catalog is billed on operations and compaction since 2026-08-03 (the Basin changelog); read the current
pricing page before you start and set `--commits` low if in doubt. Compaction and snapshot expiration, which you enable in
step 4, are catalog-side jobs billed on their own; disable them again in step 6.

## 3. The run

Set the credentials in the environment (never as flags; the script reads them from the environment only and ignores any such flag) and choose names:

```sh
export CLOUDFLARE_API_TOKEN=...        # the catalog token
export R2_ACCESS_KEY_ID=...            # the R2 S3 API token
export R2_SECRET_ACCESS_KEY=...
ACCOUNT=<32-hex account id>
BUCKET=errtraq-probe-$(date +%m%d)     # must start with errtraq-probe-
npx wrangler r2 bucket create "$BUCKET"
npx wrangler r2 bucket catalog enable "$BUCKET"   # prints the catalog URI and the warehouse name
CATALOG_URI=...                         # as printed
WAREHOUSE=...                           # as printed
```

Look at the plan first (no network, no secrets printed):

```sh
node scripts/r2-catalog-probe/probe.mjs run --dry-run \
  --account "$ACCOUNT" --bucket "$BUCKET" --disposable --confirm "$ACCOUNT/$BUCKET" \
  --catalog-uri "$CATALOG_URI" --warehouse "$WAREHOUSE"
```

Then the run itself. All of these are required, and a missing or mismatched one is a refusal with exit status 2 before any
request is sent: `--account`, `--bucket`, `--disposable`, `--confirm <account>/<bucket>` (typed out in full),
`--catalog-uri` (an https Cloudflare URL), `--warehouse`, and the three environment variables. Note the run id it prints; later
phases need it.

```sh
node scripts/r2-catalog-probe/probe.mjs run \
  --account "$ACCOUNT" --bucket "$BUCKET" --disposable --confirm "$ACCOUNT/$BUCKET" \
  --catalog-uri "$CATALOG_URI" --warehouse "$WAREHOUSE" --run-id mm01 | tee .agents-workspace/tmp/r2-probe-run.md
```

Exit status: 0 when no step raised an error, 1 when some step errored (a `differs` result is not an error: it is an answer),
2 on a refusal. Reports and the ledger go to `.agents-workspace/tmp/r2-probe/<run id>.*.json` (the full wire log of every
catalog call: method, path, status, timing, rate-limit headers, a scrubbed error body; never a credential).

The steps, and which question each answers:

| Step | Question (`M6J` 1.5) | What it records |
| --- | --- | --- |
| `preflight` | (safety) | the bucket is empty |
| `config` | 1 endpoint list and URI form | `GET /v1/config`: effective `uri`, `prefix`, default and override keys, the `endpoints` list if the catalog sends one |
| `create-v3`, `create-v2-fallback` | 2 v3 acceptance | whether a v3 table is created and what `format-version`, `location`, metadata location form and `next-row-id` come back; on failure, whether a v2 table is accepted |
| `load` | 1 and 9 | the table location form (scheme, bucket), the config key names, and what `X-Iceberg-Access-Delegation: vended-credentials` returns (key names only, never values) |
| `append` | 3 external-file registration | files written by the committer through the S3 API are accepted in a commit; the custom summary (`errtraq.batch-id`) survives; the native reader reads the rows back; which objects the catalog wrote itself |
| `stale-requirement` | 5 requirement enforcement | a stale `assert-ref-snapshot-id` and a wrong `assert-table-uuid` get a 409 (or something else; the status and body are recorded) |
| `commit-validation` | 3 | on a scratch table, whether a commit naming a manifest list that does not exist is rejected (this poisons the scratch table, which is dropped in cleanup) |
| `deletion-vector` | 4 DV and Puffin acceptance | `deleteWhere` commits a Puffin deletion vector; the native reader hides the rows |
| `hard-erase` | 3 and 4 | the rewrite and `replace` snapshot commit; how many hits a decoding scan still finds before expiry |
| `expire` | 7 | `remove-snapshots` through the API is accepted; which objects disappeared; no hit of the subject is left after |
| `commit-burst` | 8 commit limits, long snapshot lists | N sequential appends: latency, commit status counts, any 429 or `42901` or `retry-after`, then a `snapshots=all` load with its size and time |
| `maintenance-state` | 6 and 7 | the table as the catalog's compaction and expiry will find it |

## 4. The maintenance questions (questions 6 and 7), by hand

The REST commit API cannot enable the catalog's own compaction or snapshot expiration; Wrangler or the dashboard does. The
probe can only observe the effect. After the `run` phase, and while the table and bucket still exist:

1. Enable compaction on the probe table or catalog (`npx wrangler r2 bucket catalog compaction --help` for the current
   syntax; the docs describe a per-catalog and a per-table switch, a 64 to 512 MB target and a manual "queue" action in the
   dashboard). Use the smallest target the option accepts so the small probe files qualify, and trigger a run manually if the
   dashboard offers it.
2. Enable snapshot expiration with the smallest `--older-than-days` and `--retain-last` the option accepts (the docs show
   defaults of 30 days and 5 snapshots and an example of 7 and 10; no minimum is documented, so the smallest accepted value is
   itself an answer: write it down, including any error text).
3. Give the probe a few more snapshots to work on, wait for the jobs (they are asynchronous; expect minutes to hours; write
   down how long it took), then observe:

```sh
node scripts/r2-catalog-probe/probe.mjs observe --append-more 4 \
  --account "$ACCOUNT" --bucket "$BUCKET" --disposable --confirm "$ACCOUNT/$BUCKET" \
  --catalog-uri "$CATALOG_URI" --warehouse "$WAREHOUSE" --run-id mm01
```

`observe` may be repeated. It records the snapshot operations now in the table (a `replace` you did not write is compaction),
files named `compacted-`, the objects the catalog removed from the ledger, the objects it wrote itself, and whether any row
the deletion vector masked came back when the native reader reads the table (`maskedRowsResurrected`). A non-zero
`maskedRowsResurrected` means the catalog's compaction does not apply deletion vectors: the plan then keeps compaction off
for the events table (`M6J` 1.4 and 8.1).

## 5. Question 10: binding-written versus S3-written objects

Nothing outside a Worker can write through an R2 binding, and R2 holds the same objects whichever API wrote them, so the probe
cannot separate the two: `append` answers the part that matters (a catalog accepts a commit that names files it did not
write). If the catalog turned out to track object provenance, the first deployed Worker of M6 would show it as a failed
commit. Record "not separable from outside; confirm in the first Worker deploy" and move on.

## 6. What to record, and cleanup

Paste the markdown the run printed (or the JSON reports) into a dated `JOURNAL.md` entry, with the exact catalog URI form,
warehouse form, location form, the wrangler version, and for every question the answer (accepted, rejected with status and
body, enforced, not enforced). Update `M6J_WORKERS_ARCHIVE.md` section 1.5 and the plan.

Then clean up. `cleanup` drops the tables and the namespace this run created (the table drop purges the files the catalog
tracks) and deletes the objects the ledger names that still exist; it never lists a prefix to delete and never touches an
object the ledger does not name. What the catalog wrote itself (metadata JSON, for example) stays and is printed:

```sh
node scripts/r2-catalog-probe/probe.mjs cleanup \
  --account "$ACCOUNT" --bucket "$BUCKET" --disposable --confirm "$ACCOUNT/$BUCKET" \
  --catalog-uri "$CATALOG_URI" --warehouse "$WAREHOUSE" --run-id mm01
```

Finally, by hand: disable the catalog (`npx wrangler r2 bucket catalog disable "$BUCKET"`, check `--help`), delete the bucket
(`npx wrangler r2 bucket delete "$BUCKET"` after emptying it in the dashboard; Cloudflare refuses to delete a non-empty
bucket), and revoke both API tokens.

## 7. What the answers change

From `M6J` 8.1 (the plan's own fallbacks; none is chosen here):

- `create-v3` fails, or `deletion-vector` is rejected: v2 table with Parquet position deletes plus native rewrite, or defer
  the Workers archive.
- `append` fails with a path or provenance complaint: switch the `BlobStore` to `blob-s3` with vended credentials (`load`
  records whether they are offered), or write a `LocationMapper` for the URI form the catalog uses (the committer assumes
  `s3://<bucket>/<key>`; `load` flags any other form as `differs` and skips the data steps, so you will see it).
- `stale-requirement` shows a stale requirement accepted: the 409 retry and the stale-holder fencing do not hold on this
  catalog; stop and re-plan before any archive write goes to production.
- `maskedRowsResurrected` above zero: leave compaction off for the events table, or make erasure copy-on-write (`copy-on-write`
  is a value of `capabilities.rowDelete`).
- Catalog expiry removes objects the native `expireSnapshots` also targets: harmless (both are idempotent); record it.
- A 429 or `42901` in `commit-burst`: record the rate and size the continuation messages of the archive worker accordingly.

## 8. How the script keeps you safe

- Every refusal happens before any request: no `--disposable`, a bucket name without the `errtraq-probe-` prefix, a `--confirm`
  that is not exactly `<account>/<bucket>`, a catalog URI that is not an https Cloudflare URL, a missing credential, and `--s3-endpoint` (a real run derives `https://<account>.r2.cloudflarestorage.com`
  itself). `--stand-in` is the mirror image: it refuses Cloudflare hosts, so the local stack cannot be pointed at an account
  nor the account at a stand-in.
- The bucket must be empty when `run` starts.
- Everything written is in the ledger (`<run id>.state.json`); cleanup acts on the ledger only, and refuses a ledger of another
  account or bucket.
- Secrets are never printed, logged or written: they are scrubbed from every recorded message, and the wire log keeps no
  headers except rate-limit ones.
