# M6b: D1 batch feasibility proof

Date: 2026-11-28. **Verdict: M6c remains blocked.** The local experiments prove useful D1
primitives, not every required store operation. The simplified schema omits important contract
fields and predicates. An untested design is not proof, and failure to establish a proof here
does not establish that D1 is incapable of implementing it. Do not advertise or select a D1
adapter on this evidence. The next proof must close the gaps below or return alternatives to the
owner: Durable Objects with transactional storage, or a capability/contract narrowing approved
by the owner. No cloud account was accessed.

The corrected brief puts the new-issue cap in the KV-backed handler, not the store. It is applied
once before group splitting, with the documented uncharged-admission exceptions; M6d owns the
KV increment/expiry proof. No strict transactional cap is claimed here. The old, uncorrected
wording remains in the brief's test bullet, but the correction controls.

## Sources and limits

- [D1 batch API](https://developers.cloudflare.com/d1/worker-api/d1-database/), updated 2026-06-22:
  prepared statements execute sequentially in the supplied order as one transaction; failure
  aborts the sequence and results correspond to input positions. Statements cannot receive a
  previous statement's application result during the same call.
- [D1 return objects](https://developers.cloudflare.com/d1/worker-api/return-object/), updated
  2026-04-21: each batch result includes rows and `meta.changes`. The CAS test observes both.
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), updated 2026-11-20: paid
  D1 has 100 bound parameters and 100,000 SQL bytes per statement; 2,000,000 bytes per string,
  blob or full row; 1,000 query calls per Worker invocation; 50 MB query results; a 30-second
  limit applies to the entire batch. A batch counts as one query call, but each statement's
  limits still apply. Do not infer a documented bound on aggregate payload from these numbers.
- SQLite [UPSERT](https://www.sqlite.org/lang_upsert.html) resolves uniqueness conflicts per
  row. [RETURNING](https://www.sqlite.org/lang_returning.html), updated 2025-05-31, cannot be
  used as a subquery; rows in a multi-row RETURNING are unordered, and values do not reflect
  subsequent AFTER-trigger updates. The design uses one INSERT per input and a final in-batch
  SELECT, rather than treating RETURNING as a mutable intermediate relation.
- SQLite [triggers](https://www.sqlite.org/lang_createtrigger.html) support `RAISE(ABORT)` and
  `RAISE(ROLLBACK)`. [Conflict handling](https://www.sqlite.org/lang_conflict.html), updated
  2025-11-22, distinguishes statement-level ABORT from transaction-level ROLLBACK. D1 documents
  rollback of the entire failed batch; the local tests separately exercise both forms. D1's
  order guarantee is statement order, not an ordering guarantee for rows within one statement.
- [Miniflare D1](https://developers.cloudflare.com/workers/testing/miniflare/storage/d1/),
  updated 2026-01-28, supplies a local binding. The repository pins Miniflare `4.20260730.0`.
  Here `getD1Database` from Node hung, while a Worker `fetch` with `env.DB` worked. The proof
  sends an array of prepared statements to that local Worker, which invokes the real D1 binding
  API in workerd. It uses `cf: false`, no remote bindings and no credentials.

## Inventory and verdict

`store-sql/src/store.ts` contains **11 explicit transaction callbacks**, plus **two MetaRepo CAS
entry points** sharing one conditional-write implementation. The table distinguishes a local
primitive demonstrated by the test from a full port proof. The latter requires real data shapes,
contract outcomes, project isolation and every error/retry case, not just representative SQL.

| Operation | Existing reads, branches and writes | Candidate single-batch design and observed outcome | Verdict |
| --- | --- | --- | --- |
| `recordEvent` | Insert event if absent, read existing event/issue on duplicate; otherwise read issue, validate fingerprint, update issue, hour and facets. | Conditional event INSERT with `RETURNING`; AFTER trigger updates issue and counters only on insert; final SELECT returns state. Retry is a no-op. A separate specimen checks project-qualified event and issue keys. | **Not fully proven:** the two specimens do not integrate project-scoped identities with complete issue/event JSON, all update fields or actual overflow. |
| `recordEvents` | Validate 1..10 same-group inputs; run `recordOne` in input order, aggregate inserted-only stats and return per-input flags with final issue. | Ten ordered single-row INSERTs with triggers, then in-batch reads. RETURNING indicates each inserted input; no reliance on row order within a statement. Seven synthetic facet keys and 70 distinct facet rows were tested. | **Not fully proven:** real payloads, project isolation, all result fields, duplicate from another project and worst-case returned results remain untested. |
| `getOrCreateActiveKey` | Read project keys, return active key or insert proposed key under lock. | Partial unique active-key index; conditional INSERT and SELECT of winner in one batch. Competing calls returned the same winner. | **Proven with constraint:** specimen has only id/project/revoked; real key equality, public-key uniqueness, revocation races and error translation still need the contract. |
| `issues.update` | Read issue JSON; merge patch; compare old JSON and update status/data or throw. | Conditional UPDATE with `RETURNING` and in-database JSON field updates. The specimen updates two scalar columns, returning an empty result for missing rows. | **Not proven:** full Object.assign semantics, null/removal, JSON and concurrent changes are not exercised. |
| `beginBundle` | Validate pending manifest; compare existing whole bundle; insert if absent, allow identical retry, conflict otherwise. | INSERT ON CONFLICT DO NOTHING plus SELECT existing state in the same batch; compare returned state. | **Not proven:** specimen compares only expected count, not complete immutable manifest or all error cases. |
| `putBundleDebugIds` | Validate manifest count/digest and pending cleanup state, read owners, reject conflict, insert missing markers (at most 100). | Check precomputed digest/manifest in SQL, guarded inserts plus ownership trigger that raises ABORT; one failed marker rolls back earlier writes. | **Not proven:** specimen tests two marker owners but not digest, 100-item chunk, simultaneous owner races or exact retry outcomes. |
| `verifyAndActivateBundle` | Validate digest, exact set of owned markers and pending/cleanup state; activate. | Guard UPDATE by state, cardinality and `NOT EXISTS` for each requested id; RETURNING identifies activation. Specimen rejects a wrong equal-sized set. | **Not proven:** digest, duplicate IDs, activation retry and full immutable manifest/error semantics. |
| `claimPendingBundleCleanup` | Read pending bundle and expiry; set cleanup flag and one stable random claim id, or return null. | UPDATE `cleanup=coalesce(cleanup,?)` guarded by pending/expiry, RETURNING the claim. Concurrent specimen calls receive one id. | **Not proven:** specimen does not model expiry, all bundle fields or retry after activation. |
| `clearPendingBundleDebugIds` | Validate claim, digest and manifest; reject unexpected markers; delete owned markers; mark cleared, idempotently. | Guard marker DELETE and cleared UPDATE by claim and validated manifest; failed check must abort all writes. | **Not proven:** specimen clears a valid claim only; digest, unexpected markers, conflicting claims and rollback are untested. |
| `finishPendingBundleCleanup` | Missing bundle is a no-op; otherwise require pending, cleared and same claim before deletion. | Guarded DELETE RETURNING plus an in-batch state SELECT for missing vs conflict. | **Not proven:** specimen tests only a successful finish, not every missing/conflicting/retry outcome. |
| `deleteBundle` | Reject pending, remove active bundle's markers and bundle atomically; absent is a no-op. | Delete markers guarded by existing active bundle; guarded DELETE RETURNING, with an in-batch read for pending vs missing. | **Not proven:** specimen covers pending refusal and active removal, not concurrent creation/retry or complete error mapping. |
| `compareAndSetArchiveState`, `compareAndSetErasureRequest` | Validate key/project/next version; insert at expected null or update WHERE version equals expected; conflict if no change. Archive state contains watermark and lease; erasure request contains state. | INSERT DO NOTHING RETURNING, or version-guarded UPDATE RETURNING. A following statement guarded by `changes()=1` demonstrates that only the winner's side effect persists. Two concurrent writers produced one winner. | **Proven with constraint:** generic version primitive only; actual typed archive/erasure objects, key checks and every transition still need contracts. The existing CAS has no side effect in the same operation. |

The remaining independent writes also need review: organization, project, key and release
`put` use individual upserts and natural-key constraints; `stats.deleteBefore` is one bounded
DELETE. `events.deleteBatch` loops over parameter-limited DELETE chunks and is **not one atomic
multi-chunk transaction today**; retention deletes event rows before blobs and retries safely.
`repairAfterErasure` and `deleteBySubject` currently reject as unsupported. Archive watermark,
lease and erasure state are CAS documents; this proof does not establish the multi-step archival
or erasure protocols. Migrations are separately versioned and are not one of the 11 callbacks.

## Tests and arithmetic

Run `pnpm test:d1-proof`. The opt-in suite has 15 tests and is skipped by default in `pnpm test`.
It covers duplicates within and across batches, a duplicate with a different proposed issue,
first/last times and tie-breaking, first-new/regression flags, hourly and facet totals, parallel
duplicate delivery, rollback with both ABORT and ROLLBACK, two racing CAS writers with a guarded
side effect, metadata CAS replay, competing active keys, scalar issue update, and representative
bundle claim/ownership/activation/cleanup. A separate composite-key specimen proves independent
event IDs for two projects; a four-input batch reads each input's actual final issue in the same
batch. Retrying an already committed event batch produces no
further record effects. CAS replay reports a lost version rather than repeating the write.

The maximum exercised record batch contains **10 event INSERT statements plus three verification
SELECTs = 13 statements in one `db.batch`**. Each INSERT uses **8 parameters** and **250 SQL
bytes**; its trigger definition is **1,013 bytes** and contains no bound parameters. Ten events
with seven distinct facet keys each produce 10 event rows, 10 hour updates, 70 facet row updates,
70 total-counter updates across seven total rows, and 10 issue updates. This is a test shape, not
a count of D1 billing operations or a proven upper bound for the production schema. A possible
in-batch final-result design uses 10 additional per-input SELECTs after 10 INSERTs, for 20
statements and at most eight parameters per statement; that exact complete-result design has not
been tested. Statement and row limits, input/response bytes, execution time and Workers memory
must also be budgeted against real maximum event metadata and overflow, not just this arithmetic.
The emulator does not establish the 30-second limit, throughput, contention or production
subrequest accounting.

## Follow-up proof and real-account fidelity

Before M6c, extend the integrated record schema to the actual project-qualified event and issue keys, complete
JSON documents and status transitions, duplicate results for stored events in another issue,
the exact seven facet extraction rules and maximum byte sizes. Run the actual active-store
contract and concurrent duplicate/rollback cases against that design. Prove all bundle manifest
digest, ownership, claim, expiry and error paths, up to 100 markers; prove full CAS input validation
and archive/erasure document updates. Establish whether migrations, overflow and bounded retention
need separate proofs. Measure encoded requests and responses and verify every statement has no
more than 100 parameters and 100,000 SQL bytes.

Miniflare is a local emulator, not a distributed D1 deployment. An authorized operator must later
verify concurrent Worker requests and retry ambiguity, serialization and isolation, production
limit enforcement and 30-second failure behavior, row/response size limits, migrations and
contention under realistic load in a disposable account. Verify transaction rollback and
`RETURNING`/`meta.changes` against the deployed service. No such check was run here.
