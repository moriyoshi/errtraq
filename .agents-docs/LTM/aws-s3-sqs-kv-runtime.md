# AWS S3, SQS and DynamoDB-KV Runtime Adapters

## Summary

The AWS runtime adapters for the blob store (S3), the queue (SQS) and the key-value store (DynamoDB) share one WebCrypto-based SigV4 request layer and run in both Node and Workers-style runtimes. This document records their request-layer policies, the contract rules they enforce, the findings from the S3 and SQS reviews, and the documentation-shaped Lambda event fixtures. Real-AWS behaviour was verified later in the M3h runs; see [aws-real-run-lessons.md](aws-real-run-lessons.md).

## Key Facts

- Signing and HTTP live in the internal `aws-signing` package (aws4fetch, WebCrypto), used by S3, SQS and DynamoDB KV. Defaults: 10-second per-attempt and 25-second overall budgets, abort, full-jitter retries (500 ms base), `Retry-After` honoured, one fresh-credential retry on `ExpiredToken`. Runtime schemas can override request and overall budgets. Service error codes from JSON and S3 XML become typed request errors; S3 and KV keep their port-specific errors.
- S3 parses bounded S3 XML with fast-xml-parser; fetch is bound (a Worker global fetch needs the global receiver), credentials are looked up per request, and Lambda credentials are refreshed from the host environment passed through the adapter context (no Node globals).
- Port semantics hold throughout: queue handlers are at-least-once, so producers and consumers must tolerate duplicates; KV increment reports an ambiguous outcome rather than applying twice.
- Minimum AWS provider is 6.32.1 (GSI `range_key` diff suppression); 6.73.0 is the latest-tested pin. See [winterbaume-emulator-harness.md](winterbaume-emulator-harness.md).
- Design context: [../../ARCHITECTURE.md](../../ARCHITECTURE.md) (Ports, Stack configuration + infra abstraction), [../M3_BLOB_CLEANUP_DESIGN.md](../M3_BLOB_CLEANUP_DESIGN.md), [../M3_PACKAGING_DESIGN.md](../M3_PACKAGING_DESIGN.md).

## Details

### S3 blob store

- Streams: bodies up to one full 5 MiB part use a single PUT; larger streams use replayable 5 MiB multipart chunks. Multipart buffering stays bounded. A failed upload and a failed abort surface together in an `AggregateError`; lifecycle is the backstop. The S3 write policy includes prefix-scoped `AbortMultipartUpload`, covered by the Terraform contract and a mutation check.
- Reads: exact-prefix listing distinguishes a missing object from a real 403 denial. A body-less HEAD 404 stays ambiguous and is treated as a missing object because probing the bucket may need extra permissions. S3 errors preserve provider codes and distinguish missing buckets when S3 supplies the code. Streaming reads forward cancellation to the reader.
- Keys: the BlobStore contract rejects empty keys, keys over 1,024 UTF-8 bytes, control characters and `.` / `..` segments in S3, filesystem and memory implementations, because Web URL parsing normalizes dot segments and would address another object.
- Timeouts: 10-second header timeout and 30-second body idle timeout by default, configurable per stack; in-memory request bodies carry signed `x-amz-content-sha256` hashes. URL-encoded list keys decode form-style `+` as space, while `%2B` is plus.
- Bindings: delivered blob bindings define primary and staging access in code; list prefixes and keys must stay within those purposes, and the staging prefix binding is required and checked. The staged-envelope recovery job lists the permitted `envelopes/` prefix.
- Bundling: S3 and SQS stack helpers point at runtime-only package subpaths; a small core blob subpath avoids pulling the Zod-bearing stack barrel into runtime bundles. esbuild metafile tests guard both adapters (whole Lambda bundles may still contain Zod from unrelated imports).

### SQS queue

- Producers validate all entries before sending, count the UTF-8 envelope against the 1 MiB limits, split at 10 entries or 1 MiB, retry only transient failed entries, and use integer producer delay seconds 0 through 900. A thrown batch request may have been accepted before a network failure, so duplicates are possible.
- Queue bodies are validated as plain JSON across SQS, local memory and the testing fakes before publishing; SQS escapes U+FFFE and U+FFFF on the wire.
- Consumers: Lambda consumes only ARN-mapped topics and returns partial failures. Delayed retries use `ChangeMessageVisibility` (integer seconds up to 43200, fall back to the original visibility timeout on failure), with concurrency four sharing the invocation deadline; invalid finite delays are clamped, non-finite delays dropped, both logged. Consumer queue URLs derive from the delivered ARN and region, so no extra binding or `GetQueueUrl` permission is needed. Poison records, delay changes and failed visibility requests log IDs and safe reasons only; duplicate IDs are handled once; Lambda passes the same core logger to adapters and services.
- Construction fails when an active topic has no implemented consumer, instead of starting a retry loop. Lambda queue DLQs require at least the consumer's five missing-claim attempts.
- FIFO support was added later; see [issue-keyed-grouped-recording.md](issue-keyed-grouped-recording.md).
- Layering: packages declare Workers runtime entries in their manifests; the layering check traverses workspace value imports from those entries (excluding type-only edges and tests). The DynamoDB store has a separate runtime entry. The workerd smoke covers delayed SQS push retry as well as production; the emulator driver uses full receive attributes and tests handler and entry failures, redelivery attempts and DLQ redrive in both queue modes.

### DynamoDB KV

- Item shape: original string, numeric counter for decimal safe integers, mode marker, revision. Strongly consistent `GetItem` and conditional `UpdateItem` protect strict integer and overflow semantics; increment uses atomic `ADD` and returns the new counter.
- TTL is stored as exact milliseconds plus the module's `expiresAt` seconds attribute. Increments preserve the original expiry; an expired row is treated as absent (logical expiry; the physical item may remain, which an injected future clock demonstrates).
- Operations: only `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`. The write policy includes table-scoped `GetItem` because a write-only role must run increment's validation read.
- Retried increments whose success response may have been lost use the revision to recognize success; if another write obscures the result, KV reports an ambiguous outcome instead of incrementing again. This safeguard is kept when a retried conditional update fails.
- The emulator's `UpdateItem` handler checks conditions separately from the backend update until v0.2.10; native `ADD` let the 50-way contract pass, but conditional-update races, expiry resets and safe-integer boundaries needed real DynamoDB (verified later in M3h runs).

### Documentation-shaped AWS event fixtures

`packages/platforms/aws-lambda/src/aws-event-fixtures.ts` holds fixtures that follow the AWS pages cited in each comment: Lambda SQS standard and FIFO events (with-sqs.html), function URL payload format 2.0 (urls-invocation.html) and EventBridge scheduled events. `aws-events.test.ts` drives `createHandler` with the real `SqsQueue` push source. Findings:

- Terraform sets a constant rule input `{ job }`, so a default-shaped scheduled event (detail-type "Scheduled Event") or an EventBridge Scheduler empty event carries no job name and is logged as an unknown job and acknowledged without running anything: correct but silent.
- Real function URL responses for an unknown DSN key are 403, not 401.
- A FIFO delivery whose `MessageGroupId` differs from the envelope `groupKey` fails together with every later record of the invocation.
- The default scheduled-event example's field values are the commonly documented ones (the docs text could not be fetched verbatim); real captures from M3h replaced them (see `packages/platforms/aws-lambda/src/fixtures/captured/`).
- The aws-lambda package gained a test-only `@errtraq/queue-sqs` devDependency.

## Files

- `packages/aws-signing` ... shared SigV4 request path, retries, error typing, central vectors (AWS IAM `ListUsers`, signing-suite `get-vanilla`).
- `packages/adapters/blob-s3`, `queue-sqs`, `kv-dynamodb` ... runtime adapters; their `infra` descriptors and `infra/modules/aws/{s3,sqs,dynamodb}` HCL carry the policies.
- `packages/platforms/aws-lambda/src/aws-event-fixtures.ts`, `aws-events.test.ts` ... fixtures and routing tests.
- [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md) ... emulator gaps affecting these adapters.

## Test Coverage

- Contract suites from `packages/testing` (BlobStore, queue, KV) run against each adapter; the opt-in emulator runs seven S3 contract and stream tests (originally against a locally patched server, now on the plain binary), the queue contract in shared and per-topic modes, and a 50-way KV contract.
- Opt-in Miniflare / workerd smoke (Miniflare 4.20260730.0, workerd postinstall allowed explicitly) executes both bundles against loopback fakes.
- Terraform contract plus mutation tests cover the S3 abort policy and the KV `GetItem` policy.

## Pitfalls

- A thrown SQS batch request may have succeeded: never assume the send failed. Same-group FIFO entries are not put in one send request (partial success could reorder them).
- The emulator never validates IAM, SigV4 or real Lambda event-source behaviour; 403-versus-missing, multipart authorization, payload mode and `+` encoding needed real AWS verification (done in M3h).
- Worker global `fetch` called without its global receiver fails; always bind.
- Earlier belief (do not re-adopt): "SQS FIFO is unsupported" (true only in the first SQS slice; it was added with issue-keyed recording).
- Customer-managed KMS keys need separate decrypt authorization; the exact-ARN `GetSecretValue` policy does not cover them.

Sources: 2026-11-21 — M3b S3 runtime and provider minimum; 2026-11-21 — M3c SQS runtime; 2026-11-21 — M3b2 S3 review, items 1 to 5; 2026-11-21 — M3b2 S3 review, items 6 to 10; 2026-11-21 — M3d DynamoDB KV runtime; 2026-11-21 — M3c2 shared AWS requests; 2026-11-21 — M3c2 SQS review, items 2 to 8; 2026-11-24 — Documentation-shaped AWS event fixtures.
