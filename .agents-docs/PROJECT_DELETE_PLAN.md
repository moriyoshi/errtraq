# Project deletion plan

Status: design, 2026-12-10. No code changes accompany this document. It resolves the open item
"M4h follow-up: a project-delete flow must call `purgeProjectArchive` (and delete the active rows);
none exists yet" (`.agents-docs/TODO.md`), and the sentence in ARCHITECTURE.md "Archive-side
housekeeping" that says `purgeProjectArchive` is "called by a future project-delete flow".

Owner decisions (2026-12-10, fixed, not reopened here):

1. A new scope `project:admin` (Sentry's name). It is NOT implied by `event:write` or any other
   scope, and only it may delete a project.
2. Mark, then purge in the background. `DELETE /api/0/projects/{org}/{project}/` answers 204 at
   once; the project immediately disappears from the API (404 on its routes, absent from lists);
   its DSN keys stop ingest (ingest answers as for an unknown key); a bounded, resumable cron job
   removes everything else.

Contents: 1 Sentry semantics, 2 inventory, 3 state model, 4 purge job, 5 port changes, 6 grants,
7 API and UI, 8 interactions, 9 slices, 10 open questions, 11 what surprised me in the code.

All paths are relative to the repository root. Line numbers are as of commit `ae7f26d`.

## 1. Sentry's semantics (checked against getsentry/sentry master, 2026-12-10)

`ProjectDetailsEndpoint.delete` (`src/sentry/core/endpoints/project_details.py`, `def delete`, scope
map `"DELETE": ["project:admin"]` at the endpoint's `scope_map`):

* Needs only `project:admin` (a PUT or GET accepts `project:read` / `project:write` / `project:admin`,
  the DELETE accepts `project:admin` alone).
* Atomically flips `status` from `ACTIVE` to `PENDING_DELETION` (`filter(status=ACTIVE).update(...)`),
  schedules a deletion (`CellScheduledDeletion.schedule(project, days=0)`), writes an audit entry
  and calls `project.rename_on_pending_deletion()`, which renames the slug and name so the slug is
  free for a new project at once.
* Returns 204 with no body, also when the project was already pending (the `updated` guard only
  skips the scheduling).
* The shared project base (`src/sentry/api/bases/project.py`, `if project.status != ObjectStatus.ACTIVE`)
  answers 404 (`ProjectDoesNotExist`) for every other route of a non-active project, so a second
  DELETE of the same project is a 404 in practice. Sentry's project serializer does not expose a
  `pending_deletion` status to API clients because the project is not reachable at all; Errtraq
  need not add one (`projectJson`, `packages/http/src/api-mappers.ts:15`, has no `status`).
* Errtraq's own difference: Sentry's DELETE also needs sudo/password confirmation when the project
  has seen events (`require_sudo`). Errtraq has no sudo concept; `project:admin` is the whole gate.

## 2. Inventory: everything a project owns

A project id is a decimal-digit string (ARCHITECTURE.md "Ports"), allocated from the durable KV
counter. Every row below is keyed by the project id except where noted; the project's slug is a
natural key inside its organization.

### 2.1 Active store, per adapter

Port surface: `ProjectRepo` (`packages/core/src/ports.ts:76`), `IssueRepo` (:108), `EventRepo` (:135),
`ReleaseRepo` (:155), `MetaRepo` (:236), `IssueStatsRepo` (:314), `ActiveStore.kv` (:367 onward).

**store-sql (SQLite, Postgres, MySQL; D1 and libsql share the schema)**, created in
`packages/adapters/store-sql/src/schema.ts` (`createInitialSchema` :258 and the migration steps;
D1 repeats the steps in `d1/migrate.ts`):

| Table | Per-project rows | Selector | Notes |
| --- | --- | --- | --- |
| `projects` | the project record (`data` JSON, `scope` = org id, `lookup` = slug, `version` = `alertRulesVersion`, `state` column unused) | `pk` | holds alert rules and rate limits. Unique index `project_slug_unique (scope, lookup)` (schema.ts:~235). |
| `keys` | DSN keys | `project_id` | unique `keys_public_unique (lookup)`; `getKey` reads by public key (`store.ts:638`). |
| `issues` | issue rows | `project_id` | `issues_global_id (issue_id)` serves `getById`. |
| `events` | event rows (JSON, overflow key inside `data`) | `project_id` | the only table with unbounded per-project volume. |
| `issue_stats_hourly`, `issue_tag_counts`, `issue_tag_totals` | statistics (all-time counters, never decremented) | `project_id` (+ `issue_id`) | no `expiry` sweep removes the facet tables (`IssueStatsRepo.deleteBefore` deletes hourly buckets only, ports.ts:~355). |
| `releases` | releases | `project_id` | unique `(project_id, lookup)` = version. |
| `bundles`, `bundle_debug_ids` | artifact bundle rows and debug-ID ownership markers | `project_id` | pending, active and claimed states. |
| `archive_states` | the archival watermark and the lease | `project_id` (pk) | created by the first `ArchiveWorker.acquire`, also for lease-only holders. |
| `erasures` | the erasure ledger (pending rows hold the plaintext selector) | `project_id` | `done` rows hold a salted selector hash only. |
| `subject_manifests` | per-day subject-index manifest reference | `project_id` | fenced by the archive lease (`MetaRepo.compareAndSetSubjectManifest`, ports.ts:~270). |
| `kv_entries` | the durable KV facet | key prefix | not project-keyed in the table; see 2.3. |
| `tokens` | dropped by migration v7 (schema.ts:~160); legacy only | | nothing to do. |
| `orgs` | NOT project-owned | | untouched. |

**store-dynamodb** (one table, `packages/adapters/store-dynamodb/src/keys.ts` `partition()` and the
per-file key builders; design in `.agents-docs/DYNAMODB_DESIGN.md` "Keys, items and sparse indexes"):

| Item (PK prefix) | Where built | Contents |
| --- | --- | --- |
| `PROJECT\|<p>` | `projects.ts:175` | project record, plus the `entity-list` and `project-org` GSI attributes |
| `PROJECTSLUG\|<org>\|<slug>` | `projects.ts:177` | slug natural-key marker |
| `KEY\|<publicKey>`, `KEYID\|key\|<id>`, the active-key guard | `projects.ts:38`, keys in `projects.ts` | DSN keys and their markers (`getKey` is one strong GetItem) |
| `IS\|<p>\|<issue>`, `ISSUEID\|<issue>` | `issues.ts:35-36` | issue and the immutable global pointer (`getById`) |
| `EV\|<p>\|<event>` | `events.ts` | events; GSIs `event-project-time` (shards 1..4) and `event-issue-time` |
| `HB\|<p>\|<issue>` (day items, `ttlEpoch`), `FV\|<p>\|<issue>\|<key>`, `FT\|<p>\|<issue>` | `stats.ts:45-49` | hourly buckets (TTL 31 days), facet value counters (GSI `facet-count`), per-issue totals (no TTL) |
| `REL\|<p>\|<release>`, `RELEASE\|...` version marker | `releases.ts:8` | releases |
| `BUNDLE\|...` (bundle row and manifest chunk items), `DEBUG\|<p>\|...` | `bundles.ts` | bundles and debug-ID markers (pending items have no TTL, DYNAMODB_DESIGN "Bundle lifecycle") |
| `ARCHIVE\|<p>`, `ERASURE\|<p>\|<id>`, `SUBJECTMANIFEST\|<p>\|<day>` | `meta.ts:23-27` | archive state and lease, ledger (sparse GSIs `erasure-all`, `erasure-project`, `erasure-state`, `erasure-project-state`), subject manifests |
| `KV\|<key>` | `kv.ts` | the durable KV facet (2.3) |

GSIs (13): `entity-list`, `project-org`, `event-project-time`, `event-issue-time`, `issue-id`,
`issue-last`, `issue-first`, `issue-count`, `facet-count`, four `erasure-*`. All are sparse and
`KEYS_ONLY`, so deleting an item removes its index entries; no index needs a separate step. The
GSIs are eventually consistent, which matters for "done" (section 4.4): a `Query` can miss an
item written seconds ago.

**store-firestore** (`packages/adapters/store-firestore/src/`):

| Path | Where built | Notes |
| --- | --- | --- |
| `projects/{p}` | `projects.ts:31` | the project document |
| `projects/{p}/events/{e}` | `events.ts:37` | |
| `projects/{p}/issues/{i}` and its subcollections `statsHours` (TTL `expiresAt`), `statsFacets`, `statsFacetTotals` | `issues.ts:15`, `stats.ts:26-36` | Firestore does not cascade: deleting a parent document leaves its subcollections |
| `projects/{p}/releases/{r}`, `bundles/{b}`, `debugIds/{h}` | `releases.ts:33-40` | |
| `issueIds/{issue}` | `issues.ts:35` | global pointer |
| `keys/{hash}` | `projects.ts:200,229` | DSN keys |
| `markers/...` (`project-slug`, `key-id`, `release`, `org-slug`) | `projects.ts:32`, `releases.ts:40` | natural-key markers |
| `erasures/{p}\|{id}`, `subject-manifests/{p}\|{day}`, `meta/archive\|{p}` | `meta.ts:25-29` | |
| `kv/{key}` | `kv.ts` | durable KV facet (2.3) |

**store-memory** (`packages/adapters/store-memory/src/store.ts`, wrapped by `withIdentifierLimits`
at :105; `packages/testing/src/memory-active.ts` re-exports it): in-process maps for the same item
types; it is the reference for the contract suite and has no persistence.

### 2.2 Blob prefixes

Key builders found by grep (`packages/core/src`):

| Prefix | Builder | Per-project listable | Notes |
| --- | --- | --- | --- |
| `envelopes/<p>/<ts>/<id>/<uuid>` | `ingest.ts:157`; recovered by `recover-ingest.ts:24` (lists the whole `envelopes/` prefix, all projects) | yes, `envelopes/<p>/` | the consumer deletes after processing; leftovers are orphans, lifecycle-expired (`blob-orphan-expiry.ts:40`) |
| `payloads/<p>/<eventId>` | `consumer.ts:374`; ownership test `retention.ts:26` | yes, `payloads/<p>/` | overflow event payloads; deleted with the event by retention and archival |
| `payloads/records/<p>/<eventId>/<ts>-<uuid>` | `consumer.ts:425`; accepted by `record-handler.ts:95` | yes, `payloads/records/<p>/` | grouped-mode claim checks; lifecycle-expired (`blob-orphan-expiry.ts:41`) |
| `artifacts/bundles/<p>/<checksum>` | `artifact-bundles.ts:75` | yes | |
| `artifacts/manifests/<p>/<checksum>/<expiry>` | `artifact-bundles.ts:81` | yes | immutable manifest keys |
| `artifacts/deploys/<p>/<releaseId>.json` | `artifact-bundles.ts:83` | yes | |
| `artifacts/chunks/<orgId>/<sha1>` | `artifact-bundles.ts:73` | NO, organization-scoped | not project-owned; 7-day lifecycle; leave alone |
| `subject-index/v1/p/<p>/d/<day>/{append,compact,tombstone,manifest}/...` | `subject-index.ts:31-32,175` | yes, `subject-index/v1/p/<p>/` | personal-data-adjacent digests; maintained under the archive lease |
| `erasure/<p>/<id>/files.json` | `erasure.ts:65` | yes, `erasure/<p>/` | archive file lists of a request |
| `archive-overflow/<p>/<seq>-<owner>-<n>.json` | `archival.ts:123` | yes, `archive-overflow/<p>/` | batch manifests; plus the LEGACY form `archive-overflow/<p>%2F<seq>-...` (`archive-housekeeping.ts:146`), listable as the prefix `archive-overflow/<p>%2F` |
| `cron/bundle-cleanup-cursor`, `cron/bundle-orphan-sweep-cursor` | `bundle-cleanup.ts:96`, `bundle-orphan-sweep.ts:11` | n/a | global cursors; they hold opaque project-list positions, which stay valid when a project row vanishes (keyset cursors, `store.ts` `list` uses `pk > after`) |
| Iceberg table files (data, deletion vectors, metadata) | `archive-iceberg` | n/a | owned by the archive adapter, not the primary blob keys (2.4) |

Project ids are digit strings, so `payloads/12/` never matches `payloads/123/` or `payloads/records/`.

### 2.3 KV keys (`packages/core/src/kv-groups.ts:27-81`)

The KV port has no listing (`ports.ts:701`: `increment`, `get`, `put`, `delete`), so a family can
be cleaned per project only when its keys are derivable.

| Family | Group | Project-keyed? | Action |
| --- | --- | --- | --- |
| `ingest-rate:` | volatile | by DSN key | fixed-window counter with TTL; expires alone |
| `rate:` (issue-rate windows, `rate:charged:`, `rate:outcome:`) | volatile | by project and issue | TTL windows; expire alone |
| `alert:sent:`, `alert:freq:` | volatile | by rule and issue | TTL; expire alone |
| `alert:last:<ruleId>` | durable | by rule id (rule ids are minted by the server) | TTL 90 days, renewed only by deliveries; expires alone. A display timestamp, no PII. Deleting would need a durable KV `delete` grant for no benefit: leave it. |
| `erasure-suppress/<p>/<kind>/<hmac>` | durable, NO TTL | key embeds `<p>`, rest is HMAC | not enumerable. Derivable only from a ledger request that is not `done` (its selector is still stored): `ErasureSuppression.retract(projectId, selector, requestedAt)` (`erasure.ts:235`). `done` requests already retracted at completion (`erasure.ts:962`). |
| `erasure-drain/<p>/<id>` | durable, NO TTL | yes | `kv.delete` per request id from the ledger (`erasure.ts:386,914,968`) |
| `bootstrap:project-id` | durable | global counter | MUST NOT be reset or decremented (3.5) |
| `bootstrap/...` | durable | the DSN vault of the Kubernetes and Cloudflare bootstrap (`kv-groups.ts:45`) | holds the bootstrap project's DSN; see 8.7 |

So the only per-project KV state that does not expire by itself is the erasure suppression and
drain markers of requests that were still unfinished.

### 2.4 Archive

`ArchiveStore.deleteProject(projectId)` (`ports.ts:592`; contract `packages/testing/src/contracts.ts:3261`)
masks every archive row of the project (deletion vectors on v3; the bytes stay until compaction
and snapshot expiry, `archive-iceberg/src/native/store.test.ts:1655`). The core wrapper is
`purgeProjectArchive` (`packages/core/src/archive-housekeeping.ts:127`): it takes the project's
archive lease (`withLease` :~75, which first drives a batch in flight to completion), calls
`deleteProject`, and throws `ArchiveBusyError` when the lease is busy. It has no caller in
production code today (grep: only `packages/testing/src/archival.ts:1005-1013`). On the Workers
store `deleteProject` degrades to `{ rowsDeleted: 0 }` through `orEmpty` when the engine is
unavailable (`archive-iceberg/src/workers.ts:146-149`); the purge job must treat that as "not done"
only if the adapter reports an unavailable engine through a thrown error, which `orEmpty`
suppresses (see open question Q8).

Physical removal is the table's maintenance: `retention` runs `expireSnapshots` (default 7 days,
`DEFAULT_SNAPSHOT_EXPIRY_DAYS`, `archive-housekeeping.ts:30`). `hardErase` needs a file list from
`deleteWhere`, which `deleteProject` does not return, and DuckDB refuses it on v3 anyway
(ARCHITECTURE.md "Engine support"). Project deletion on the archive is therefore logical
(masked) at "done", and physical after the next snapshot expiry plus the catalog's compaction.

### 2.5 Everything else

* **Subject index**: blob prefix above, plus `subject_manifests` rows. Index entries are digests
  that make an end user findable, so it is the most sensitive leftover after events.
* **Erasure ledger**: `erasures` rows (SQL), `ERASURE|` items (DynamoDB), `erasures/` documents
  (Firestore), and the `erasure/<p>/` blobs.
* **Alert rules**: plain data in the project record (`Project.alertRules`,
  `packages/core/src/domain.ts:119`). They leave with the record. Alert markers are volatile KV.
* **Statistics**: tables and items in 2.1, never decremented by any existing job.
* **In-flight queue messages**: `ingest` claim checks (body `{projectId, blobKey, receivedAt}`),
  `record` messages (inline normalized records or a `payloads/records/` claim blob),
  `archive.project` messages, `notifications` messages. Not deletable by project (the port has no
  selective delete). Handled by dropping at the consumer (8.2), not by purging.
* **Backups**: DynamoDB PITR can retain deleted active data up to 35 days (ARCHITECTURE.md
  "End-user PII erasure"); Iceberg snapshots until expiry. State this in the user docs; it is not
  something the job can change.

## 3. State model

### 3.1 The mark

Add one optional field to `Project` (`packages/core/src/domain.ts:111`):

```ts
deletion?: {
  state: "pending" | "deleted";   // pending: purging; deleted: tombstone
  requestedAt: Timestamp;
  by?: { issuer?: string; subject?: string };  // Principal.issuer / subject; no email or name
  originalSlug: string;           // the slug before the rename (audit)
  purge?: {                       // written only by the purge job
    archivePurgedAt?: Timestamp;
    cleanPassAt?: Timestamp;      // first pass that found nothing left
    passes: number;
  };
  completedAt?: Timestamp;        // only on state "deleted"
}
```

`Project` is plain JSON in every store (SQL `data` column, DynamoDB item, Firestore `data` field),
so no migration and no new column: precedent `rateLimits` and `alertRules`.

Marking is one `projects.put(next, { expectedVersion })` compare-and-set, where `next` is the
live project with `deletion` set, the slug renamed, and `alertRulesVersion` bumped. Reasons:

* `put` without options is last-write-wins (`ports.ts:84-90`, SQL `putProjectIf` store.ts:~106), and
  the rules API re-reads then writes with `expectedVersion` (`alert-routes.ts:585`). A concurrent
  rules write based on the pre-mark record would overwrite the mark unless the mark bumps the
  version it compares. With the bump the loser gets the existing 409.
* The same `put` renames the slug on every store: DynamoDB moves the `PROJECTSLUG|` marker
  ("rename conditionally deletes the old marker", DYNAMODB_DESIGN op map), Firestore moves the
  marker document, SQL updates `lookup` under the unique index, memory rekeys.

The rename is `<slug>-deleted-<id>` truncated to the indexed-text bound of 255 bytes
(`identifier-limits.ts` `assertIndexedText`). This frees the slug at once (3.4).

### 3.2 One central place hides it

`withIdentifierLimits` (`packages/core/src/identifier-limits.ts:126`) is already a core-level Proxy
that every store factory applies to its `ActiveStore` before returning it
(`store-sql/src/store.ts:1325`, `d1/store.ts:29`, `store-dynamodb/src/runtime.ts:98`,
`store-firestore/src/runtime.ts:80`, `store-memory/src/store.ts:105`). Add a sibling decorator,
`withProjectLifecycle`, applied at the same five places (or composed into `withIdentifierLimits`),
that post-filters four reads on `deletion`:

| Method | Behaviour after the change |
| --- | --- |
| `projects.get(id)` | null when `deletion` is set (any state) |
| `projects.getProjectBySlug(org, slug)` | null likewise (the rename already makes the old slug miss) |
| `projects.list(cursor, limit)` | pending and tombstone rows removed from `items`; the page may be short or empty with a cursor |
| `projects.listByOrg(org, cursor, limit)` | same (the contract already allows short pages, ports.ts:92-99) |

And adds the reads only the purge job and the allocator use:

| New method | Behaviour |
| --- | --- |
| `projects.getAny(id)` | the stored record including pending and tombstone (the raw `get`) |
| `projects.listPendingDeletion(cursor, limit)` | walks the raw `list` and keeps `deletion.state === "pending"`; no new index |

Consequences, verified against the code (every project read in the product goes through
`store.projects`, so one filter covers all of them):

| Reader | File | Effect of the filter |
| --- | --- | --- |
| API project routes, org project list, issue by id (`scopedIssue` joins `projects.get`) | `packages/http/src/api.ts:584,593,852,913,1373,1542` | 404 and absent from lists |
| Release routes (also served by the `release` role) | `packages/http/src/release-routes.ts:80,89,107,109` | 404; releases org fan-out skips it |
| Alert rules API re-read | `packages/http/src/alert-routes.ts:585` | 404 |
| Alert evaluation | `packages/core/src/alerts.ts:280-283` | `found?.alertRules` falsy, no alert |
| Notifier | `packages/core/src/notifier.ts:146-157` | `!project` acks and skips |
| Archival worker | `packages/core/src/archival.ts:322-326` | `missing-project`, no lease taken (frees the lease for the purge) |
| Archive planner (`runArchivePlanner`), bundle cleanup (`bundle-cleanup.ts:236,289,335`), retention sweep and stats sweep (`cron.ts:107,129`), archive housekeeping (`archive-housekeeping.ts:288`), subject-index maintenance (`subject-runtime.ts:175`) | listed | the project is not iterated; the purge job owns it |
| Archive orphan-manifest sweep | `archive-housekeeping.ts:195` | `projects.get` null makes it delete the project's `archive-overflow/` manifests without a lease ("no worker runs for an unknown project"); correct here too |
| Per-project rate-limit lookup | `rate-rejection.ts` through `projectReader` (`consumer.ts:40-43`) | null, as for a missing project |

The one reader that must change behaviour on null is the ingest pipeline's commit point (8.2).

Ingest needs no read: it authenticates by `getKey` only (`ingest.ts:79-80`), so revoking the keys
is what stops it (3.3).

### 3.3 The request path, in order

`requestProjectDeletion(store, project, by, now)` in a new `packages/core/src/project-deletion.ts`
(so the future CLI can call it too):

1. Reject with 501 before anything changes when `!store.capabilities.projectPurge` (5.2): no
   silent mark-and-never-purge.
2. `projects.listKeys(project.id)`, `putKey({ ...key, revokedAt: now })` for each unrevoked key.
   Ingest then answers 403 "Invalid Sentry key", the same body as for an unknown key
   (`ingest.ts:80`; revoked and unknown share one branch).
3. `put(next, { expectedVersion: project.alertRulesVersion ?? 0 })`. A `VersionConflictError`
   means another writer won: re-read; if the project is now hidden the answer is still 204 (it is
   being deleted), otherwise retry once.

Revoke before mark is deliberate: if the request dies between the steps, the project is half
dead (cannot ingest) but still visible, and the client's retry converges. The reverse order would
hide the project first, so the retry gets a 404 and the keys stay live until the first purge tick.
The purge job repeats step 2 (idempotent) as its first action anyway.

Step 2 needs the API role to write `keys`. On DynamoDB and Firestore the API already holds generic
`write`; on Postgres and MySQL the API's matrix has `keys: SELECT` only
(`store-sql/src/postgres-roles.ts` `API_PRIVILEGES`, :~155). See 6.2 and Q3.

### 3.4 Slug reuse while purging: allowed (recommended)

Allow it, by renaming at mark time, as Sentry does (section 1). Safe because every durable thing
a project owns is keyed by the project id and ids are never reused (3.5): issue ids are derived
from `(projectId, fingerprint)` (ARCHITECTURE.md "Ports"), blobs, the subject index, KV markers and
archive rows all carry the id. The one organization-scoped key family, `artifacts/chunks/<orgId>/`,
is not project-owned. The alternative (keep the slug until the tombstone is written) blocks an
operator from recreating `web` for hours or days on a large project, and on the SQL stores a
`put` with the old slug fails with the unique-index `ConflictError("Natural key already exists")`
(`store.ts:~100`) that `bootstrapDeployed` then rethrows without explanation
(`bootstrap.ts:93-103`). The tombstone keeps the renamed slug, so it never collides again.

### 3.5 Project ids are never reused: the tombstone

The allocator is `increment("bootstrap:project-id")` followed by a probe `projects.get(id)` until
free (`bootstrap.ts:78-81`), and the KV group description says the probe is what makes a lost
counter "self-heal" (`kv-groups.ts:38-41`). With a hiding `get`, the probe would see a deleted
project as free. Two changes:

* The probe uses `projects.getAny(id)` (so pending and tombstone rows count as taken).
* The purge job ends by writing a tombstone, not by deleting the record: `deletion.state =
  "deleted"`, `completedAt`, and the record reduced to `{ id, orgId, slug (the renamed one), name:
  slug, retentionDays: 1, deletion }` (alert rules, rate limits and the original name leave).
  The row stays forever. A counter reset (a restarted volatile `durableKv`, a restored backup) then
  cannot hand out the id of a deleted project, whose leftovers (a late DLQ replay, an archive
  snapshot, a backup) would otherwise merge into a new project's data and issue ids.

Cost: one small row per deleted project in the project index. The project walks (`list`,
`listPendingDeletion`) hydrate it each time (DynamoDB: one strong read per candidate). Fine for
tens or hundreds of deleted projects; see Q5 for a pruning option.

## 4. The purge job

### 4.1 A new cron job, `project-delete`

New row in `CRON_JOBS` (`packages/core/src/stack-model.ts:87`):

```ts
{ name: "project-delete", schedule: "*/5 * * * *", role: "cron", archiveRole: "archive" }
```

Why not ride on `retention` (`15 * * * *`): retention is hourly and, with an archive, returns early
(`cron.ts:119-128`), so a tick of a few hundred rows would take days for a large project; its
body is also a sweep of every project, which this is not. The same schedule string as
`staged-recovery` and `erasure-worker` means Cloudflare's cron matching by expression
(`cloudflare/src/app.ts:573`, `controller.cron`) needs no extra trigger.

Placement follows `retention` and `erasure-worker`: the `archive` role on a function platform with
an archive (it holds the lease worker, the engine and every archive grant), the `cron` role
otherwise, the single process on standalone. `cronJobRole(job, split)` (`stack-model.ts:120`)
already expresses this. It is scheduled on every function platform (not gated on a `subjectIndex`
or an archive, since the active store and blob prefixes exist everywhere); the sub-steps that need
an archive or a subject index run only when the stack has one.

Touch points (each filters jobs by name today, so a new name needs an explicit line):
`packages/core/src/stack-validation.ts:912-945` (derives `view.triggers`, which the Terraform
modules consume, so no module changes expected), `packages/http/src/role-workers.ts:313-319`
(`hostedJobs`), `packages/platforms/cloudflare/src/app.ts:546-557`,
`packages/platforms/aws-lambda/src/handler.ts:416-418`, `packages/platforms/kubernetes/src/stack.ts:777-786`
(`hostedCronJobs`), `packages/platforms/standalone/src/index.ts:386`, `packages/platforms/browser/src/index.ts:278`,
and the handler in `packages/core/src/cron.ts` (the generic stub at :68-73 logs "not implemented").

### 4.2 Per-tick bounds and resumability

The handler is `ProjectDeletionWorker.run(firedAt)` in `packages/core/src/project-deletion.ts`:

* Selects work with `projects.listPendingDeletion`, oldest `requestedAt` first, at most
  `maxProjectsPerTick` (default 3) so one large deletion cannot starve a small one for more than
  a tick.
* A wall-clock budget as the erasure worker has (`ARCHIVE_BUDGET_FRACTION` 0.6 of the invocation
  timeout, `archival.ts:44`; `DEFAULT_ARCHIVE_INVOCATION_TIMEOUT_MS` 15 min, :47): stop starting a
  new step past it. Work per step is bounded by a row budget (default 500, the retention default
  `maxEventsPerProject`, `cron.ts:62`) and by `DELETE_CHUNK` 25 for event batches (`retention.ts:5`).
* No separate cursor state: each step is "list what is left for this project, delete a bounded
  amount", the same shape as `deleteExpiredEvents` (`retention.ts:42`, "finished batches are gone,
  so the oldest remaining row is always first"). A crash loses at most the step in flight; the next
  tick lists again. Progress that cannot be re-derived (the archive purge was done; the first clean
  pass time) lives in `deletion.purge`, written with `put` and `expectedVersion` (the purge job is
  the only writer of a pending project, so conflicts only arise between two overlapping ticks,
  which every step tolerates).
* Overlap is safe: every step is idempotent and tolerates a concurrent peer; the only mutual
  exclusion needed is the archive lease the archive and subject-index steps already take.
* The tick throws an `AggregateError` at the end when a project's step failed, as the erasure
  worker does (`erasure.ts:520-523`), so the scheduler sees the failure; other projects still run.

### 4.3 Order of deletion, and why

Per project, one pass is the following steps in order; a tick runs passes until the budget is
spent.

0. **Keys first.** `listKeys` and revoke any unrevoked key (3.3 step 2, idempotent). Nothing new
   is accepted at ingest after this. Done on every pass, cost one query.
1. **Erasure side effects before the ledger vanishes** (only when the stack has a subject index,
   i.e. the job runs on the erasure host). For each ledger request of the project that is not
   `done` (`meta.listErasureRequests({ projectId })`, `ports.ts:~248`): `suppression.retract(...)`
   and `kv.delete("erasure-drain/<p>/<id>")`. This is the only way to clear the non-expiring KV
   markers (2.3), and it needs the plaintext selector, which only unfinished requests still hold.
   The erasure worker is made to skip requests of a hidden project (8.1) so the two do not race.
2. **Events, with their overflow payloads.** `events.scanOlderThan(p, FAR_FUTURE, { limit })`
   (`FAR_FUTURE` is `subject-runtime.ts:41`, to be exported), `deleteBatch` in chunks of 25, then
   each `payloadBlobKey` that `ownsOverflowBlob` (`retention.ts:26`). Event first, blob second, as
   the retention sweep's documented order. Reuses ports every store already has; no new method.
3. **Issues and statistics** (`purge.deleteFamily(p, "issues", ...)`, 5.1). The adapter deletes an
   issue's statistics (hourly, facet counters, totals) before the issue row and its pointer, so
   the issue row is the index that finds the remainder after a crash. Archive rows are not
   affected by this step.
4. **Bundles, then releases.** `deleteFamily(p, "bundles")` removes bundle rows, debug-ID markers
   and manifest chunk items in any state, without the pending-claim protocol: nothing reads them
   once the project is hidden and the blobs are deleted by listing, not by row (a crash after the
   row and before the blob is resumed by the prefix listing in step 5; the existing orphan sweep
   `bundle-orphan-sweep.ts` is a backstop). Then `deleteFamily(p, "releases")`.
5. **Blobs, by prefix listing** (`blobs.list(prefix, cursor, 100)` then `delete`, at most the row
   budget per step): `envelopes/<p>/`, `payloads/<p>/`, `payloads/records/<p>/`,
   `artifacts/bundles/<p>/`, `artifacts/manifests/<p>/`, `artifacts/deploys/<p>/`,
   `archive-overflow/<p>/`, `archive-overflow/<p>%2F` (legacy), `erasure/<p>/`. A list that comes
   back empty is the step's own "nothing left". Envelopes go first among these (they are the only
   input that can still create events; `staged-recovery` would otherwise keep re-enqueuing them,
   `recover-ingest.ts:24`). Not deleted: `artifacts/chunks/`, `cron/`.
6. **Subject index** (only with a `subjectIndex`): under the project's archive lease, delete the
   blobs under `subject-index/v1/p/<p>/`. The days listing is `ParquetSubjectIndex.days(projectId)`
   (`subject-index.ts:~500`); the plain prefix listing is enough and simpler. The manifest rows
   go with the `meta` family in step 8.
7. **Settle, then the archive** (only with an archive). After at least `settleSec` since
   `requestedAt` (default 3600, which must exceed the archive lease timeout of 2x the invocation
   timeout; assert in config) and after a pass that found nothing in steps 2 to 6, call
   `purgeProjectArchive` once (`archive-housekeeping.ts:127`) and record `archivePurgedAt`. A busy
   lease throws `ArchiveBusyError`: log at info and continue next tick. Why late and once:
   `ArchiveWorker.acquire` creates the `archive_states` row when it is absent, so purging early
   or repeatedly would recreate the row that step 8 deletes; and the settle window lets a stale
   archive holder finish a late append, which `purgeProjectArchive` then masks (an append that
   lands after it is possible only past a full lease expiry, see Q6).
8. **Keys and metadata.** `deleteFamily(p, "keys")` (key rows and key-id markers), then
   `deleteFamily(p, "meta")` (`ArchiveState`, the whole ledger including `done` rows,
   subject manifests). After step 7 so the lease row is not recreated.
9. **Verify, then tombstone.** See 4.4.

Why this order: the revoked keys close the inflow before anything is deleted; events and their
blobs go before the issues that point at them; every row family is deleted before the blobs it
indexes where the row is the only reference (events), and after where the listing is
authoritative (bundles); the archive and the lease-bearing metadata go last because acquiring the
lease writes metadata; the project record goes last of all because it is the only thing that lets
a half-finished purge be found again.

### 4.4 What "done" means

The project is done when all of the following hold on one pass, evaluated by the job itself:

* every family reports `hasMore: false` and zero deleted rows on this pass, events scan returns
  an empty page, every blob prefix lists empty;
* `archivePurgedAt` is set (when the stack has an archive);
* `now >= requestedAt + settleSec`;
* a second consecutive clean pass, at least one tick later, confirms it (`deletion.purge.cleanPassAt`
  set by the first, honoured by the second). Two passes are needed because DynamoDB's event,
  issue and facet reads go through eventually consistent GSIs ("Empty GSI is not proof no old
  committed event exists", DYNAMODB_DESIGN op map for `events.scanOlderThan`).

Then one `put` replaces the record with the tombstone (3.5) and the job logs one info line
`Project deleted` with counts. After that the project is invisible to every reader, never listed
by `listPendingDeletion`, and its id is reserved. "Done" does NOT include physical removal of
archive bytes (2.4), PITR backups, or object-store versioning.

Idempotency: a second `DELETE` returns 404 (hidden); a re-run of any step on a finished or
half-finished project does nothing; the tombstone `put` is conditional so two ticks cannot both
claim completion.

Observability: one log line per project per tick (`Project purge` with `projectId`, per-family
deleted counts, `hasMore`, pass number, age), a warn when a project is older than 7 days
(`projectDeleteLagAlarm`, mirroring `archival-lag`), no per-row logs.

## 5. Port changes

### 5.1 `ActiveStore.purge`, family-based and paged

Per CLAUDE.md, "new port behaviour means extending the contract suite first". The new surface is
one repository on `ActiveStore`:

```ts
export type PurgeFamily = "issues" | "releases" | "bundles" | "keys" | "meta";
export interface ProjectPurgeRepo {
  /**
   * Delete up to about `limit` rows of one family belonging to the project, in the family's
   * dependency order, and report whether more remain. Idempotent; a missing project or an empty
   * family is { deleted: 0, hasMore: false }. Never touches events (EventRepo.deleteBatch), the
   * project record, blobs or KV.
   * - "issues": per issue, its hourly buckets, facet counters and totals first, then the global
   *   pointer, then the issue row, so a crash leaves the issue row as the index of what remains.
   * - "bundles": bundle rows in any state, debug-ID markers and manifest chunk items.
   * - "releases": release rows and their version markers.
   * - "keys": key rows and key-id markers (the record's keys are already revoked).
   * - "meta": ArchiveState, the full erasure ledger, subject manifests.
   */
  deleteFamily(
    projectId: ProjectId,
    family: PurgeFamily,
    options: { limit: number },
  ): Promise<{ deleted: number; hasMore: boolean }>;
}
```

plus `ActiveStore.purge: ProjectPurgeRepo` and `ActiveStore.capabilities.projectPurge: boolean`.
Why one method with a family argument and not a method per repository: it adds one capability and
one IAM unit, the families are fixed by the schema, and the job's order lives in core (one place),
not in six adapters. Why not a single `deleteProjectData(projectId, budget)`: the job needs the
per-family order, the interleaving with blob deletion, and per-family `hasMore` for "done".

Per-adapter shape (informative):

* SQL: select `pk` or composite keys with `limit`, then `delete ... where pk in (...)` in the same
  chunk sizes `events.deleteBatch` uses (D1 bound-parameter cap of 100; Postgres and MySQL about
  1000, ARCHITECTURE.md archival step 4). "issues" deletes the three statistics tables by
  `(project_id, issue_id)` before the issue rows.
* DynamoDB: `Query` of the owning partitions (`HB|`, `FV|` per allow-listed key, `FT|`) and of the
  issue and entity indexes, `BatchWriteItem` in chunks of 25 (same primitive as `events.deleteBatch`).
* Firestore: `runQuery` per collection and subcollection, then `commit([remove(...)])`; the
  subcollections of an issue are listed explicitly (Firestore does not cascade).
* Memory: map deletes.
* D1/libsql: same SQL, one batch per chunk.

### 5.2 Capabilities, no silent degradation

`projectPurge` is a store capability like `recordEvents` (`ports.ts:~390`). A store that declares
`false` rejects `purge.deleteFamily` with `UnsupportedQueryError`, and the API answers 501
"Project deletion is not supported by this store" BEFORE revoking keys or marking (3.3 step 1).
Every shipped store implements it, so in this repository the flag is true everywhere; the flag
exists so a third-party store cannot be marked-and-stranded, and so core never falls back to a
scan: events go through `scanOlderThan` (an indexed access pattern on every store), and no family
is purged by listing the whole table.

### 5.3 Contract suites to extend first (`packages/testing/src`)

1. `activeStoreContract` (`contracts.ts:175`), new section "project lifecycle", runs on every store
   (the wrapped store, so the hiding is exercised on SQLite, Postgres, MySQL, D1, libsql,
   DynamoDB, Firestore and memory):
   * hidden reads: after `put` with `deletion`, `get`, `getProjectBySlug`, `list`, `listByOrg`
     omit it (short page with cursor tolerated); `getAny` and `listPendingDeletion` return it;
   * slug rename frees the natural key: a new project with the old slug can be put;
   * `put` with `expectedVersion` after the mark's version bump rejects a stale rules write
     (`VersionConflictError`);
   * `purge.deleteFamily` per family: seeds rows for two projects, deletes one, asserts the other is
     byte-for-byte intact (the isolation case), asserts `hasMore` paging with `limit: 1`, asserts
     idempotence, asserts "issues" leaves no stats rows (`stats.series`, `tagFacets`, `tagValues`
     empty) and `issues.getById` finds nothing;
   * crash resumability: stop after a partial `limit`, run again to completion;
   * a store declaring `projectPurge: false` rejects with `UnsupportedQueryError`.
2. `contracts-stats.ts`: the statistics clause above (the stats repo's own contract file).
3. `kvContract` and `blobStoreContract`: no change (the job uses `list` and `delete` that
   `blobStoreContract`, `contracts.ts:2807`, already pins, including ascending UTF-8 listing and
   idempotent delete; add one case: listing the prefix `archive-overflow/12%2F` on stores that
   accept `%`, to pin the legacy-key sweep).
4. `archiveStoreContract` (`contracts.ts:3046`): unchanged (`deleteProject` is pinned at :3261).
5. New `packages/testing/src/project-delete.test.ts` with the pipeline fake (the layout of
   `erasure.test.ts` and `archival.test.ts`): record events and overflow payloads, issues,
   releases and a bundle, a subject index, an erasure request, an archived batch; run the worker
   under a fake clock with a one-row budget; assert every inventory entry of section 2 is gone, the
   second project is untouched, the tombstone is written, the id is not reallocated, and a replay
   of an old `ingest` or `record` message for the project is dropped.
6. A core unit test for the decorator (`withProjectLifecycle`) and for `requestProjectDeletion`
   (revoke-then-mark order, conflict handling, idempotence).

## 6. Grants

The mechanism is `PORT_REQUIREMENTS` (`packages/core/src/stack-requirements.ts:179`) rows derived
per role, with optional `feature` conditions evaluated in `featureEnabled`
(`stack-validation.ts:~203`).

### 6.1 New requirement rows

The host of `project-delete` is the same role as `erasure-worker` / `retention` (`archive` with an
archive on a function platform, otherwise `cron`; standalone is one process).

| Role | Row | Why | Already held? |
| --- | --- | --- | --- |
| `cron` (no archive) | store `project-purge` (feature `project-delete-scoped`) or store `read`, `write`, `delete`, `metadata-delete` (feature `project-delete-generic`) | project walk, key revoke, tombstone, family deletes | `read` held; `delete` held through `retention-cron`; `write` and `metadata-delete` only with the generic cron rows (`cron-store-generic`, :~283) or `erasure-cron` |
| `archive` | store `project-purge` or generic `metadata-delete` | same | `read`, `write`, `delete` held (:~347); NO `metadata-delete` today |
| both | blob primary `read`, `list`, `delete` | prefix sweeps | held (`cron` :~246-249, `archive` :~366) |
| both, with `subjectIndex` | KV durable `read`, `write`, `delete`; blob `subject-index` purpose `read`, `write`, `delete`, `list` | erasure retract, subject-index and `erasure/` prefix sweeps | held (`erasure` / `erasure-cron`, :~430-446) |
| `archive` | archive `read`, `write`, `delete` | `purgeProjectArchive` | held (:~365-374) |
| `api` | none for DynamoDB and Firestore (generic `write` covers key revoke and the project put); SQL matrix cell `keys`: add INSERT and UPDATE | revoke keys in the request (3.3) | see 6.2 |
| `consumer`, `record`, `release`, `ingest`, `notifier` | none | the filter makes their existing `projects.get` honest | |

Two new features in `RequirementFeature` (`stack-requirements.ts:~54`): `project-delete-scoped` and
`project-delete-generic`, selected exactly as `cron-store-scoped` / `cron-store-generic` are
(`stack-validation.ts:241-246`): a store that declares the `project-purge` capability in its
`infra.capabilities` gets the scoped row, any other keeps the generic ones. No new blob, KV, queue
or archive rows are needed.

### 6.2 Per platform and store

**DynamoDB** (`infra/modules/aws/dynamodb/main.tf`, `outputs.tf`, `infra/modules/aws/output-shapes.json`,
`packages/adapters/store-dynamodb/src/stack.ts:48-70`). Today `delete` is `BatchWriteItem` with
`dynamodb:LeadingKeys` limited to `EV|*` (main.tf:~101) and `metadata-delete` is `DeleteItem` on
`ORGSLUG|, PROJECTSLUG|, TOKEN|, RELEASE|, KEY|, KEYID|, DEBUG|, BUNDLE|` (main.tf:~106). The purge needs
`IS|`, `ISSUEID|`, `HB|`, `FV|`, `FT|`, `REL|`, `PROJECT|`, `ARCHIVE|`, `ERASURE|`, `SUBJECTMANIFEST|`
(none covered; note `RELEASE|` is covered but releases are `REL|`). Add a policy output
`project-purge` (and its descriptor capability, `outputs.tf` key list, output shapes, the HCL test):
`GetItem`, `BatchGetItem`, `Query` (index ARNs `entity-list`, `project-org`, `issue-id`, `issue-last`,
`issue-first`, `issue-count`, `facet-count`, the `erasure-*` four, `event-project-time`), and
`DeleteItem`, `BatchWriteItem`, `PutItem` (tombstone and revoke) conditioned on `dynamodb:LeadingKeys`
being one of the prefixes above plus `EV|*`, `KEY|*`, `KEYID|*`, `PROJECTSLUG|*`, `BUNDLE|*`,
`DEBUG|*`, with `Null` condition required, as the existing policies. `TransactWriteItems` needs
the per-action permissions, so `PutItem`/`DeleteItem`/`ConditionCheckItem` on those prefixes. An
existing table not created by the module keeps the generic rows until its policy set names
`project-purge` (the `bundle-cleanup` precedent, TODO "M5b: scope the cron role's DynamoDB write").

**SQL.** One database user per role on Postgres and MySQL
(`store-sql/src/postgres-roles.ts`, `mysql-roles.ts`, `.agents-docs/PER_ROLE_DB_USERS.md`
"Privilege matrix"). New cells, both for the `archive` user and for the `cron` user of a stack
without an archive (`rolePrivileges` returns `ERASURE_HOST` + `CRON_ALWAYS` + stats for it; add a
`PROJECT_DELETE_HOST` constant merged into both; with an archive `cron` stays `CRON_ALWAYS`):

| Table | Add | Reason |
| --- | --- | --- |
| `projects` | I, U (S exists) | tombstone and progress `put` is an upsert (`insert ... on conflict do update`, same reason the API has I U) |
| `keys` | S, I, U, D | revoke is an upsert; final delete |
| `issues` | D | purge (S U exist on the erasure host) |
| `issue_stats_hourly` | D | exists (S D) |
| `issue_tag_counts`, `issue_tag_totals` | S, D | new; no non-record role holds them today except `api` S |
| `releases` | S, D | new |
| `bundles`, `bundle_debug_ids` | D, S (exist on `cron`; the `archive` role has none: add S D) | |
| `archive_states`, `erasures`, `subject_manifests` | D | `ERASURE_HOST` has S I U or S U; add D |
| `events` | S D | exists |
| `kv_entries` | FULL | exists |

`api`: `keys` becomes S I U (and nothing else on `keys`). The header comment of `rolePrivileges`
("No role has DELETE on `keys`, `orgs`, `projects`, `releases` or the `*_states`, `erasures` and
`subject_manifests` tables") must be rewritten; `postgres-roles.integration.test.ts` checks every
cell and `mysql-roles.test.ts` mirrors it, so both change with the matrix. RDS IAM and Cloud SQL
IAM follow because they derive from the same matrix. Workers (D1, libsql) has no per-role users.

**Firestore** (`infra/modules/google/firestore/main.tf:25-29`, `store-firestore/src/stack.ts:80-92`).
IAM is permission-based per database, not key-scoped: `delete` is `datastore.entities.delete`,
`key-read`, `project-read`, `release-read` all alias `read`. The `project-purge` capability would
map to a union policy `read` + `write` + `delete` (descriptor `policy("project-purge")` and a
module output), so in practice the host role's IAM binds the same three permission sets it mostly
already has; `archive` gains `datastore.entities.delete`'s sibling bindings only if it lacks the
`metadata-delete` output (same permission). No composite index, exemption or TTL policy changes
(`stack.ts:70-76`).

**S3, GCS, R2, Kubernetes blob.** Every `primary` capability applies to the one prefix list
`["envelopes/","payloads/","artifacts/","archive-overflow/"]` and `subject-index` to
`["subject-index/","erasure/"]` (`infra/modules/aws/s3/main.tf:97-98`), so the host's existing
`list` and `delete` already cover every prefix in 2.2; no blob policy change. `blob-fs` and
`blob-r2-binding` enforce the same prefixes in code. A per-project prefix scope is not needed and
not offered (a per-project IAM condition would multiply policies by projects).

**Archive** (Iceberg, S3 Tables, Lakekeeper, R2 Data Catalog): no new grants; the archive role
already holds `read`, `write`, `delete`.

**KV adapters**: no change; `kv-dynamodb` and the Redis, NATS and D1 adapters are unaffected since
only the durable group's existing `delete` is used, and only on the erasure host.

**Terraform and generated roots**: the new cron job appears as one more `view.triggers` entry; the
scheduler modules (EventBridge, Cloud Scheduler, Cloudflare cron triggers) consume triggers
generically, to be confirmed by the generated-roots tests and `pnpm infra:validate`.

## 7. API and UI

### 7.1 Scope wiring (`packages/core/src/auth-settings.ts`, `packages/http/src/api.ts`)

* Add `"project:admin"` to `API_SCOPES` (`auth-settings.ts:24`). Leave `SCOPE_IMPLICATIONS`
  (:46) untouched: it appears on neither side, like `erasure:*` and `alerts:*`, and
  `DEFAULT_API_SCOPES` (:80) does not include it. The "scopes are never implied" validation in
  `signin-settings.ts:279-282` and `token-issuer-settings.ts:406-409` picks it up from
  `API_SCOPES`.
* The auth middleware (`api.ts:537-556`) requires `event:write` for every PUT/POST/PATCH/DELETE
  that is not the release surface. A project admin token must not need `event:write` (owner
  decision: only `project:admin` may delete), so add a third surface next to `RELEASE_SURFACE`
  (`api.ts:~186`): `isProjectAdminRoute(method, path)` matching `DELETE` on
  `^/api/0/projects/[^/]+/[^/]+$`; for it `required = ["project:admin"]` and nothing else. Other
  methods on the same path keep today's rules (`GET` is a metadata read, `project:read`, via
  `METADATA_READ_SCOPES` :~164). `readScopesFor` is a GET-only helper and does not change.
* The release role's app (`createReleaseApp`, `api.ts:~203`, `releaseOnly`) answers 404 for every
  path outside the release surface, which includes this route; no change needed there.
* CORS already allows `DELETE` (`api.ts:~524`).

### 7.2 The route

`app.delete("/api/0/projects/:org/:project", ...)` next to the project GET (`api.ts:860`):

1. `project(org, slug, token)` (:576): the org must be the token's, else 404.
2. `requestProjectDeletion(...)` (3.3); 501 when `!store.capabilities.projectPurge`.
3. 204, empty body, `Cache-Control: private, no-store` (already set by the middleware).

A project already hidden answers 404 (Sentry-compatible, section 1). The CSRF header rule for a
proxy principal (`api.ts:~559`) applies unchanged. No audit log exists in Errtraq; the mark records
`by` and `requestedAt` in the project record (kept in the tombstone).

### 7.3 Visible status

None. A project in `pending` or `deleted` state is 404 on `GET /api/0/projects/{org}/{project}` and
absent from lists, as in Sentry. An operator who needs to see progress reads the job's
`Project purge` log lines. A later admin endpoint (`GET /api/0/organizations/{org}/project-deletions/`)
is out of scope.

### 7.4 Web UI

Recommend nothing in this change. The UI treats a 404 project as "not found" through its normal
query error path; after a delete elsewhere the project vanishes from the list on the next fetch.
A "Delete project" danger-zone button on `packages/ui/src/routes/settings.tsx` would need the
signed-in user's session to carry `project:admin`, which no sign-in rule grants by default
(never implied, never in a default minted token, `auth-settings.ts:77-80`), plus a confirmation
that types the slug. Do it as a later slice only if the owner wants it (Q7). Docs to update with
the change: `docs/content/docs/auth/scopes-and-grants.mdx` (scope table), the sign-in and token
pages that list scopes (`web-ui/built-in-sign-in.mdx`, `web-ui/github-sign-in.mdx`, `auth/index.mdx`,
`auth/errtraq-keys.mdx`, `cli/token.mdx`), a new section in `docs/content/docs/api/` for the route,
a runbook note on backups and archive physical removal, and ARCHITECTURE.md ("Archive-side
housekeeping" sentence, a "Project deletion" subsection, the CRON_JOBS description, "Per-role
database users").

## 8. Interactions

1. **Pending erasure requests.** The ledger is per project. The erasure worker lists requests by
   state across projects (`erasure.ts:480`) and steps each through `withLease(projectId)` and
   archive calls without reading the project. Make `run` skip a request whose project is hidden
   (one cached `projects.get` per project per run, count `skipped`), so it does not mask a purged
   archive or recreate lease rows while the purge runs. The purge job then clears the markers
   (4.3 step 1) and deletes the ledger rows (including `done` ones, which hold only a salted
   selector hash, Q4). The erasure API 404s for the hidden project (`api.ts:~1139` `project()`).
   A request that was already `archive-masked` or later has had its archive rows masked; the
   project-wide `deleteProject` covers the rest, and `hardErase` is not run for it (the project is
   going away; the physical bytes follow snapshot expiry like the rest of the project's archive).
2. **In-flight queue messages and the consumer.** The consumer fetches the staged envelope by
   `claim.blobKey`; once step 5 deleted it, a missing blob is retried then dropped after
   `CONSUMER_MAX_MISSING_ATTEMPTS` 5 (`consumer.ts` missing-blob branch, `consumer-policy.ts:2`),
   so most direct-mode messages die by themselves, noisily. That is not enough: a `record`
   message carries the normalized record inline (or in a claim blob the handler treats as poison
   when gone), and `recordEvent` for a project with no live row would happily create issues and
   events again. So the commit points must check the project:
   * direct consumer (`consumer.ts`, before `recordEvent`) and `RecordHandler`
     (`record-handler.ts`, before any rate check or write): one `projects.get(projectId)` per
     distinct project per batch (cached, like `AlertEmitter.session`, `alerts.ts:278`); null means
     "deleted or never existed": log at info, drop with `ack`, write nothing, append no subject
     entries, no alerts. Both roles already hold store `read` (rows in 6.1), so no grant changes.
   * grouped consumer: not changed (Q2). It already holds `project-read` only with
     `issueRateLimit` (`stack-requirements.ts` row `rate-project`), and adding the check would need
     that grant unconditionally. What it writes before the record handler drops the message
     (subject-index entries, `payloads/records/<p>/` claim blobs, overflow payloads) is swept by the
     settle pass and the clean-pass requirement in 4.4, with the lifecycle rules as backstop.
   * This is the one behaviour change outside the purge: events for a project id with no row are
     dropped instead of recorded. Existing unit and pipeline fixtures that record events without
     creating the project row will fail and must create it (slice 5 lists them).
   * `staged-recovery` (`recover-ingest.ts:24`) lists every project's envelopes and re-enqueues
     those older than 10 minutes; the consumer drop above makes that harmless, and step 5 removes
     the source.
3. **Releases and bundles.** Rows and blobs are purged (4.3 steps 4, 5). The existing cleanup
   protocol (claim, clear markers, delete manifest, finish; `ports.ts:~205-222`, ARCHITECTURE.md
   "JavaScript symbolication and bundle cleanup") is for expired pending bundles and needs the
   project listed; a hidden project is not listed by `bundle-cleanup`, so bundles are not left in a
   half-claimed state by it, and `deleteFamily("bundles")` takes any state. An upload in flight on
   the `release` role (or the API when no release role exists) that passed its project lookup
   before the mark can still write a bundle row and blob afterwards; the clean-pass rule in 4.4
   catches it (a later pass finds and deletes it) as long as it lands inside `settleSec`. Sentry
   CLI retries after the mark get 404 from the project lookup.
4. **Alerts in flight.** Rules leave with the record. Notifications already published are acked
   silently by the notifier because `projects.get` is null (`notifier.ts:146-157`); an alert
   already being delivered completes. Alert markers are TTL KV.
5. **The archive planner and worker.** `runArchivePlanner` lists projects (hidden ones are not
   planned). A queued `archive.project` message for the project reaches `ArchiveWorker.run`, which
   reads the project and returns `missing-project` before acquiring the lease (`archival.ts:322-326`).
   A worker already mid-run keeps its lease until it stops; the purge's `acquire` then returns
   null (busy) and the step retries next tick. The batch in flight is driven to completion by
   `purgeProjectArchive`'s `withLease`.
6. **Subject-index maintenance.** `maintainSubjectIndex` lists projects and takes each lease
   (`subject-runtime.ts:166-195`): hidden projects are skipped. The purge deletes the files under
   the lease held by the same holder type, so compaction cannot race it.
7. **The bootstrap vault and `bootstrapDeployed`.** `bootstrapDeployed` is idempotent by
   `getProjectBySlug` (`bootstrap.ts:72-76`); after a deletion the slug is free (renamed), so a
   re-run creates a NEW project with a new id and a new DSN. On Kubernetes and Cloudflare the vault
   (`bootstrap/` KV key) holds the previous DSN; check that run rewrites it rather than serving the
   stale one (Q9).
8. **The `release` role.** It shares the API's project lookups (`release-routes.ts:80-109`), all of
   which go through `store.projects`, so it refuses a hidden project with no change of its own.
   Its SQL user already has `projects` S. It has no `keys`, which is why key revocation happens in
   the API request and in the purge host, not in the release role.
9. **Organizations.** Deleting the last project does not delete the org. Org deletion is not part
   of this plan.
10. **Rate limits and ingest windows.** `ingest-rate:` counters belong to a revoked key and expire;
    nothing to do.

## 9. Slices

Each slice is gate-passing (`pnpm typecheck`, `pnpm lint`, `pnpm test`, plus the opt-in
adapter suites it touches) and leaves the product unchanged until the last functional slice, so
the route (which creates the first marked projects) lands only after the purge exists.

1. **Lifecycle model and hiding.** `Project.deletion`, `withProjectLifecycle` wired at the five
   store factories, `getAny`, `listPendingDeletion`, the allocator's probe change
   (`bootstrap.ts:81`), `requestProjectDeletion` (core only, no route), contract cases for hiding,
   slug rename, version bump (5.3 items 1 first half and 6). No new store method. Nothing can set
   `deletion` in production yet.
2. **The purge port and its contract.** `ProjectPurgeRepo`, `ActiveStore.purge`,
   `capabilities.projectPurge`, the `deleteFamily` contract cases FIRST (5.3 items 1 second half
   and 2), then the adapters: memory, SQL (sqlite first, then Postgres and MySQL via the opt-in
   suites, D1, libsql), DynamoDB (emulated suite), Firestore (fake and emulator suites). Split into
   two commits if large: memory plus SQL, then DynamoDB plus Firestore.
3. **The worker.** `ProjectDeletionWorker` and the `project-delete` handler in `cron.ts`, the
   `CRON_JOBS` row, blob prefix helpers (a single module listing the prefixes of 2.2, with a test
   that fails when a new key builder is added without being listed), `purgeProjectArchive` wiring,
   `project-delete.test.ts` (5.3 item 5). Standalone hosts it (`standalone/src/index.ts:386`).
4. **Platform wiring and grants.** The hosted-job filters on Lambda, Cloud Run, Cloudflare,
   Kubernetes and browser (4.1 list), requirement rows and features (6.1), DynamoDB `project-purge`
   policy and its HCL tests, the SQL matrix (6.2) with the integration tests, Firestore descriptor,
   generated-roots and `pnpm infra:validate`. Emulated lanes: `pnpm test:aws-emulated`,
   `test:gcp-emulated`, `test:cloudflare-emulated` get one case each (mark a project through a
   stored record, tick the job, assert empty).
5. **Drop-at-commit guards.** Direct consumer, `RecordHandler`, erasure worker skip (8.1, 8.2);
   fix the fixtures that record events for a project row that does not exist. Regression tests:
   a record message and an ingest message for a hidden project are dropped with no rows, no index
   entries, no alerts; an erasure request of a hidden project is skipped.
6. **The route and the scope.** `project:admin` in `API_SCOPES`, the `isProjectAdminRoute`
   branch in the middleware, the DELETE route, 501 on a store without the capability, the SQL
   `api.keys` cell if not already in slice 4, `packages/testing/src/scope-implication-api.test.ts`
   cases (not implied by `event:write`; `project:admin` alone deletes; `event:write` alone 403),
   an API test for 204, then 404 on every route and in lists, ingest answering 403, and a full run
   to the tombstone.
7. **Docs.** The files in 7.4. Journal entry per CLAUDE.md. Tick the `TODO.md` item.
8. **Optional, on request.** `errtraq project delete` in `packages/cli` calling
   `requestProjectDeletion` against the stack's store (the `project rate-limits` precedent), and
   a UI danger-zone button.

## 10. Open questions for the owner

* **Q1. Settle delay and "done".** Recommend `settleSec` 3600 and two consecutive clean passes
  (4.4). Alternative: wait for the main queue and DLQ retention like erasure (D8, about 14 days
  on SQS) before writing the tombstone. Not recommended, because the consumer and record drop
  (8.2) already makes late messages harmless and the tombstone stays forever. Confirm.
* **Q2. Grouped consumer check.** Recommend leaving it unchanged (8.2) and relying on the record
  handler plus the settle pass. The cost of checking there is a `project-read` grant on every
  grouped stack and a read per batch. Confirm.
* **Q3. Who revokes keys.** Recommend the API request revokes them (immediate ingest stop, 3.3),
  which widens the Postgres and MySQL `api` user by `keys` I U. Alternative: only the purge job
  revokes, so ingest keeps accepting for up to 5 minutes and the API matrix stays as it is.
  Owner decision 2 says keys "stop ingest" with the 204, so the recommendation follows it.
* **Q4. The erasure ledger's `done` rows.** Recommend deleting them with the project (they hold a
  salted hash only, and the data they audit is gone). Alternative: keep them for audit, which
  contradicts "removes everything else" and needs a place that outlives the project.
* **Q5. Tombstone lifetime.** Recommend keeping it forever (a few hundred bytes, protects id
  reuse). Alternative: prune tombstones older than a year, relying on the counter and allowing
  the id to be reused after a counter loss.
* **Q6. Archive lease expiry race.** A stale archive holder that stalled longer than the lease and
  appends late can add rows after `purgeProjectArchive`. The settle delay (above the lease
  timeout) makes it vanishingly unlikely; a final `deleteProject` just before the tombstone would
  close it but recreates the `archive_states` row (4.3 step 7). Recommend accepting the residual and
  documenting it; confirm.
* **Q7. UI and CLI.** Recommend neither now (7.4, slice 8). Say if you want the CLI first (needs
  no scope) or the UI button (needs a sign-in rule granting `project:admin`).
* **Q8. `orEmpty` on the Workers archive.** `WorkersArchiveStore.deleteProject` returns
  `{ rowsDeleted: 0 }` when the engine is unavailable (`archive-iceberg/src/workers.ts:146-149`),
  which would let the job mark the archive step done with nothing deleted. Recommend a one-line
  change so `deleteProject` rethrows when the engine is unavailable (the job must not treat
  "unavailable" as "empty"), as a prerequisite inside slice 3. Needs the owner's nod because it
  changes an adapter's documented degrade-to-empty behaviour for reads.
* **Q9. Bootstrap vault after deleting the bootstrap project.** Does the run that refreshes the
  vault (`bootstrapDeployed` callers on Kubernetes and Cloudflare) overwrite a stale DSN document?
  I did not trace it; confirm in slice 4 or document that the operator must re-run bootstrap.
* **Q10. Physical archive removal.** Every archive data file holds exactly one project
  (ARCHITECTURE.md "Archival job"), so a project-wide physical delete (drop whole files from the
  snapshot) is possible in principle and would shorten the window to the next snapshot expiry. It
  is engine work (M4l territory) and is not in this plan. Say if you want it scheduled.
* **Q11. Cadence cost.** `*/5` walks the project index each tick (one strong read per project on
  DynamoDB, a round trip per page on D1). Recommend `*/5` for responsiveness; `*/15` halves the idle
  cost at the price of slower starts. Alternative: an index of pending projects (a sparse GSI or a
  durable marker) at the price of a schema change on every store.

## 11. What surprised me in the code

* `withIdentifierLimits` already is a core-level `Proxy` over `ActiveStore`, applied by all five
  store factories. It makes a single, adapter-free place for the "hide a deleted project" filter
  (3.2); without it, every adapter would need its own filter.
* DynamoDB's `delete` grant is `EV|*` only and `metadata-delete` omits `PROJECT|`, `REL|`, `IS|`,
  `HB|`, `FV|`, `FT|`, `ARCHIVE|`, `ERASURE|` (the list names `RELEASE|`, the marker, not `REL|`,
  the item). No role can delete an issue, a release or a project today: there is not even a repo
  method for it, so "delete the active rows" is new port surface on every store, not a loop over
  existing calls. The same holds for the SQL matrix (no role has DELETE on `keys`, `releases`,
  `issues`, `archive_states`, `erasures`, `subject_manifests`).
* `ProjectRepo.put` is last-write-wins by default and the only compare-and-set is on
  `alertRulesVersion`, so a naive "set a flag" write can be lost to a concurrent alert-rules write,
  and a progress write by the purge job has to bump or ignore that version.
* The Postgres `api` user cannot write `keys` (`keys: SELECT`), so the API cannot revoke a DSN key
  without a matrix change, although the API's DynamoDB and Firestore grants could.
* The project id allocator's self-healing probe (`bootstrap.ts:78-81`) goes through `projects.get`,
  so hiding deleted projects there would silently allow id reuse; the tombstone and `getAny` are
  load-bearing, not cosmetic.
* The consumer never checks that a project exists: ingest authenticates a key, and `recordEvent`
  needs no project row in any store (the SQL schema has no foreign keys). An event for a deleted
  project would be recorded as an orphan. Many fixtures probably rely on that, so slice 5 touches
  tests.
* `purgeProjectArchive` creates the `archive_states` row as a side effect of taking the lease, so
  its position in the purge order (after the settle delay, once, before the metadata step) is not
  arbitrary.
* The KV port has no listing, so the erasure suppression markers (no TTL) of a project can only be
  removed by re-deriving their keys from unfinished ledger requests; the ledger must therefore be
  deleted after that step and not before.
* The legacy `archive-overflow/<p>%2F<seq>` manifests are not under the per-project prefix
  `archive-overflow/<p>/`; a prefix sweep must list both forms.
* The existing `sweepManifests` already deletes manifests for projects for which `projects.get` is
  null (`archive-housekeeping.ts:195`), so hiding changes that sweep's behaviour for a deleting
  project from "under the lease" to "unleased delete"; this is harmless (the manifests are
  orphaned by definition once no worker runs) but worth knowing.

## 12. Owner decisions (2026-12-10)

- Scope `project:admin`, implied by nothing; mark, then purge in the background (before this plan was written).
- Q3: the DELETE request revokes the DSN keys (ingest stops with the 204); the Postgres and MySQL `api` user gets
  INSERT and UPDATE on `keys`.
- Q4: the erasure ledger's rows, `done` ones included, are deleted with the project.
- Q8: the Workers archive's `deleteProject` fails when the engine is unavailable instead of returning
  `{ rowsDeleted: 0 }`; reads keep degrading to empty.
- Q7: a UI button in the project settings, shown only to a user whose token carries `project:admin` (a sign-in
  grant), with a typed confirmation. No CLI for now.
- Accepted as recommended, unless the owner says otherwise: Q1 (`settleSec` 3600 and two clean passes), Q2 (no
  check in the grouped consumer), Q5 (tombstones kept forever), Q6 (the stale-archive-holder race documented),
  Q11 (`*/5`). Q9 is traced in slice 4. Q10 (physical archive file removal) is not scheduled.
