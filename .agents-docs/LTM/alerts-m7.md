# Alerts (M7): model, delivery, rules API, function platforms, decisions

## Summary

M7 added issue alerts: rules stored on the project record, operator-defined channels, a dedicated `notifier` role that delivers through fetch-only channel senders, a Sentry-shaped rules API and UI, and wiring on the function platforms. Delivery is at-least-once. Plan: [../M7_PLAN.md](../M7_PLAN.md); fan-out decision record: [../ALERT_FANOUT_DESIGN.md](../ALERT_FANOUT_DESIGN.md); orphan sweep: [../ORPHAN_BLOB_SWEEP_DESIGN.md](../ORPHAN_BLOB_SWEEP_DESIGN.md). Architecture: [../../ARCHITECTURE.md](../../ARCHITECTURE.md). The MySQL, Supabase and libSQL slices of M7 are in [sql-dialects-mysql-libsql-supabase.md](sql-dialects-mysql-libsql-supabase.md).

## Key Facts

- Owner decisions (M7 plan): rules live on the project record (`Project.rateLimits` precedent, no new repository method); channels are defined by the operator in the stack with URLs as secrets (rules name channels, so API users cannot point the server at arbitrary URLs); dedicated `notifier` role; KV markers for throttle and frequency; at-least-once delivery with the commit-to-publish crash gap documented (the outbox moves to M8).
- Dropped: Cloud Tasks (no DLQ, 24 hour name block), NATS, Redis Streams, Cosmos. Azure and Vercel move to M8 (Service Bus has no push and its emulator is AMQP only; Vercel Queues are beta). BigLake REST catalog is v2 GA and v3 Preview without v3 maintenance, so the GCP archive waited for an owner probe. Approved dependencies: `mysql2`, `redis`, `@libsql/client`. The plan also sequenced Redis KV with a fetch-based REST transport first, and noted MySQL needs `information_schema` index checks, a pinned found-rows flag and `VARBINARY` keys, and that Supabase needs no adapter (details in [sql-dialects-mysql-libsql-supabase.md](sql-dialects-mysql-libsql-supabase.md)). The M7+ milestone row had gone stale because Firestore, Pub/Sub, GCS, Cloud Run and the web UI were built under the G, UI and AUTH slice names.
- Alerts are rejected on every platform without `PlatformManifest.supportsAlerts` (absent means false). `features.notifications` alone is an error: its consumer is the `notifier` role, which needs `alerts`. On a function platform `notifications` needs its own queue (different consumer function from ingest); a shared queue plus alerts is rejected, so alert stacks use `mode: "per-topic"`.
- Alert channel references (`urlRef`, `signingSecretRef`) are checked on every platform against `manifest.secretReference` with one helper: Lambda (ARN) and Cloud Run (resource name) reject bad refs at validation; Kubernetes requires upper-case keys.
- Alert delivery handle: `X-Errtraq-Delivery` = `alert/<ruleId>/<issueId>/<trigger>/<eventId or firing time>`, stable across retries; Slack, Discord and Teams cannot deduplicate.
- The `resolved` trigger exists because `updateStatus` in `api.ts` is the single status-change hook (single and bulk PUT).

## Details

### Model and evaluation (M7a)

- zod silently drops a `__proto__` record key, which would widen a tag filter, so `validateAlertRules` pre-scans tags.
- Evaluation failures are logged and acknowledged, not retried: a retry sees `inserted: false` and fires nothing, and failing it would block ingestion on a notification outage. This widens the documented crash gap to include a failed publish.
- Pre-existing quirk: `PORT_REQUIREMENTS` rows with a `milestone` and no `feature` are always disabled (the M3 blob rows); left alone.
- `alerts.ts` is split into a zod-free module plus `alerts-schema.ts` so `core/runtime` exports the evaluator and notifier without pulling zod into function bundles.

### Delivery (M7b)

- `NotifierService` in core; senders in `alert-channels.ts` use fetch and WebCrypto only and bundle for Workers.
- URL policy, enforced at send time after the secret is read: https only, no credentials, no IP literals (including WHATWG-normalised numeric forms), no localhost, metadata, `.internal`, `.local` or single-label hosts, `redirect: "manual"` with 3xx a permanent failure, 5 s timeout, 64 KiB body, response cancelled unread. Hostnames are not resolved (Workers cannot), so there is no DNS-rebinding defence beyond stack-defined channels and the redirect rule.
- An unreadable secret retries; a multi-channel message retries as a whole, so duplicates are possible. Decision (owner, option A of ALERT_FANOUT_DESIGN): document this in `docs/content/docs/concepts/alerts.mdx`; per-channel fan-out (option B) is the escalation if a real report arrives.
- A long-lived platform must not force-split always-split roles: `physicalFunctions` takes `compute`, otherwise standalone with alerts failed single-process validation.
- The e2e `scripts/e2e-alerts.mjs` initially wrote rules through the store (before the rules API).

### Rules API and UI (M7c)

- Sentry's legacy project issue-alert rule endpoints were never in its public OpenAPI (`publish_status = PRIVATE`) and were removed 2026-09-24 (getsentry/sentry#121879), so the Sentry-shaped subset follows the last revision `2ba4f6996b17` (`project_rules.py`, `project_rule_details.py`, `issue_alert_examples.py`). `EventFrequencyCondition.value` means "more than", so Errtraq's `events` is `value + 1`; Errtraq adds ids for `resolved`, level lists, environment lists and releases. Actions are `NotifyEventServiceAction` with `service` set to a stack channel name.
- The deployed-bundle test forbids zod in function bundles, so the validator is hand-written and dependency-free (`alert-rules.ts`).
- Version protocol: the project-wide `alertRulesVersion` is the `ETag`; every write needs `If-Match` (428 missing, 409 stale). It is read-compare-write, not CAS, because `ProjectRepo.put` is last write wins.
- D6: `alerts:read` and `alerts:write` sit on top of `event:*` (like erasure scopes); only dev identities (when the stack has `alerts`) and the e2e grants carry them.

### Function platforms (M7d)

- The `notifier` role is wired like `archive`: an always-split function with its own `notifications` queue; channel secrets are granted to that function alone. On Workers there is no `record` role, so the direct consumer evaluates rules. `PlatformManifest.notifierRoleSettings` lets Workers give the notifier no timeout setting.
- Loopback stays out of every function platform (a handler option was tried and removed). Emulated runs divert the https channel host from outside the code under test: AWS a stubbed global `fetch`; GCP a Node `--import` preload in the built notifier bundle (also answers Secret Manager); Workers Miniflare's `outboundService`. Secret grants are therefore proven by the Terraform and root tests only.
- Not covered: the notifier gets no `ERRTRAQ_PUBLIC_API_URL`, so function-platform alerts carry no links; the DLQ has no replay path; `infra:apply-emulated` was updated blind and not run.
- Verified at M7d: all three emulated lanes, `infra:validate` (45 roots), `infra:mutate` (294 module and 45 root mutations), `pnpm test` (3287 passed), `e2e:alerts`, workers-smoke, `test:cloudflare-emulated`.

### Closure (M7j) and milestone state

M7 was done locally on 2026-11-29 (commits `099e9dc` M7a, `4570e67` M7b, `fe0961f` M7c, `9340066` M7d, `22ae672` M7e, `d0d7a4a` M7f, `31278bd` M7h, `aeda361` M7i; M7g1 `6dc297e` prepared and owner-run; M7g2 open). ARCHITECTURE.md carries rows G, UI/AUTH, M7 and M8, a "Google Cloud platform (G0-G8)" section and a Verification lane table (postgres, mysql, libsql, redis, AWS, Cloudflare, GCP, archive, UI, alerts, infra). Findings: the plan's claim that the code enforces "put resets the TTL" holds for `kv-memory` but `kvContract` does not test it; `packages/http/src/api.ts` kept a stale `TODO(M7d)`; the Google module directory is `infra/modules/google`, not `gcp`.

### Orphan blob expiry (owner decision, option A)

`expireOrphanedBlobs` (core) runs from the `bundle-cleanup` tick on stores with `expireOlderThan` (blob-fs only), using the S3 module's ages: envelopes 14 days, record claims 30, overflow payloads the longest project retention (at least 30) plus 7. blob-fs has no retention cap, so the overflow age is derived from the project list (no event reads) rather than a constant 37 days, or a live payload of a long-retention project would be deleted; a failed project listing skips only the overflow prefixes. The same caveat is in the `existingS3Blob` operator rules (`concepts/orphaned-blobs.mdx`). Erasure cannot reach an orphaned overflow payload until it expires (37 days by default).

## Files

- `packages/core` (`alerts.ts`, `alerts-schema.ts`, `alert-rules.ts`, `alert-channels.ts`, `NotifierService`, `expireOrphanedBlobs`), `packages/http/src/api.ts`, `scripts/e2e-alerts.mjs`
- `docs/content/docs/concepts/alerts.mdx`, `concepts/orphaned-blobs.mdx`
- `../M7_PLAN.md`, `../ALERT_FANOUT_DESIGN.md`, `../ORPHAN_BLOB_SWEEP_DESIGN.md`

## Test Coverage

- Store contract case for alert rules passes on memory, SQLite and D1 (other lanes were not run at M7a, no emulators then). `pnpm e2e:alerts`, `pnpm test:cloudflare-emulated`, `infra:validate`, `infra:mutate`. `subjectIndexOnly` wiring on Lambda and Workers is covered by handler tests, mutation-checked by forcing the flag to `false`.

## Pitfalls

- `terraform fmt` realigns a block's attributes when a comment sits between them, which broke a mutation string once; keep comments above the `content` block.
- Earlier belief to avoid: alert reference checks only where `valueSecrets` is `"external"` with a Workers-shaped regex (that also caught Kubernetes, more loosely than its Secret-key pattern).
- Do not retry evaluation failures (see above); do not force-split always-split roles on long-lived platforms.
- Do not use a constant 37-day overflow age on blob-fs.

Sources: M7 plan and owner decisions; M7a: alert model and shared-model changes; M7b: alert delivery, notifier, channel senders, standalone; M7c: rules API and UI; M7d: alerts on the function platforms; M7j: M7 closure and documentation; Sweep G: alert channel references use the platform's secretReference; Owner decisions: alert fan-out documented, blob-fs orphan expiry.
