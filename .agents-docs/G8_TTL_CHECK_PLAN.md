# G8 TTL check: Firestore TTL deletion lag

Purpose: measure how long Firestore takes to delete a document after its TTL field expires. Runs 1 and 2 could
not: the planted document was still present 48 and 16 minutes after expiry when their stacks were torn down. The
owner chose a cheap long-lived check (JOURNAL "2026-11-28 — G8 close-out decisions"). It needs the owner's
go-ahead before anything is created, as in run 2.

Scope: one Firestore database with a TTL policy on `kv.expireAt` and one planted document, polled for up to 24
hours. No Terraform, no Cloud Run, no image. The measurement is of Firestore's TTL service, which does not depend
on the rest of the Errtraq stack; the TTL field and collection group are the ones `kv-firestore` uses.

## 1. Setup

- Credentials: the scoped application default credentials of `G8_RUN2_PLAN.md` section 1 (a fresh
  `CLOUDSDK_CONFIG` directory under the ignored workspace, `gcloud auth application-default login` into it) and
  the same `ERRTRAQ_GCP_ACCESS_TOKEN_CMD`. Revoke and delete them at the end (section 4).
- Names: `$TTL_STACK`, a stack name never used before in the project (a deleted Firestore database id stays
  blocked for a while, so names are not reused between runs). The database is `$TTL_STACK-kv`, which is what the
  probe derives from `ERRTRAQ_GCP_STACK=$TTL_STACK`.
- State directory: `.agents-workspace/tmp/g8ttl` (git-ignored), as `ERRTRAQ_GCP_STATE_DIR`.
- The Firestore API is already enabled from the earlier runs; check, do not enable anything else.

## 2. Create (after the owner's go-ahead)

```sh
gcloud firestore databases create --database="$TTL_STACK-kv" --location="$REGION" --type=firestore-native --project="$PROJECT"
gcloud firestore fields ttls update expireAt --collection-group=kv --enable-ttl --database="$TTL_STACK-kv" --project="$PROJECT"
gcloud firestore indexes fields update expireAt --collection-group=kv --disable-indexes --database="$TTL_STACK-kv" --project="$PROJECT"
```

The last command mirrors the module's single-field index exemption on `expireAt`, so the database matches what
`kv-firestore` deploys; the probe's policy check itself only requires the TTL policy to be ACTIVE, which can take
several minutes.

## 3. Measure

```sh
node scripts/gcp-verify/ttl.mjs --only policy,plant     # ACTIVE policy, then plant kv/g8-ttl-lag-<run> expiring now
node scripts/gcp-verify/ttl.mjs --only watch --minutes 1440 --interval 600
```

`watch` reads the document every 10 minutes and stops when it is gone; each read that finds it updates
`lastSeenAt`. The result is a bound: "deleted between X and Y minutes after expiry". If the operator machine
sleeps or the watch is interrupted, rerun `--only check` (or `watch` again): the bounds widen but stay correct.
Stop at 24 hours: Firestore documents TTL deletion as typically within 24 hours of expiry, so a document still
present then is itself the result ("more than 24 hours"). Record the times in the run state, not in tracked files.

Cost: an empty Standard database, one document and about 150 reads. No billable compute.

## 4. Teardown

```sh
gcloud firestore databases delete --database="$TTL_STACK-kv" --project="$PROJECT"
CLOUDSDK_CONFIG="$ERRTRAQ_ADC_DIR" gcloud auth application-default revoke
```

Then delete the scoped credential directory. Leftovers: the database id stays blocked for reuse for a while.

## 5. Record

Append the bounds to `JOURNAL.md` (dated entry, no project ids or names) and close the TODO item "G8: TTL deletion
lag is still not measured". If the lag routinely exceeds the KV entries' lifetime margin, note it for the
`kv-firestore` design (explicit deletes stay primary; TTL is a backstop).
