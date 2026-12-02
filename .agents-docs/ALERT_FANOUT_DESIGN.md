# Alert delivery: per-channel fan-out (design note, owner decision needed)

Status: proposal, 2026-12-02. No code written. Source: TODO.md, "Alerts: a multi-channel rule retries the whole message".

## 1. The problem

A fired rule is published as one message on `notifications` (`packages/core/src/alerts.ts:225-232`, key from `alertMessageKey`, `alerts.ts:73`). The notifier maps over every channel of the rule with `Promise.all` and sends to each (`packages/core/src/notifier.ts:164-168`). If any channel answers "retry" (429, 5xx, timeout, network error, unreadable secret; `notifier.ts:215-246`), the whole delivery is retried, with the longest `Retry-After` (`notifier.ts:169-180`). Channels that already returned 2xx are sent again. Every send carries the same `X-Errtraq-Delivery: <message key>` (`notifier.ts:208`).

How bad it is:

- It only happens on the retry path: a rule with two or more channels, and at least one channel failing transiently. A rule with one channel is unaffected. Rules may have up to 8 channels (`ALERT_LIMITS`).
- The worst case is a persistently failing channel next to a healthy one. Every redelivery resends to the healthy channel until the queue gives up: `maxReceiveCount` 5 on SQS (`queue-sqs/src/stack.ts:25`), `maxDeliveryAttempts` 5 on Pub/Sub and Cloudflare (default, up to 100 and 101). So one alert can land up to 5 times in a healthy Slack channel while a Teams webhook is down for an hour.
- Cost to receivers: Slack, Discord and Teams incoming webhooks have no idempotency handle, so a human sees the same message several times. A generic `webhook` receiver can dedupe on `X-Errtraq-Delivery` (stable across retries); it is the documented handle.
- The architecture already says alerts are at least once (ARCHITECTURE.md, Alerts, "Guarantee"): a crash after a send and before the acknowledgement duplicates too. Fan-out narrows the window, it does not make delivery exactly-once.
- The retry only fires on genuine channel trouble, so this is rare in healthy operation. No incident has been reported.

## 2. Options

### A. Do nothing, document

Keep the behaviour; add a sentence to the operator docs: put unreliable channels in their own rule, and dedupe webhooks on `X-Errtraq-Delivery`. Cost: nothing. Cannot: help Slack, Discord and Teams users who share a rule between a flaky and a healthy channel.

### B. Fan out at emit time (one message per channel)

- Change: `AlertNotification` gains optional `channel: string`; `evaluateAlerts` publishes one message per channel of a fired rule (`alerts.ts:225`), key `alertMessageKey(...)/<channel>`; `NotifierService.deliver` sends only to `notification.channel` when present, else to all (the old path). No new topic, no new cron job, no platform wiring: producers already hold the produce grant.
- Cost: up to 8 messages per fired rule instead of 1 (queue requests and notifier invocations scale with channels). Each message repeats the project, issue, event and org store reads (`notifier.ts:141-155`) per channel. The throttle marker is still taken once per rule, so rate semantics do not change.
- Compatibility: `X-Errtraq-Delivery` changes for multi-channel rules (a suffix), so receivers deduping on the old value see new ids once. Rolling upgrade order matters: deploy the notifier first. An old notifier reading a new message ignores `channel` and sends to all channels once per message, so each channel gets N copies (a burst, not a loss). Do not bump `version` to 2: `isNotification` would drop and acknowledge it on an old notifier, losing alerts. Old messages in flight have no `channel` and use the old path.
- Atomicity: the publish of N messages can partly succeed; `evaluateAlerts` already releases the markers and rethrows on failure, and the retry may then double-publish the accepted ones. The key is the dedupe handle there too.
- Tests: `alerts.test.ts` (one message per channel, keys, marker release on partial publish failure), `notifier` tests (a message with `channel` touches only that channel; a message without still fans out; a channel retry leaves the others untouched), and the platform e2e lanes keep passing unchanged (`pnpm e2e:alerts`, the three emulated alert lanes). No port or contract-suite change.
- Cannot: remove duplicates from a crash between send and acknowledgement; give per-channel dead-lettering visibility beyond the existing logs.

### C. Fan out in the notifier on partial failure

- Change: when some channels accepted and some need a retry, the notifier republishes a single-channel message for each failed channel (with `delaySec` where the queue allows) and acknowledges the original. Same optional `channel` field as B.
- Cost: nothing on the happy path; one extra send per retried channel. But the notifier needs a produce grant on `notifications`, which it lacks on every platform (SQS send, Pub/Sub publisher, Cloudflare queue producer binding, Terraform modules for each) and a new `QueueProducer` option. The retry count restarts on each republish, so the DLQ no longer bounds a dead channel; an attempt counter in the body and an own cap are needed.
- Compatibility: as in B; and the produce grant must exist before the new notifier runs.
- Tests: notifier unit tests with a fake producer, grants tests per platform, emulated lanes extended to a two-channel rule with one failing receiver.
- Cannot: fix a crash between republish and acknowledgement; keeps the DLQ semantics only with extra bookkeeping.

### D. Per-channel delivered marker in KV

- Change: the notifier writes `alert:delivered:<key>:<channel>` (TTL a day) after a 2xx and skips channels that have it on a retry. No message format change.
- Cost: one KV write per delivered channel, one read (or `increment`) per send. The notifier is deliberately KV-free today (requirements rows, ARCHITECTURE.md, Alerts, Topology), so it needs a KV grant on every platform. On a volatile KV (memory) the marker is lost and behaviour falls back to A; that is best-effort dedupe and must be documented as such, not claimed.
- Compatibility: none for messages; the marker is additive.
- Cannot: close the crash window between the send and the marker write; helps nothing on volatile KV.

## 3. Recommendation

Choose A now and record the decision, with B as the escalation if an owner sees a real report. B is the smallest change that actually removes the repeated-copies case: no new grants, no new infrastructure, one optional field, and a clear rollout rule (notifier first). C and D add grants and state to a role designed to have neither. Reason for not doing B immediately: duplicates need a failing channel sharing a rule with a healthy one, the guarantee is already documented as at least once, `X-Errtraq-Delivery` exists, and B multiplies queue traffic and store reads by the channel count for every alert, including the 99.9 percent that never retry.

## 4. Questions for the owner

1. Is "document and move the flaky channel to its own rule" acceptable, or must Slack, Discord and Teams receivers be protected (they cannot dedupe)?
2. If B: is a changed `X-Errtraq-Delivery` for multi-channel rules acceptable, or should the suffix apply only when the rule has more than one channel, or never (keep the base key and add `X-Errtraq-Channel`)?
3. If B: is the "deploy the notifier first" rule enough, or is a temporary compatibility window (emit old-format until a config flag flips) wanted?
4. Is a queue and invocation multiplier of up to 8 per fired rule acceptable on Cloudflare, where queue operations are billed?
5. Should a persistently failing channel be able to retry for less than the queue's `maxDeliveryAttempts` (a lower per-channel cap)?

## Decision (owner, 2026-12-03)

Option A: document it. No code changed. The behaviour is stated in the user docs, `docs/content/docs/concepts/alerts.mdx`: a multi-channel rule retries the whole message, so channels that already accepted it can receive it again up to the queue's delivery attempts; generic webhooks can deduplicate on `X-Errtraq-Delivery` (`alert/<ruleId>/<issueId>/<trigger>/<eventId or firedAt>`, stable across retries); Slack, Discord and Teams cannot, so a flaky or rate-limited channel belongs in a rule of its own. Per-channel fan-out (option B) is the escalation if a real report arrives; section 2 B and the section 4 questions 2 to 5 then apply.
