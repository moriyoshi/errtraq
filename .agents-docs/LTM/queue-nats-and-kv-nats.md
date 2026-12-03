# queue-nats (JetStream) and kv-nats

## Summary

`queue-nats` is the JetStream-backed queue adapter used on standalone and Kubernetes stacks; `kv-nats` is a KV adapter over a raw JetStream stream laid out like a NATS KV bucket. This document keeps the server and client findings, the partitioned grouped-delivery design for the `record` topic, and the measurements. Design is canonical in [`../KUBERNETES_DESIGN.md`](../KUBERNETES_DESIGN.md) section 3.5 and [`../KV_MANAGED_PLAN.md`](../KV_MANAGED_PLAN.md); port semantics in [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md).

## Key Facts

- **Delay** uses native JetStream message scheduling (`Nats-Schedule: @at`): needs nats-server 2.12 or later and `allow_msg_schedules` on the stream; the target time is the client clock, so skew moves the delay. Retry delay is `nak` with a delay.
- **Attempts**: JetStream's delivery count rises on every `nak` and ack-wait redelivery, matching the port's `attempt`. At `max_deliver` the server stops redelivering and only emits an advisory, so the consumer's `max_deliver` is the attempt limit plus one and the extra delivery goes to the dead-letter stream without calling the handler.
- **Grouped delivery**: the `record` topic is its own physical queue: one work-queue stream, subjects `<prefix>.record.msg.<p>`, `p = fnv1a(groupKey) mod groupPartitions` (config, default 16, max 256), one durable consumer per partition with `max_ack_pending: 1`.
- **kv-nats** needs nats-server 2.11 or later (2.10 refused by a version check); bucket `KV_<bucket>` (default name `errtraq_kv`), one message per subject, `allow_msg_ttl`; delete is a per-subject purge so the bucket must keep `deny_purge` false.
- Binding purposes must be resource keys, so NATS credentials are one secret binding per physical queue.

## Details

### queue-nats basics

- nats.js: `ConsumerMessages.close()` settles only after the iterator is drained, so awaiting it after a manual early exit hangs (hit the first competing-consumers run). Closing a fetch early after a short batch window lost no messages in real-server runs (150 messages over two consumers).
- Contract: the delay and lease-lapse tests need real time against a real server, so `queueContract` gained `realTimeDelay` and `redeliversAfterLapse`, plus competing-consumer and drain-on-abort tests; queue-memory, queue-sqs, queue-pubsub and queue-cf still pass.
- Docker: `docker image inspect` on a `tag@digest` reference can miss an already-pulled image on this host, so `scripts/test-nats.mjs` re-pulls (a no-op when present).
- `Queue.idle` is required by the standalone platform (graceful shutdown drain): true when no handler runs in this process and every consumed stream is empty (stream message count covers undelivered, unacknowledged and scheduled messages). `NatsTransport.streamMessages` is the transport method.

### Grouped delivery

- Verified against a real server: with `max_ack_pending: 1` per partition the server allows one unacknowledged message per partition across every connection, and a nak'd message (with or without delay) stays pending so redelivery precedes later messages (contract case `serializes each group...`, a two-connection ordering test over 8 groups, a poison test).
- Rejected alternatives: a single consumer (no per-key notion), KV leases (fencing against a lease expiring under a running handler, rebalancing on pod churn), pinned-client priority groups (batching needs `max_ack_pending > 1`, letting a partial nak be overtaken). Accepted costs: false sharing inside a partition, one message per handler call, concurrency bounded by partition count, re-partitioning needs a drained queue.
- Poison messages hold their partition for `maxDeliveryAttempts` deliveries (nak backoff 250 ms doubling), then go to the DLQ and the key continues. The record queue always has a DLQ stream even with `dlq: false` (as SQS FIFO and ordered Pub/Sub do). A producer `delaySec` on the record queue is a `RangeError` (`physicalQueues.record.delay` is false); a missing `groupKey` on a grouped topic is a `TypeError`. A grouped batch is published one message at a time per partition so stream order equals send order.
- Provisioning is per physical queue (producers and consumers provision only what they use) so a direct-mode deployment never creates the record stream. `ensureConsumer` refuses an existing consumer whose `max_ack_pending` differs (a throw, not adoption).
- **Start-up checks with `provision: false`**: consuming processes verify read-only (producers do not inspect, they may lack the permission) that the stream stores every partition subject and each partition consumer exists, filters on its own partition subject and has `max_ack_pending` 1; errors name `stream/consumer`, expected and actual. The partition count is written to stream metadata (`errtraq_group_partitions`) at creation and compared at start; a mismatch (or partition consumers above the new count) is refused with the drain procedure, except that an adapter-provisioned empty stream is re-partitioned (extra consumers deleted, metadata rewritten, warning logged). Streams created before the metadata have none, so growth is not detected there. Online re-partitioning is out of scope.
- Contract: `QueueContractOptions.groupedTopic` (default `"contract"`) names the topic of the grouped cases for queues serializing only some physical queues; a case checks send order and no overlap per group under two competing consumers (queue-memory and queue-nats). SQS and Pub/Sub never ran grouped cases (push only, early return).

### End-to-end runs and measurement

- `packages/cli/src/standalone-nats.e2e.test.ts` (in `pnpm test:nats`, which runs `pnpm build` first) spawns two built `errtraq dev` processes with `stacks/local-nats.ts` (reads `ERRTRAQ_NATS_URL` and `ERRTRAQ_NATS_PREFIX`; standalone with queue-nats, `record` role, grouped mode) sharing NATS, one SQLite file and one blob directory: 20 events ingested alternately become two issues of 10, graceful exit 0 for both. (An earlier version ran two adapter sets in one OS process.)
- The Kubernetes lane stack has the `record` role, `recordMode: "grouped"` and a record database user (`ERRTRAQ_DATABASE_URL_RECORD`); its restart step kills the consumer and record pod mid-burst: 40 of 40 events counted once. Passed live on colima in 126 s.
- Bundling: `build.ts` takes runtime modules from the plan's selections, so queue-nats needed no code there. Tests: a standalone build of `stacks/local-nats.ts` contains the JetStream client and one of `stacks/local.ts` does not; Kubernetes bundles contain it.
- Measurement (`pnpm test:nats --bench`, localhost, memory storage, 2000 messages over 64 keys, sleeping handler; table in KUBERNETES_DESIGN 3.5): about 1 to 2 ms queue overhead per message per partition; 16 partitions with a 5 ms handler about 1500 msg/s, 1 partition 139 msg/s; a second consumer helps only when the Node thread is the limit. One message per handler call stays. Not measured: the real record handler and store, replicated file storage, a real network.

### kv-nats

- The v3 NATS client has no KV helper package, so the bucket is a raw stream laid out like `nats kv` (`KV_<bucket>`, one message per subject, `allow_msg_ttl`). `js.publish(subject, data, { ttl, expect: { lastSubjectSequence } })` gives per-message TTL and CAS in one request; the wrong-sequence error is API code 10071 (verified on nats 2.11.9 and 2.12.15).
- Expiry is double-booked: an `Errtraq-Expires-At` header for exact reads, `Nats-TTL` (ceil seconds, minimum 1) as backstop. Delete is a per-subject purge (no marker). Reads use `getMessage(last_by_subj)` through the leader, not direct get, so a CAS never sees a lagging replica.
- Function platforms are enabled by `reachableFromFunctions`, which changes the manifest's `requires`; IAM-authorized platforms then also need a credential binding. kv-nats declares no VPC need, so a VPC NATS server needs `vpcAttach: "all"`. Real-account results (Lambda, nats-server 2.15.3) are in [managed-kv-and-runs.md](managed-kv-and-runs.md).

## Files

- queue-nats and kv-nats adapter packages under `packages/adapters/`; `packages/testing` (`queueContract`, `kvContract`); `scripts/test-nats.mjs`; `stacks/local-nats.ts`; `packages/cli/src/standalone-nats.e2e.test.ts`.

## Test Coverage

- `pnpm test:nats` (opt-in, needs Docker; add `--bench` for the measurement). Contract suites run on queue-memory, queue-nats and the other queue adapters.

## Pitfalls

- A JetStream work-queue stream refuses two consumers with overlapping filters ("filtered consumer not unique on workqueue stream"), so a test of a wrongly filtered consumer must replace the right one.
- `check-layering` forbids adapters (and the cli tests) importing `@moriyoshi/errtraq-platform-*`, tests included; use the stacks under `stacks/` for a platform-bearing fixture.
- Never rely on direct get for KV reads that precede a CAS.
- With `provision: false` the operator must create partition consumers with `max_ack_pending: 1`; the start-up check refuses otherwise only on consuming processes.
- Open: multi-record batches in the grouped stage and online re-partitioning (TODO.md).

Sources: 2026-11-29 K8s-b: queue-nats (JetStream) findings (Sonnet subagent; reviewed by Claude); 2026-11-30 queue-nats follow-ups: grouped delivery, `Queue.idle`, end-to-end runs, bundling; 2026-12-01 KV slice 8: kv-nats; 2026-12-01 queue-nats grouped delivery leftovers.
