# Firestore transaction and index size investigation

FS-txsize, 2026-11-28. This is an offline investigation; no cloud account or real Firestore
database was accessed. The 9 MiB limit in the REST client measures UTF-8 JSON for the actual
commit request, including its transaction token. It does not measure Firestore's internal index
updates. The server's exact transaction-size calculation is not documented well enough to prove
that this wire limit is a sufficient bound.

## Documented limits and accounting

The [Native mode quotas](https://cloud.google.com/firestore/quotas) page, last updated
2026-11-18 UTC, states "Maximum API request size" of 10 MiB, a 1 MiB document limit, and a
1 MiB minus 89 bytes field-value limit. It also gives 40,000 index entries per document, 7.5 KiB
per index entry, 8 MiB total index entries per document, 1,500 bytes per indexed value before
truncation, and 500 field transforms on one document in a commit or transaction. A transaction
has a 270-second duration and a 60-second idle limit. These are per-document index limits, not a
documented aggregate cap on entries changed by one commit.

The [transactions documentation](https://cloud.google.com/firestore/native/docs/manage-data/transactions),
last updated 2026-11-18 UTC, states: "Transaction size depends on the sizes of documents and
index entries modified by the transaction." It identifies a maximum request size of 10 MiB and
explicitly includes a deleted document and its deleted index entries for a delete. It does not
give a formula mapping REST JSON size to the internal transaction size, specify whether or how
both old and new entries are counted for an update, or state an aggregate count limit for index
updates per write or commit. The published [release notes](https://cloud.google.com/firestore/docs/release-notes#March_29_2023)
say the earlier 500-write commit/transaction limit was removed; our 500-write planning bound is
local policy. We found no documented separate numeric aggregate index-mutation cap.

The [storage formulas](https://cloud.google.com/firestore/native/docs/storage-size), last updated
2026-11-18 UTC, use UTF-8 byte length plus one for each string; a document name sums its path
components plus 16 bytes. A collection-scope single-field entry is document name + parent
document name + field name + value + 32 bytes; a composite entry substitutes the sum of its
values for the field name and value. Integers and timestamps occupy eight bytes. The
[index overview](https://cloud.google.com/firestore/native/docs/standard-index-overview), last
updated 2026-11-18 UTC, documents automatic ascending and descending scalar indexes, recursive
map indexing and array indexes. The [best practices](https://cloud.google.com/firestore/native/docs/best-practices),
last updated 2026-11-18 UTC, recommend exempting large maps and arrays not queried.

## Store layout and upper-bound calculation

Events do not store the SDK payload as a Firestore map. `eventFields` stores a gzipped payload in
`payload`, the rest of the event including tags as JSON text in `data`, and only `issueId` and
`receivedAt` as separate indexed fields. Both `events.data` and `events.payload` are exempt from
automatic indexes. Thus breadcrumbs, frames, tags and arbitrary nested SDK fields cannot fan out
indexes. Issues similarly store their JSON as exempt `data`; `status`, `firstSeen`, `lastSeen`
and `count` are indexed. The issue pointer indexes `issueId` and `projectId`. Statistics use
scalar fields only. `indexes.ts` declares two event composites, six issue composites and one
facet composite; the Terraform module delivers those and the exemptions. The existing query
coverage test checks the store's declared queries against that index configuration.

The executable calculation in `index-budget.test.ts` uses the actual event and issue encoders,
`statsWrites`, exemptions and composite-index definitions. It models a new issue, ten events,
ten distinct hours, 70 distinct facet values and seven totals: 99 documents. Shared store
identifier guards limit project, issue and event IDs to 100 ASCII characters. Facet value text
is at most 255 UTF-8 bytes after clipping; the model uses 255 ASCII bytes even though the
200-character cap makes that particular all-ASCII value impossible. It also allows ten distinct
values for every facet, including `level`, which exceeds the normalizer's level vocabulary. The
issue pointer exists only for a new issue, while existing counter updates can replace old index
entries: counting both is deliberately pessimistic.

| Collection | Documents | New entries | Total entry bytes | Largest entry bytes |
| --- | ---: | ---: | ---: | ---: |
| events | 10 | 60 | 28,940 | 518 |
| issues | 1 | 14 | 5,839 | 428 |
| issueIds | 1 | 4 | 1,476 | 370 |
| statsHours | 10 | 60 | 33,400 | 566 |
| statsFacets | 70 | 490 | 342,570 | 854 |
| statsFacetTotals | 7 | 42 | 22,892 | 550 |
| **Total** | **99** | **670** | **435,117** | **854** |

Even counting the entire index set twice for hypothetical old and new entries gives 870,234
bytes, below the 1,048,576-byte reserve by 178,342 bytes. The largest modeled document has 14
index entries, and the conservative product 14 x 854 = 11,956 bytes is far below its 8 MiB
index-sum limit; the largest modeled entry is below 7.5 KiB. No array index or large unbounded
map is present in these indexed fields. The transaction has at most two transforms per statistics
document. These are estimates based on published storage formulas and the current shapes, not a
claim that Firestore's transaction meter equals JSON bytes plus this sum. The test snapshots the
calculation and fails when the documented document shapes or index declarations change.

## Decision and independent document-size defect

No index exemption or transaction-splitting rule is changed: current large fields are already
exempt, the calculated index-entry allowance fits in the reserve, and the service's internal
meter remains unspecified. Keep the transaction-accounting TODO open until a real-service probe
is designed and run by an authorized operator. A useful probe would use an isolated disposable
database, confirmed active indexes and exemptions, and compare accepted and rejected commits
near 10 MiB with controlled document sizes, long valid identifiers, new versus existing
counters, and identical wire sizes but different index fanout. Capture error codes and request
sizes, do not infer production behavior from emulator timing, and clean up under the operator's
approved plan. No such probe was run here.

The investigation found an independent documented failure below 9 MiB: the local document
size calculation omitted 33 bytes of document-name and document overhead and did not check the
separate field-value limit. A single just-over-limit document could therefore pass the guard and
be rejected by Firestore. The guard now uses the documented name plus document overhead, checks
field values, and checks the issue document as well as event documents before commit. Grouped
oversize still becomes `RecordGroupTooLarge`, preserving ordered splitting and poison-record/DLQ
semantics. The estimate intentionally remains conservative for arrays, timestamps and base64
padding; it may reject a document slightly below a service limit rather than truncate it.

The [Firestore emulator documentation](https://firebase.google.com/docs/emulator-suite/connect_firestore),
last updated 2026-11-18 UTC, says the emulator omits compound indexes and does not enforce all
production limits; in particular it may accept oversized transactions. Its passing tests do not
prove the 10 MiB transaction accounting, per-document index limits, or deployed index behavior.
An isolated REST probe of the pinned Cloud SDK emulator returned `INVALID_ARGUMENT` for a document
with a 1,050,000-character field, but accepted a commit of eleven documents each with a
1,000,000-character field, and accepted one document with 20,001 distinct scalar fields. Under
the production default scalar indexes, the latter would have 40,002 automatic index entries.
This contradicts the earlier blanket statement that the emulator never enforces the document
limit; it does not establish enforcement for every document or field-size boundary.
