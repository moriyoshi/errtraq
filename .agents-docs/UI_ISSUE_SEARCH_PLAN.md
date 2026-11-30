# Short IDs, distinct-user counts, and issue list filters: plan

Status: design only (2026-11-30), written by a planning subagent and reviewed by Claude. Nothing is
implemented yet. The owner asked for these three items as UI work. They change the store adapters,
so each slice is sequenced around the other session's in-flight files. Sentry facts marked
"(verify)" come from memory and must be checked before coding. The cost figures are reasoning, not
measurements.

## Today

- **Issue JSON:** `issueJson` (`packages/http/src/api-mappers.ts`) emits `userCount: 0`, with
  `TODO(M5)`, and no `shortId`.
- **`shortIdLookup`:** `listIssues` accepts the parameter but ignores it.
- **User fields:** `StoredEvent.user` has `{id, email, username, ipAddress}`, and SQL indexes the
  `user_*` columns. `ip_address: "{{auto}}"` normalizes to absent.
- **Query grammar:** `query=` accepts only `is:<status>`; anything else is a 400. There is no
  `environment` parameter.
- **Text search:** `capabilities.textSearch` is false in every adapter, and the UI hides the search
  box.
- **Record paths:** the atomic record paths are as follows:
  - SQL: an issue lock, then `recordOne`, then `writeStats`.
  - D1: one conditional batch.
  - DynamoDB: one `TransactWriteItems`, at most 100 actions.
  - Firestore: one transaction, at most 99 writes for a width-10 group.
- **Facet counters:** UI-d keeps a counter per `(issue, key, value)` for `FACET_KEYS`, which
  include `environment`. These counters are the base for the environment filter.

## A1. Per-project short IDs

**Semantics.**
- `shortId` is `"<PROJECT-SLUG-UPPER>-<n>"`. Sentry encodes `n` in Crockford base32 (verify).
- `GET /api/0/organizations/{org}/shortids/{shortId}/` returns
  `{organizationSlug, projectSlug, groupId, group, shortId}` (verify), and 404 when nothing matches.
- `shortIdLookup=1` with a query that is a short ID resolves it the same way.
- The number is assigned when the issue is created. Gaps are tolerated.
- Only the integer is stored. The string is derived from the current slug.

**Port.**
- `Issue.shortSeq?: number`, immutable once set.
- `IssueRepo.getByShortSeq(projectId, seq)`, strongly consistent.
- `capabilities.shortIds`.
- `core/src/short-id.ts` holds `formatShortId` and `parseShortId`, the only code that knows the
  encoding.

**Allocation.** An issue gets a number only when an inserted event creates it. A duplicate, a
rollback or a group never consumes a number, and a group allocates at most once.
- **SQL:**
  - A `project_counters` table is bumped inside the record transaction, after the issue insert
    succeeds. The lock order is the issue lock, then the counter row.
  - `issues.short_seq` gets a unique `(project_id, short_seq)` index.
- **D1:** three conditional statements in the existing batch.
- **DynamoDB:**
  - A counter item `PSEQ|project`, updated under a condition on its old value.
  - A pointer item `SID|project|n`, created only if absent.
  - The new-issue transaction grows to about 95 of the 100 actions at group width 10; add a test for
    that.
- **Firestore:** a counter document and a `shortIds/{n}` pointer document, so the new-issue group
  case has 2 more writes.
- **Memory:** a map.

**Backfill.**
- **SQL:** the migration numbers existing issues with `row_number()` over `first_seen`. MySQL 5.7
  has no window functions, so check which versions are supported. D1 needs the work chunked.
- **DynamoDB and Firestore:** lazy assignment on the next occurrence. An admin job is deferred.
- **Unnumbered issues:** they emit `<SLUG>-<issueId>`, as decision D3 below.

**HTTP and UI.**
- The mapper emits `shortId`.
- New routes: `/shortids/` and `shortIdLookup`.
- The capability is exposed to the UI.
- The UI shows the short ID on issue rows, and on the issue header with a copy button.

**Contracts.**
- Numbering is 1, 2, ... per project, and projects are independent.
- A duplicate or a group allocates nothing extra.
- N concurrent new issues get exactly 1..N.
- A rejected group allocates nothing.
- The number does not change after creation.
- A legacy issue gets a number on its next event.
- A store without the capability rejects the call.

## A2. Distinct-user counts

**Semantics.**
- `userCount` counts distinct users. Sentry's count is approximate (Snuba `uniq`).
- A user's identity is the first non-empty of id, email, username or IP, prefixed with the field
  name (verify precedence).
- The count covers all time and is never decremented, like `count`.

**Representation.** A per-issue sketch, kept inside the atomic record operation like the UI-d
statistics.
- Up to 512 entries it is a sorted list of 64-bit hashes, so counts are exact.
- Beyond that it is HyperLogLog p=12: about 4 KB, with about 1.6 % error.
- The shared code is `core/src/users.ts`, so every store gives byte-identical counts.
- The sketch is written only when it changes.
- An exact per-user set was rejected: it grows without bound, and it stores identifiers in clear,
  which erasure would have to reach.

**Per store.**
- **SQL:** an `issue_users` table.
- **DynamoDB:** an `IU|project|issue` item, guarded by the issue count like the statistics writes.
- **Firestore:** a sketch document.
- **D1:** no support at first (decision D6).

**Port.**
- `Issue.userCount?: number`; absent means the issue is not tracked.
- `capabilities.userCounts`.
- The API adds `userCountTracked`, and the UI shows a dash when it is false.

**Backfill.** None: counting starts at the next event. A scan job is deferred.

## B. Issue list filters

**Grammar** (an errtraq subset of Sentry's search).
- Accepted: `is:<status>`, `environment:<value>` (a single value) and free text.
- The `environment=` parameter is equivalent to `environment:`. A conflict between them is a 400.
- Repeated values, lists, negation, wildcards and other qualifiers are a 400 that names the term.

**B1, the environment filter.**
- The facet counters gain per-environment `first_seen` and `last_seen`, and a project-wide index on
  `(project, key, value, sort key, issue)`.
- **SQL:**
  - A migration adds the two columns to `issue_tag_counts`.
  - Its upsert keeps the minimum and maximum per dialect.
  - Three indexes, partial where the dialect allows it.
  - The list query joins the counters to `issues`; it is index-ordered with a keyset cursor.
- **DynamoDB:**
  - Three sparse GSIs (14 to 16) on the environment facet items, keyed
    `FI|project|environment|value`.
  - Issues are hydrated, then the status filter is applied, so a page can come back short. This
    follows the `listByOrg` precedent.
  - Each new GSI needs its own apply, as the `GSI13` precedent showed.
- **Firestore:**
  - Three collection-group composite indexes.
  - Re-check the index and transaction-size budgets (`index-budget.test.ts`, FS-txsize).
- **Sort keys:** they are scoped to the environment, while the values shown are the issue's (D7).
- **Old events:** the filter covers events recorded since UI-d (see the backfill caveat).

**B3, free text** (later, SQL and memory only).
- Case-insensitive substring search over the title and culprit.
- One index per dialect:
  - Postgres: `pg_trgm` GIN. It needs the extension, a question for the per-role users model.
  - SQLite, libSQL and D1: FTS5 with the trigram tokenizer (verify D1).
  - MySQL: `FULLTEXT ngram`.
- The index row is written once, when the issue is created.
- A term must be at least 3 characters.
- DynamoDB and Firestore stay unsupported.

## Slicing

1. **B0, grammar and capability plumbing.** The parser still accepts only `is:`, and the new flags
   are false everywhere. Small; it can merge into A1.
2. **A1, short IDs.**
3. **A2, distinct users.** It has the fewest overlaps with the other session's files.
4. **B1, the environment filter.** The first slice that touches infra (GSIs and Firestore indexes).
5. **B3, free text.**

Deferred: backfill jobs, repeated environment values, `sort=user`, other tag filters, and
numeric-looking issue IDs (D10).

## Owner decisions

- **D1.** Short ID encoding: base32 like Sentry (recommended), or decimal.
- **D2.** One hot counter per project for new issues on DynamoDB and Firestore, with no block
  leasing at first. Recommended: yes, plus a load check.
- **D3.** Backfill: the SQL migration plus lazy assignment elsewhere, no admin jobs, and
  `<SLUG>-<issueId>` for an issue without a number. Recommended.
- **D4.** Privacy of the user sketch: an unkeyed hash, or an HMAC with a per-project salt.
  Membership of a known email can be tested against an unkeyed hash, and erasure cannot remove one
  user from a sketch. This is the decision that most needs the owner.
- **D5.** Identity normalization: trim only, or also lower-case email.
- **D6.** D1 starts with `userCounts: false`. Recommended.
- **D7.** Under an environment filter, sort keys are scoped to the environment while the values
  shown are the issue's. The alternative is a `filtered` object on each item.
- **D8.** Index write amplification: index all facet keys, or partial indexes on `environment` only
  (MySQL has no partial indexes).
- **D9.** Short pages on DynamoDB and Firestore under the environment filter, or status in the
  partition key with a fan-out on every status change.
- **D10.** Numeric-looking issue IDs: defer until a named client needs them. Recommended.
- **D11.** Free text: confirm `pg_trgm` on Postgres, and no support on DynamoDB or Firestore.
- **D12.** Whether the new capability flags are required at once or optional first (as UI-d did).

## Risks

- The DynamoDB new-issue transaction comes close to the 100-action limit.
- Firestore's transaction and index budgets get worse with B1, and checking them needs an operator
  probe.
- SQL min/max upserts differ per dialect, and D1 needs its own statements.
- Staged GSI applies on existing DynamoDB tables.
