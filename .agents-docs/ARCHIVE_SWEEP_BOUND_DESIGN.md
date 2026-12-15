# Bounding the native archive orphan sweep (design note, 2026-12-15)

Status: the owner chose option B on 2026-12-15. Section 5 questions 2 and 3 took the recommended defaults: the listing sweep stays as a full sweep at most once a day, and one extra intent write and delete per write attempt is accepted. Implemented in 9b25dfe (`native/intents.ts`). Two changes from this note:
* The expiry guard also covers expiries that run sooner than the retention. The erasure worker calls `expireSnapshots(now)`, so every expiry first writes its own immutable marker under `errtraq/intent-state/expiries/`, and an operation without a witness whose start is at or before the largest marked cutoff stays undecided.
* Corrupt intents are moved to `errtraq/intents-corrupt/`, so they cannot exhaust the per-tick bound. Source TODO: "M6k5 follow-ups ... the sweep's per-tick bound (listing and manifest reads are unbounded; needs a cursor)".

## 1. The problem

`sweepOrphans` (`packages/adapters/archive-iceberg/src/native/sweep.ts`) runs once per housekeeping tick on the Workers archive role, under the archive lease of the first project that grants one (`sweepArchiveOrphans` in `packages/core/src/archive-housekeeping.ts`). Each call:

1. lists every object under the table's `data/` and `metadata/` prefixes, all pages;
2. if any candidate is a data file, reads every manifest list of every retained snapshot and every manifest they name (`reachableKeys`);
3. deletes at most `maxDeletes` (1000) unreachable candidates older than the grace.

Only step 3 is bounded. Steps 1 and 2 grow with the table: objects listed grow with every committed batch, and manifests read grow with retained snapshots. On Workers each listing page and each manifest read is a subrequest against the invocation's subrequest limit, plus CPU per tick. Every data file in a committed table is listed on every tick, although almost none of them is ever an orphan.

A listing cursor alone (persist the position, list N pages per tick) bounds step 1 only. Step 2 still needs the full reachable set before any data file can be deleted, because a data file may be named by any retained manifest. So a cursor does not solve this.

## 2. Options

### A. Listing cursor plus a cached reachable set

Persist the listing position. Cache the data-file keys of each manifest (manifests are immutable, so the cache key is the manifest path), so a tick reads only manifests not seen before.

* The cache is the size of the table's file list (every data file key), held in a blob or KV and rewritten as it grows. That moves the unbounded cost from reads to a large state object.
* Correctness depends on the cache and the listing agreeing about a moving table. It is subtle, and a bug deletes committed data.

Not recommended.

### B. Intent records (recommended)

Turn the sweep from "find what nothing references" into "finish what an attempt started".

* **Before its first upload**, every writing attempt (append, deletion-vector commit, rewrite in `append.ts`, `delete.ts`, `rewrite.ts`) generates all of its object names up front (`objectNonce` already makes them independent of content) and puts one intent record: `{ table, createdAt, manifestList, keys: [...] }`. The manifest-list key is the attempt's commit witness, because only a committed snapshot names it.
* **After the outcome is known** (commit returned, or a definite failure), the attempt deletes its intent. On failure it may also delete its own objects right away. That is an optimisation; the sweep covers a crash.
* **The sweep** lists intents only (a short list: in-flight plus crashed attempts). For each intent older than the grace:
  * the loaded metadata has a snapshot whose `manifest-list` equals the intent's witness: the attempt committed. Delete the intent only;
  * otherwise delete the intent's `keys`, then the intent.
  * Bound: at most N intents per tick (N fixed, for example 50; an append names a handful of objects), resuming from the oldest. No data or metadata listing and no manifest reads: the witness check uses the metadata the store already loads.
* **Snapshot expiry guard.** The witness check is valid only while the committed snapshot is still retained. Expiry keeps snapshots for `DEFAULT_SNAPSHOT_EXPIRY_DAYS` (7) and the grace is about an hour plus the lease, so a healthy sweep decides long before. An intent older than the retention window minus a margin is never deleted from: keep its objects, log an alarm and leave it for an operator. This fails closed.

Where intents live: in the warehouse beside the table, outside the `data/` and `metadata/` prefixes the catalog owns (for example `<warehouse root>/errtraq-intents/<namespace>/<table>/<nonce>.json`). The native store already writes there, so no new binding or grant is needed. That holds on R2 (one bucket binding) and on GCS (the archive identity). Putting intents in the store's KV would add a dependency between the archive adapter and the active store, which the archive port does not have.

Costs: two extra object writes per attempt (put and delete of the intent), on the archive role only. A commit whose intent delete fails leaves an intent that the next sweep resolves as committed, which is harmless.

### C. Measure first, change nothing

Cloudflare run 1 never saw a slow tick. The table there was one 321 KB data file. The cost is real only for large tables.

## 3. Migration if B is chosen

Orphans written before intents exist have no intent, so B alone never removes them. Keep today's listing sweep as a **full sweep** that runs rarely (for example once a day, or as an operator command) with a listing cursor, and run the intent sweep on every tick. The full sweep can also stay as a backstop for objects whose intent put failed before the first upload. That case leaves no object, because the attempt aborts before uploading.

## 4. Tests B needs

* The crash matrix in `native/test-support/matrix.ts` gains cells for each crash point:
  * before the intent put (no objects);
  * after some uploads (the sweep deletes them);
  * after the commit and before the intent delete (the sweep keeps the objects);
  * after the intent delete.
* A committed attempt is never deleted, including when the intent outlives the grace and the sweep runs concurrently with a new append under the same lease rules.
* The expiry guard: an over-age intent leaves its objects and logs.
* The per-tick bound: N intents, resuming in order.

## 5. Questions for the owner

1. Option B, A or C?
2. With B: keep the listing sweep as a daily full sweep, or as an operator command only?
3. With B: is an extra object write and delete per archive attempt acceptable on R2? Class A operations: about two more per batch.
