# M6j: a native Workers Iceberg archive on R2 Data Catalog (research and design)

Date: 2026-11-28. Scope: research and design only (slice M6j of `M6_PLAN.md`, owner decision 1 of 2026-11-28: R2 Data Catalog
stays in M6 through a native Workers committer). No product code, no dependency added, no cloud account touched. Method: current
Cloudflare and Apache Iceberg documentation, npm registry metadata, the published tarballs of the candidate libraries unpacked
under `.agents-workspace/tmp/m6j/` (read, bundled with the repository's pinned esbuild, one micro-benchmark run; nothing installed
in the workspace), and a read of the repository. Statements about R2 Data Catalog behavior come from its documentation only:
nothing was run against it. Items marked UNVERIFIED could not be settled from a primary source.

Naming: Cloudflare renamed R2 Data Catalog to **Basin Catalog** (R2 SQL to Basin SQL) when Basin became generally available on
2026-10-01 ([changelog](https://developers.cloudflare.com/changelog/product/basin-catalog/), fetched 2026-11-28). Old
`r2-data-catalog` URLs and APIs still work "but will be deprecated in the future" ([Basin Catalog overview](https://developers.cloudflare.com/basin-catalog/),
dateModified 2026-10-01). This document says "R2 Data Catalog" where the brief and ARCHITECTURE do, and means the same product.

## 0. Verdict and summary

**Feasible in a bounded sense, with one part that no offline work can close.**

1. The native pieces (Parquet write and read, Avro manifests, Puffin deletion vectors, REST commit, row-group pruning, DV-aware
   reads, file-rewrite erase, snapshot expiry) are all implementable in Workers-safe TypeScript. Nothing in them needs Node, a
   native addon or WASM compiled at runtime. A pure-JS Parquet writer and reader (`hyparquet-writer`, `hyparquet`, MIT) bundle to
   about 120 KB minified (36 KB gzip) for workerd, and an experimental pure-JS Iceberg client (`icebird`, MIT) shows every metadata
   operation is doable in about 3,000 lines. So "a native committer in a Worker" is technically feasible and fits the CPU and
   128 MB limits at Errtraq's batch sizes if the Worker batch bound is lowered from the DuckDB-era defaults (section 2.3).
2. **What cannot be proven offline: that R2 Data Catalog accepts and correctly maintains what the committer writes.** Its
   documentation says nothing about Iceberg format versions, v3, deletion vectors, Puffin, or whether its compaction applies
   deletes (sections 1.3 and 1.4). Three facts decide the design and need one **owner-run probe against a real account** (CLAUDE.md
   forbids agents touching cloud accounts): (a) does the catalog create and commit to a v3 table; (b) does it accept data files
   written outside it by a Worker (R2 binding) and commit manifests that reference them; (c) does catalog compaction, if enabled on
   the table, understand deletion vectors. M6 can close "working R2 Data Catalog ArchiveStore" only after that probe, in the same
   way M3h and M4m are operator-run verifications. Local work proves the committer against Lakekeeper (section 7) and a host
   DuckDB, not against Cloudflare's server.
3. **Dependency on unfinished M4 work.** "The M4 crash and erasure matrix" is not complete: M4j (erasure ledger), M4k (subject
   index, reducer, store erasure) and M4l (engine erasure, `hardErase`, `expireSnapshots`) are open (`M4_PLAN.md` lines 148 to 175;
   `duckdb/store.ts` rejects `deleteWhere`, `hardErase`, `expireSnapshots` with `TODO(M4l)`; the contract skips erasure cases for
   engines that opt out). M6l can implement the Workers `ArchiveStore` erasure operations, but the ledger, subject selector and
   the archive-level erasure matrix (Verification "Erasure (M4)" a to e) must exist first or be built in M6l. This needs an owner
   decision (section 8.3).
4. The library recommendation is: `hyparquet-writer` + `hyparquet` as the only new runtime dependencies; hand-written Avro,
   Puffin and roaring code (about 700 lines in all, small and fixed-schema); `icebird` as a host-only dev oracle for cross-checks,
   not as the committer (section 3.3 explains why: no custom snapshot summary, it writes its own Parquet from records, it is 0.x
   and "experimental" by its own README). Adding any dependency needs the owner.

## 1. R2 Data Catalog today

### 1.1 Documented facts

| Fact | Source and date |
| --- | --- |
| A managed Apache Iceberg catalog built into an R2 bucket; exposes "a standard Iceberg REST catalog interface"; Spark, Snowflake, PyIceberg, DuckDB, StarRocks and Trino are the documented clients. GA since 2026-10-01 (open beta 2025-04-10). | [Basin Catalog overview](https://developers.cloudflare.com/basin-catalog/) (dateModified 2026-10-01); [changelog](https://developers.cloudflare.com/changelog/product/basin-catalog/) |
| Enabling gives a "Catalog URI" and a "Warehouse name" (`wrangler basin catalog enable <BUCKET>`). **The URI and warehouse formats are not documented** (placeholders only). Terraform: resource `cloudflare_r2_data_catalog` with only `account_id` and `bucket_name`, provider v5.19.0 or later. | [Manage catalogs](https://developers.cloudflare.com/basin-catalog/manage-catalogs/) (2026-10-01); [Terraform changelog](https://developers.cloudflare.com/changelog/post/2026-04-27-terraform-support/) |
| Authentication: a Cloudflare API token carrying both catalog and R2 storage permissions. Read-write groups "Workers R2 Data Catalog Write" plus "Workers R2 Storage Bucket Item Write"; read-only groups use "Read". Read-only tokens exist since 2026-07-13. Writes to the catalog (create or drop tables, commit transactions) need the write permission. | [Manage catalogs](https://developers.cloudflare.com/basin-catalog/manage-catalogs/); [changelog](https://developers.cloudflare.com/changelog/product/basin-catalog/) |
| Vended credentials: supported (Spark example sets `header.X-Iceberg-Access-Delegation=vended-credentials`). They are SigV4 credentials that "inherit the R2 storage permissions of the API token"; a token with read-only catalog but read-write R2 storage can still write objects, including catalog metadata files. | [Manage catalogs](https://developers.cloudflare.com/basin-catalog/manage-catalogs/) |
| Deletes must run as transactions through the catalog; "manually modifying or deleting metadata or data files can corrupt the catalog". Since 2026-07-07 the dashboard and Wrangler warn before manual deletes in a catalog-enabled bucket. `DROP TABLE` keeps data files; `DROP TABLE ... PURGE` deletes them; `expire_snapshots` and `remove_orphan_files` "permanently delete data". | [Deleting data](https://developers.cloudflare.com/basin-catalog/deleting-data/); [changelog 2026-07-07](https://developers.cloudflare.com/changelog/post/2026-07-06-r2-data-catalog-delete-warnings/) |
| Compaction (opt-in, per catalog or per table since 2025-10-06): Parquet only, target 64 to 512 MB (default 128 MB), outputs prefixed `compacted-` under `/data/`; since 2026-07-13 it also rewrites and clusters manifests by partition. Manual queueing from the dashboard (2026-09-16); error `42901` is a daily accepted-request limit; billing on operations and compaction since 2026-08-03. | [Table maintenance](https://developers.cloudflare.com/basin-catalog/table-maintenance/) (2026-10-01); [changelog](https://developers.cloudflare.com/changelog/product/basin-catalog/) |
| Snapshot expiration (opt-in; `--older-than-days` default 30, `--retain-last` default 5; "both conditions must be met"; catalog or table level). Since 2026-04-22 it also deletes data files no longer referenced by retained snapshots (before that only metadata files). The documented example uses 7 days and 10 snapshots; **no minimum value is documented**. Orphans: "files that were not previously referenced by a snapshot will not be cleaned up"; run `remove_orphan_files` through an engine. | [Table maintenance](https://developers.cloudflare.com/basin-catalog/table-maintenance/); [changelog 2026-04-22](https://developers.cloudflare.com/changelog/post/2026-04-22-snapshot-expiration-cleans-data-files/index.md); [changelog 2025-12-18](https://developers.cloudflare.com/changelog/post/2025-12-18-r2-data-catalog-snapshot-expiration/index.md) |
| Limits mentioned: no R2 bucket in a non-default jurisdiction. R2: 1 write per second to the same key (HTTP 429 above), 5 GiB single PUT, 1,024-byte keys. | [Table maintenance](https://developers.cloudflare.com/basin-catalog/table-maintenance/); [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) (2026-10-30) |
| Basin SQL: read-only, no DELETE, no INSERT/UPDATE, input must be Parquet; supports ORDER BY, LIMIT/OFFSET, map and struct types; heavy queries may time out and "budget-gated" functions are rejected with 400. Freshness, rate limits and result format are not documented there. | [Basin SQL limitations](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) (2026-10-21) |

### 1.2 REST surface: what Errtraq needs, and what is only assumed

The documentation never lists endpoints; "standard Iceberg REST catalog" is the whole statement. Errtraq needs these operations of the
[REST spec](https://iceberg.apache.org/rest-catalog-spec/): `GET /v1/config?warehouse=`, namespace create and load, table create
(`POST .../tables`, with `schema`, `partition-spec`, `write-order`, `properties`), table load (`GET .../tables/{t}`, with the
`X-Iceberg-Access-Delegation` header if vended credentials are wanted), and the table commit (`POST .../tables/{t}`) with
`requirements` and `updates`. The existing `IcebergRestCatalog` client already covers config, create, load and commit with the 409
and 5xx classification (section 3.4). Everything beyond "PyIceberg `append` works" is UNVERIFIED for R2 Data Catalog:

- the exact commit update actions it implements (`add-snapshot`, `set-snapshot-ref`, `upgrade-format-version`, `add-schema`,
  `add-spec`, `set-properties`, `remove-snapshots`);
- whether `assert-ref-snapshot-id` is enforced and returns 409 on mismatch (the Iceberg reference behavior; Lakekeeper does,
  `M4_ICEBERG_SPIKE_RESEARCH.md` section B);
- whether it validates that manifests or files named in a commit exist, and whether data files must sit under a path it chose;
- whether the commit response carries the new metadata (the client tolerates both).

### 1.3 Format version, v3 and deletion vectors

No Basin Catalog page mentions `format-version`, v3, Puffin, deletion vectors or positional versus equality deletes (checked: overview,
manage-catalogs, table-maintenance, deleting-data, the PyIceberg and DuckDB config pages, the changelog; the same finding as
`M4_ICEBERG_SPIKE_RESEARCH.md` section D, re-checked 2026-11-28 with no new entry since). The Iceberg v3 spec is final in the 1.12 line
([spec](https://iceberg.apache.org/spec/), latest `format/spec.md` commit 2026-11-21), and a REST catalog normally stores whatever
metadata the client supplies, so v3 tables may simply work. But "may work" is not "verified". ARCHITECTURE and `M4_PLAN.md` D3 fix
v3 from the start, so the design carries a documented fallback hook (`capabilities.rowDelete`, section 5.4) rather than silently
degrading.

### 1.4 What the catalog's own maintenance does to Errtraq

- **Compaction** merges small Parquet files into 128 MB targets. Risks for Errtraq: (a) whether it applies or even preserves
  deletion vectors is undocumented, so on a v3 table it could resurrect masked rows or fail; (b) it breaks the "one project per
  file" layout the archive relies on for `project_id` bound pruning, unless it keeps the table sort order (undocumented);
  (c) it commits concurrently, so Errtraq commits get 409s (handled by retry, section 6). Mitigation to propose, owner to approve
  after the probe: leave compaction **off** on the `events` table at first and let Errtraq own file layout, or enable it only after
  the probe shows DV handling.
- **Snapshot expiration** deleting unreferenced data files is exactly the physical-erase step `hardErase` needs, but its default is
  30 days and there is no documented minimum, so the erasure SLA cannot rely on it unless it is configured per table (Terraform has
  no maintenance arguments: only `account_id` and `bucket_name`, so the settings come from Wrangler or the API, an operator step
  like the S3 Tables maintenance item in `TODO.md`). Errtraq therefore implements `expireSnapshots` itself (section 5.3), and
  the catalog's own expiration, if enabled, is harmless because both are idempotent.
- **Orphan files** (written, never committed) are never cleaned by the catalog. Errtraq must sweep its own (section 6.3).

### 1.5 Documented versus unknown

Documented: the REST claim, token model, vended credentials, maintenance options and defaults, the delete warnings, Basin SQL
read-only. Unknown (all to be settled by the owner-run probe, section 7.5): endpoint URL form, v3 acceptance, external-file registration,
requirement enforcement, delete-file handling in compaction, minimum expiry age, catalog commit rate limits, behavior with large
`snapshots` lists, whether a binding-written object is treated like a catalog-written one.

**Probe answers (M6k0, run `cf02` on the owner's account, 2026-12-01; bucket `errtraq-probe-1201b`):**

| Question | Answer |
| --- | --- |
| Endpoint and URI form (Q1) | Catalog URI `https://catalog.cloudflarestorage.com/<account>/<bucket>`, warehouse `<account>_<bucket>` (the `r2-data-catalog` module's defaults). `GET /v1/config` returns `overrides.prefix` = the catalog id (a UUID) and an `endpoints` list (namespaces, tables, credentials, register, metrics, `transactions/commit`, views). Table location `s3://<bucket>/__r2_data_catalog/<namespace uuid>/<table uuid>`: the `s3://<bucket>/<key>` form, so no `LocationMapper` is needed. |
| v3 (Q2) | Accepted: `format-version` 3, `next-row-id` 0. Without a `format-version` property the catalog creates v2. |
| Table properties (new) | **Every `write.metadata.metrics.*` property is refused** (409 `FailedToSetProperties`), at create and through `set-properties`; other `write.*` and custom properties are kept. The R2 archive creates the table without them (5811d2a); its own writer omits the subject bounds anyway. |
| External files (Q3) | S3-written Parquet and Avro are accepted in a commit; the custom summary (`errtraq.batch-id`) survives; the catalog wrote 2 objects itself (metadata JSON). It does **not** validate that a snapshot's manifest list exists (`commit-validation` differs). |
| Deletion vectors (Q4) | A Puffin DV is accepted and honored by the native reader; the `hardErase` rewrite (`replace` snapshot) is accepted. |
| Requirements (Q5) | Enforced: a stale `assert-ref-snapshot-id` gets 409 `CatalogCommitConflicts`; a wrong `assert-table-uuid` is refused as well. |
| Compaction and DVs (Q6) | Not observed: a new catalog has compaction **enabled** by default (128 MB, 1h interval) but runs it only once a maintenance credential is stored (`credential_status: absent`). Errtraq keeps it off (owner's decision, 2026-12-01; ARCHITECTURE "No subject bounds in metadata"). |
| Expiry (Q7) | `remove-snapshots` through the API is accepted; the native expiry then removed 7 objects; no hit of the subject left. The catalog's own expiry (default disabled, 7d / keep 100) was not exercised. |
| Commit limits (Q8) | 12 sequential appends all 200, no 429 or `42901`; **median 4.4 s, max 5.2 s per append** (catalog round trips from Japan); a `snapshots=all` load of 13 snapshots took 0.6 s (14 KB metadata). |
| Vended credentials (Q9) | Offered: S3 access key, secret, endpoint, path-style and `s3.remote-signing-enabled`, one storage credential. |
| Binding versus S3 provenance (Q10) | Not separable from outside (as expected); the deployed archive Worker writes through the binding. |
| Missing table | A load of a table that does not exist answers 404 `TableActionForbidden` ("not found or ... forbidden"); a drop answers 403. A purged drop left the table's first `metadata.json` in the bucket. |

## 2. Writing data files in a Worker

### 2.1 Workers limits that matter

From [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (dateModified 2026-11-25), paid plan: CPU time per HTTP
request 5 min (default 30 s); per Cron Trigger 5 min (default 30 s) below 1 hour intervals, 15 min at 1 hour or more; **no separate CPU
limit is listed for Queue consumers**; wall time 15 min for cron and queue consumers; memory 128 MB per isolate (shared by concurrent
invocations in the isolate, not per invocation); subrequests 10,000 per invocation (50 on Free); 6 simultaneous open connections;
CPU time excludes time waiting on `fetch` and bindings. Consequences: the archive role cannot stay on the Free plan; CPU, not wall
time, is the budget; and the memory ceiling is the real limiter for a Parquet writer that buffers a file.

### 2.2 Candidate libraries (npm metadata fetched 2026-11-28; sizes are unpacked tarball sizes; bundle sizes are my esbuild run for workerd conditions)

| Library | Version, date, licence | Size | Notes |
| --- | --- | --- | --- |
| `hyparquet-writer` | 0.18.1, 2026-11-26, MIT | 247 KB unpacked; with `hyparquet`: 120 KB minified, 36 KB gzip bundled | Pure JS, one dependency (`hyparquet`). Snappy built in (JS); other codecs need `compressors` (`hysnappy` is WASM, which Workers cannot compile at runtime without a module import; use the built-in JS snappy). **Writes Parquet `field_id`** (`SchemaElement.field_id`, `metadata.js` line 32), MAP and LIST with Dremel levels, explicit schema, per-column `statistics`, `statisticsTruncateLength` (default 16, min and max bytes), `rowGroupSize`, `kvMetadata`, `createdBy`. `TIMESTAMP` is millis by default: Iceberg `timestamptz` needs `TIMESTAMP_MICROS` through an explicit schema element and `INT64` bigint values. Recommended. |
| `hyparquet` | 1.33.2, 2026-11-24, MIT | 308 KB unpacked | Reader: `AsyncBuffer` range reads (footer first, then only needed row groups and columns), `parquetMetadataAsync`, row-group and column selection, filter support. **Packaging finding**: the default export condition resolves to `src/node.js`, which imports `fs`; the `browser` condition resolves to `src/index.js`. An esbuild bundle with `--conditions=workerd,worker,browser` is clean (360 KB for all of icebird, 120 KB for hyparquet plus writer); without it the bundle fails on `fs`. Wrangler uses those conditions, but Errtraq's own `worker-bundle.mjs` must be checked (M6k gate). |
| `hyparquet-compressors` | 1.1.3, 2026-11-02, MIT | 161 KB | Needed only to read ZSTD or other codecs (`fzstd` is decompress only; `hysnappy` is WASM). Not needed if every archive file is Snappy and the archive only reads its own files. A foreign compactor writing ZSTD would force it: relevant if Cloudflare compaction is on (compaction output codec undocumented). |
| `icebird` | 0.9.10, 2026-11-27, MIT | 792 KB unpacked, 360 KB minified with SQL (`squirreling`) | See section 3.3. Its modules import no `node:` builtin (checked by grep of `src/`); depends on `hyparquet`, `hyparquet-writer`, `hyparquet-compressors`, `squirreling`. |
| `@dsnp/parquetjs` | 1.9.4, 2026-10-04, MIT | 4.1 MB unpacked, `thrift`, `bson`, `int53` | Node heritage, large, no evidence of Workers use. Not recommended. |
| `parquet-wasm` | 0.9.0, 2026-09-25, MIT or Apache-2.0 | 16.3 MB unpacked | Arrow-rs compiled to WASM; far over comfortable size, and a Worker needs the `.wasm` as a precompiled module. Not recommended for the 128 MB limit. |
| `parquetjs-lite` | 0.8.7, 2022-05, MIT | | Unmaintained. Rejected. |
| Hand-written Parquet writer | n/a | est. 700 to 1,000 lines | Thrift compact protocol encoder, PLAIN plus dictionary, def and rep levels for the one MAP column, Snappy, statistics. Viable for the fixed schema but duplicates `hyparquet-writer`, which is already shaped for it. Fallback only if `hyparquet-writer` fails a gate. |

Open points to close in M6k (a gate each): per-column field ids written as the table's ids; `event` and PII columns written with
`statistics: false` (section 5.5); MAP column read by DuckDB and `hyparquet`; row-group count and page size tuned to the memory budget;
the writer's `unconvertMinMax` truncation yields valid bounds (icebird computes Iceberg bounds itself with truncate-16 and an
incremented upper bound, `src/write/stats.js`, and so should Errtraq: compute manifest bounds from the rows, not from the Parquet footer).

### 2.3 Batch size per invocation

`DEFAULT_BATCH_LIMITS` is 50,000 rows or 128 MiB of uncompressed event JSON (`archive-rows.ts`). That is wrong for a Worker: the batch
is held as JS strings, then column arrays, then page buffers and the compressed output, a peak of several times the raw size inside a
128 MB isolate that other invocations share. One micro-benchmark (Node 26.4, V8, not workerd; synthetic repetitive events, so
compression is optimistic): 5,000 rows of about 1 KB JSON = 5.1 MiB raw wrote in 98 ms CPU; 20,000 rows (20 MiB) in 164 ms CPU,
RSS growth about 78 MiB; 50,000 rows (51 MiB) in 303 ms CPU, RSS growth about 36 to 78 MiB (noisy). Real events compress and encode
worse than the synthetic ones, and workerd is slower than a warm Node. **Recommendation:** a Workers batch bound of about 16 MiB of
estimated uncompressed bytes (`maxBytes`) and at most 10,000 rows, written as one file per (project, day) partition split further
when a day exceeds the bound, at most `N` batches per invocation (continuation message afterwards, which the worker already does).
This is a number to confirm in M6k by a workerd run at 8, 16 and 32 MiB with realistic stack traces, recording peak heap and CPU ms;
`maxBytes` stays a stack option (it is already parameterized). Target file size is then small (one to a few MB compressed), which is the
file layout the existing design already assumes ("files are one project-batch each"); small files are an accepted cost with
compaction either off or Cloudflare-owned.

The D1 read side bounds the same step: D1 returns at most 50 MB per query result and 2,000,000 bytes per string or row
([D1 limits](https://developers.cloudflare.com/d1/platform/limits/), 2026-11-20, quoted in `M6B_D1_PROOF.md`), so SCAN pages by
`limit`, which `scanOlderThan` already supports.

### 2.4 R2 binding versus the S3 API

Options: (A) the R2 binding through the planned `blob-r2-binding` adapter (M6f), with the committer written against the `BlobStore`
port (`put` of `Uint8Array`, `get` with `range`, `head`, `list`, `delete`); (B) `blob-s3` with vended or static credentials
(aws4fetch, already Workers-safe, path-style capable); (C) both behind the same port, chosen by configuration.
**Recommend C with A as the production default**: no S3 secrets in the Worker, no network signing, and the same code runs against
winterbaume for the cross-engine lane because both are `BlobStore`s (section 7). The committer takes one `BlobStore` scoped to the
warehouse bucket (a different bucket from the primary blob store), plus a function mapping an Iceberg location
(`s3://bucket/key` or whatever URI form the catalog returns, UNVERIFIED for R2) to a `BlobStore` key. Vended credentials are then
needed only if some party outside the Worker must read the files, which the catalog does not require for commits.
Constraints: the 1-write-per-second-per-key rule means retries must never rewrite the same key within a second without a `head`
first (section 6.3 uses unique keys), and the Worker must hold a catalog API token as a secret (a high-privilege Cloudflare token;
scope and rotation belong in the M6 secrets plan, and the `api` role needs only the read token).

## 3. Iceberg metadata a committer must write

### 3.1 What a commit consists of (Iceberg [spec](https://iceberg.apache.org/spec/), main, 2026-11-21)

For an append of N Parquet files in one commit:

1. The data files (already written).
2. One **manifest** (Avro object container file) listing the new files as `ADDED` entries, with per-file partition tuple, record
   count, size, per-column value and null counts, lower and upper bounds, split offsets, sort order id. v3 adds optional
   `first_row_id` (id 142; left null on `ADDED` entries, it is inherited). Manifest metadata keys: `schema`, `schema-id`,
   `partition-spec`, `partition-spec-id`, `format-version`, `content`.
3. One **manifest list** (Avro): the new manifest plus all prior manifests of the parent snapshot (reused untouched, which is
   what makes a retry after a 409 cheap), each with `manifest_path`, `manifest_length`, `partition_spec_id`, `content`, `sequence_number`,
   `min_sequence_number`, `added_snapshot_id`, added, existing and deleted file and row counts, partition field summaries (the pruning
   input for day), and in v3 `first_row_id` (id 520) for data manifests.
4. The **snapshot** record and the REST commit: `add-snapshot` (snapshot-id, parent, sequence-number, timestamp-ms,
   manifest-list, summary with required `operation: append`, schema-id, and in v3 the required `first-row-id` and `added-rows`),
   then `set-snapshot-ref` for `main`, with requirements `assert-table-uuid` and `assert-ref-snapshot-id` (ref `main`, the parent
   snapshot id). The catalog assigns `next-row-id` from `added-rows`.
5. Idempotency tag: **custom summary properties** `errtraq.batch-id`, `errtraq.project-id` (and later `errtraq.erasure-id`, which
   ARCHITECTURE already assumes). DuckDB cannot set summary properties (open request duckdb-iceberg #1249, 2026-07-29), a native
   committer can, and this is the main functional gain of going native: `hasBatch` becomes a metadata read.

v3 row lineage (spec "Row Lineage", quoted lines 539 to 566): `_row_id` and `_last_updated_sequence_number` are inherited, so a data
file with only new rows may omit them; `first_row_id` for data manifests is assigned when writing the manifest list (running sum of
`added_rows_count + existing_rows_count` from the snapshot's `first-row-id`). On a rewrite that moves rows to a new data file, the
writer must copy each kept row's existing `_row_id` and `_last_updated_sequence_number` into the new file (spec rules 1 to 3). This
is the one lineage rule that touches `hardErase` (section 5.2): the rewritten Parquet must carry the two reserved columns (field ids
2147483540 and 2147483539) for rows that had non-null values, which means resolving inherited values first.

### 3.2 Partition spec and schema as Errtraq uses them

The archive table is created by the DuckDB engine today (`duckdb/sql.ts`): columns `project_id, event_id, issue_id, timestamp,
received_at, level, release, environment, tags (map<string,string>), user_id, user_email, user_name, user_ip, event, archive_batch`;
`timestamp` and `received_at` are `timestamptz` (microseconds); partition `day(received_at)`; sort order `project_id, issue_id,
received_at`; `write.delete.mode = merge-on-read`; format version from config (default 3). **Rule for interoperability: the committer
never hardcodes field ids.** It reads the schema, partition spec (source id, field id, name) and sort order from the loaded table
metadata, maps columns by name, and uses the spec's partition field id for the manifest `partition` struct (`received_at_day`, id
1000 if DuckDB created it). For a table the Workers committer creates first, it creates the same columns with explicit ids and the same
spec, so a later DuckDB attach sees an ordinary table. Partition value for `day` is an `int` of days since 1970-01-01 (UTC).

### 3.3 Avro writing and the `icebird` question

- **Avro**: fixed schemas only (manifest entry, manifest list entry, the partition struct built from the spec). Hand-written is
  about 250 lines to write (zigzag long, string, bytes, union with null, array, map, record, object container framing with sync
  marker, optional `deflate`; use the `null` codec, since Iceberg readers accept it) plus about 250 lines to read what the committer
  must also read (parent manifest lists, manifests, with codecs `null` and `deflate`, via `DecompressionStream`, which Workers has).
  Library options: `avsc` 5.7.9 (MIT, 264 KB, last published 2025-07-13, Node heritage: uses `Buffer`, UNVERIFIED in workerd) and
  `avro-js` 1.12.2 (Apache-2.0, 169 KB, 2026-08-18, built on Node `Buffer` and `crypto`, UNVERIFIED). Neither is verified for Workers and both
  need Iceberg-specific field-id annotations passed through as schema attributes. **Recommend hand-written**, using the MIT icebird
  sources `src/avro/avro.write.js` (246 lines) and `avro.read.js` (263 lines) as reference and test oracle.
- **icebird 0.9.10** ([repository](https://github.com/hyparam/icebird), npm 2026-11-27): it has grown since the M4 research (0.9.9). It
  now claims v1 to v3 read, v2 and v3 write, REST catalog commits, `icebergAppend`, `icebergDelete` (v3 writes Puffin DVs,
  v2 Parquet position deletes), `icebergRewrite` (v2 only per its README), `icebergExpireSnapshots`, `icebergRewriteManifests`,
  row lineage on read, scan pruning by manifest partition summaries, data file bounds and Parquet row-group statistics, and a SQL
  layer. Why it is not the committer: (1) its append summary is a fixed set of counters (`src/write/stage.js` lines 192 to 205), no
  caller-supplied properties, so idempotency by `errtraq.batch-id` would need a fork; (2) `icebergAppend` takes records and writes Parquet
  itself with no way to supply the table's column layout choices (statistics off for PII columns, row-group size, `TIMESTAMP_MICROS`
  handling are its decisions); (3) README: "experimental write support"; v3 rewrite is not offered (`icebergRewrite` compacts
  "(v2 tables)"); (4) no published evidence of cross-engine validity of its v3 output (DuckDB, Spark); (5) its `stage` functions are
  internal subpaths (`icebird/src/*.js` is exported, but unstable). It is valuable as (a) a reference implementation to port from,
  (b) an independent oracle in tests (host-only dev dependency: write with the Errtraq committer, read with icebird, and the
  reverse), and (c) a stage-and-commit design that splits `icebergStageDeletionVector`, `icebergStageRewrite` and the commit,
  which is the same seam Errtraq needs. MIT: porting code is allowed with the notice kept. **Option B** (owner may prefer): vendor
  the needed icebird modules into `archive-iceberg` as source (MIT notice), patch the summary, and track upstream; it saves perhaps
  1,000 lines but takes on unreviewed code with 0.x churn. Not chosen, offered.
- **Puffin and roaring**: hand-written. A deletion vector Puffin file is: magic `PFA1`, one or more blobs, a JSON footer, footer
  size, flags, magic; the `deletion-vector-v1` blob is `length (4, BE) | D1 D3 39 64 | 8-byte LE count of 32-bit bitmaps, then per key
  (4 bytes LE) a portable 32-bit roaring bitmap | CRC-32 (4, BE) over magic plus vector` ([Puffin spec](https://iceberg.apache.org/puffin-spec/),
  main, 2026-11-28; the blob must set `referenced-data-file` and `cardinality`, omit `compression-codec`, and use `snapshot-id` and
  `sequence-number` of -1). The writer needs only the array container (cardinality at most 4096 per 65,536 window) and the bitmap
  container; the reader must also decode run containers (cookies 12346 and 12347), because a DV written by DuckDB, Spark or the
  catalog may contain them. About 150 lines for roaring and 150 for Puffin, with icebird's `src/puffin/roaring.js` (176 lines) as
  reference. `roaring-wasm` 1.1.0 (Apache-2.0, 687 KB, last release 2024-10-08, built for Node and browsers, 64-bit support
  UNVERIFIED) and the native `roaring` are not usable in Workers. CRC-32 is a 20-line table implementation.

### 3.4 What of the existing `archive-iceberg` code is reusable

Everything in `src/catalog/` is Workers-clean (it imports only `@moriyoshi/errtraq-aws-signing`, no `node:`; the main entry and `./catalog`
never import DuckDB, per the comment in `runtime.ts`): `IcebergRestCatalog` (config with prefix and override handling, create
namespace and table, load table with access delegation, commit with 409 mapped to `CatalogCommitConflictError` and 5xx to
`CatalogCommitStateUnknownError`), `RequestAuthenticator` (bearer, oauth2, sigv4; bearer is what R2 Data Catalog needs), JSON handling that
keeps 64-bit ids exact (`json.ts`, `LongId`), the zod `catalogConfigSchema` and `stack.ts` descriptors. Gaps to fill: `TableUpdate`
today only models `set-properties`, `remove-snapshots` and `set-snapshot-ref`; the committer needs `add-snapshot`, `upgrade-format-version`
and the table-creation fields (schema, spec, sort order) as typed values, plus the `assert-ref-snapshot-id`-based commit loop with retry
(the DuckDB engine does its retry inside DuckDB via `recovery.ts`; that logic is engine-specific and the native store needs its own,
small, loop). The portable parts of the DuckDB store are `archiveRow`/`summarizeBatch`/`DEFAULT_BATCH_LIMITS` (core), the catalog
client, config parsing and the contract; the SQL, session, credential-secret and DuckDB recovery code are not reusable. The native
store is a second `ArchiveStore` implementation under a new subpath (for example `@moriyoshi/errtraq-archive-iceberg/native`), exporting
`create` that takes a `BlobStore` and the catalog config, so the package keeps the `manifest, create, infra` triple.

## 4. Reading for federated queries without DuckDB

### 4.1 What the port needs

`query(EventQuery)` with project, optional issue and time bounds, order asc or desc, exclusive keyset `after`, and `limit`; `getEvent`
with an optional `receivedAt` hint; `batchEventIds`; `hasBatch`. Ordering is `(receivedAt, eventId)` in both directions, identical
to `EventRepo.listByIssue`, and `hasMore` must be exact (the contract has cases for equal `receivedAt`, empty final page, and the
batch id probe scoped by day range). The federation layer in core (`EventQueryService`) owns the watermark and the gapless
cursor; the archive store only has to be a correct keyset-ordered source at a consistent snapshot.

### 4.2 Design: plan on metadata, read narrow, merge

1. `loadTable` once per query (the catalog is the consistency point: metadata is current, so a committed batch is visible
   immediately, which the watermark argument needs). Cache parsed manifest lists and manifests by immutable path in the isolate
   (bounded LRU, a few MB).
2. Manifest-list pruning by partition summary (day range from `from`/`to`, or from the keyset cursor, or the `hintTs` of `getEvent`).
3. Manifest pruning, then data-file pruning from entry bounds: `project_id`, `issue_id`, `received_at` lower and upper bounds. Because
   files are single-project and sorted by `project_id, issue_id, received_at`, bounds prune well; **caveat: bounds on string
   columns are truncated to 16 bytes**, so ids longer than 16 bytes prune by prefix only (still correct, weaker). Measure the real id lengths in
   M6k and, if it matters, store bounds untruncated for those two columns (the metrics mode is a writer choice).
4. Row-group pruning from Parquet footer statistics (`hyparquet` `parquetMetadataAsync` over a range-reading `AsyncBuffer` on the
   `BlobStore`), so a file costs one footer read (the last 64 KB, then one more if needed) plus only the surviving row groups.
5. Read only the key columns (`project_id`, `issue_id`, `event_id`, `received_at`) of surviving row groups; apply the filter and the
   keyset; apply **deletion vectors** (below); keep per-file top `limit + 1` by the ordering; merge across files; then fetch the
   `event` column for the chosen rows (reading the containing pages; with a 16 MiB file this is cheap). Only the final page's
   `event` JSON is ever decoded, and the JSON, not the promoted columns, stays the source of truth on read (as DuckDB path does).
6. `batchEventIds`: find the snapshot with `errtraq.batch-id`, then the manifest entries it added (entries whose `snapshot_id`
   equals it, `ADDED`), read only `project_id` and `event_id` columns. `hasBatch`: the summary probe alone, falling back to a pruned
   `archive_batch` column probe over the day partitions when the snapshot has been expired (the column stays in the schema for
   exactly this and for DuckDB interop).
7. Applying DVs: from the data file's delete-manifest entry (same `referenced_data_file`, data sequence number rule of the spec,
   lines 1406 to 1417), read the Puffin blob range `[content_offset, +content_size_in_bytes)` (verify the length, magic and CRC),
   decode roaring, and drop rows whose file position is set. Position is the row ordinal in the file, which the reader tracks as
   it walks row groups in order (`hyparquet` returns row groups with their offsets; use `rowStart`). Must also honor v2-style position
   delete Parquet files if the `rowDelete: "position-delete"` fallback is ever used.

Query cost is bounded by the pruning; for an `issue_id` query over a long history the cost is files overlapping the issue, each a
footer read plus a column read. Subrequest accounting for R2 binding reads is UNVERIFIED (documentation fetched did not say whether
binding calls count); 10,000 per invocation leaves room either way for a page of 100 events. The `api` role's CPU default of 30 s is
ample; memory is the constraint (decode one row group at a time, never a whole file), and the same 128 MB isolate serves concurrent requests.

Estimated hand-written scope: planner (manifest and file pruning) about 400 lines, row reader with DV and keyset merge about 500
lines, around the two libraries. Roughly the surface icebird implements in `prune.js` (733 lines) and `read.js` (1,310 lines, general).

### 4.3 Could R2 SQL (Basin SQL) serve reads

Reasons it is not acceptable as the correctness path, from its own documentation (limitations page, 2026-10-21) and the M4 research:
read-only (fine for reads), but (1) freshness is undocumented, and the federation correctness argument needs a read that sees every batch
whose watermark has been advanced (the active store rows are deleted right after MARK; a stale read produces permanent gaps for
that page sequence); (2) it cannot be pinned to a snapshot id or a metadata location, so a page sequence cannot be consistent across
a concurrent commit or erasure; (3) deletion vector application is undocumented, so masked rows may reappear (a privacy defect, not just
a bug); (4) `LIMIT` ceiling, timeouts and "budget-gated" rejections are query-shaped surprises (M4 recorded a 10,000-row limit,
UNVERIFIED in the current page, which does not state one), against a port that promises exact `hasMore` and exact keyset order;
(5) it is HTTP with an API token and per-query billing, not a binding. It could serve as an **optional operator-facing exploration or
analytics feature** (not part of `ArchiveStore`), and as a cross-check in the owner-run probe (does it see the committed snapshot,
does it hide DV rows). Verdict for the port: no.

## 5. Erasure

### 5.1 `deleteWhere`: finding positions and writing DVs

Per ARCHITECTURE the archive step is: one snapshot that adds DVs, `errtraq.erasure-id` in the summary, a file list returned. In the
Worker:

1. Find matching rows. The selector is reduced user fields (`user_id`, `user_email`, `user_ip`, `user_name` promoted columns).
   Those columns are not in the table sort order, so min/max pruning does nothing; without an index a scan reads those four
   columns of every file of the project (project is pruned by bounds). That is bounded by archive size, can be large, and must run
   as resumable steps (below). **With the planned `SubjectIndex` (M4k) the scan shrinks to the (issue, day) windows it returns**;
   the index is the intended answer, and this document assumes it. If M4k is not delivered, M6l carries an explicit full-column
   scan path, bounded per invocation (a cursor over files stored in the ledger's blob key).
2. For each affected data file, compute the set of positions (row ordinals) and **merge with the file's existing DV** (decode, union,
   re-encode): the spec allows at most one DV per data file per snapshot and requires the new DV to contain all prior deletes (spec
   lines 1721 and 1744). Write one Puffin file per file (or several blobs in one file, which the spec allows) under the table's
   `data/` prefix with a unique name, and a delete manifest (`content = 1`, `file_format = puffin`, `referenced_data_file`,
   `content_offset`, `content_size_in_bytes` matching the footer exactly, `record_count` = cardinality).
3. Commit one snapshot with `operation: delete`, the new delete manifest, the previous manifests (a DV for a file replaces its old
   delete entry, so the superseded delete-manifest entry becomes `DELETED`/`EXISTING` per the writer rules; icebird's
   `stage-deletion-vector.js` handles this and is the reference), and `errtraq.erasure-id` plus `errtraq.project-id`.
4. Return `{ snapshotId, rowsDeleted, files }` where `files` are the touched data file paths (the ledger stores them in a blob key,
   as ARCHITECTURE says).

Idempotent on `erasure-id`: the summary probe finds an existing snapshot with it and returns that result; re-running after it commits
matches nothing new (the selector no longer finds live rows).

### 5.2 `hardErase`: rewrite, not rely on maintenance

DuckDB 2.0 refuses `iceberg_rewrite_data_files` on v3 (M4d spike). The native committer can do the one thing ARCHITECTURE lists as
"copy-forward the affected partitions" because files are small single-project batches:

1. For each touched data file: read it fully (small), drop the rows the DV marks, write a new Parquet file with the same schema,
   the same sort order, new unique name, **carrying `_row_id` and `_last_updated_sequence_number` columns** for kept rows (section 3.1).
   If the file becomes empty, write nothing.
2. Commit a `replace` snapshot: old file `DELETED` in a new manifest, new file `ADDED`, the DV entry for the old file removed from
   the delete manifest (its referenced file no longer exists live), summary `errtraq.erasure-id`.
3. After the retained snapshots no longer reference the old file (section 5.3), delete the old data file, the Puffin file and any
   manifests and manifest lists that only older snapshots referenced.

Bytes of one file are touched once, the work is proportional to the number of touched files, each step is one bounded invocation.
This is a native rewrite on v3 and avoids needing the catalog's maintenance to understand DVs at all. It requires nothing from R2
Data Catalog beyond the commit. Alternative if the owner prefers (decision, not made here): keep v2 position-delete files and let
compaction apply them, which depends on the unverified compaction behavior and contradicts D3 (v3 from the start).

### 5.3 `expireSnapshots`

`remove-snapshots` commit for snapshots older than the cutoff (keeping the current one, and a floor of 1), then physical deletion of every
object under the table location that no remaining snapshot references: the set difference of "files reachable from retained
snapshots' manifest lists" and "objects listed under `data/` and `metadata/`". This is the "remove orphan files" operation done by
Errtraq on its own table. Cloudflare's guidance warns against manual deletes because they can corrupt the catalog; deleting objects
that no retained snapshot, and no metadata-log entry the catalog still serves, references is the supported shape (`expire_snapshots`
and `remove_orphan_files` do the same), but **the probe must confirm** the catalog does not hold other references (for example its own
compaction work-in-progress files named `compacted-*`). Safety rules: only delete keys older than a minimum age (the lease timeout
plus margin) so in-flight, not-yet-committed files are never removed; never delete under a path that is not `data/` or `metadata/`
of the events table; list through the `BlobStore` with cursor continuation across invocations. If Cloudflare's own snapshot
expiration is enabled it may race harmlessly (both remove the same unreferenced files; a missing file is not an error).

### 5.4 The delete-mode capability

`capabilities.rowDelete` is `deletion-vector` when the table is v3 and the catalog accepted the v3 upgrade, `position-delete` for a v2
table (Parquet position delete files; icebird shows the stage code, about 360 lines), never silently chosen at runtime: it is derived
from the loaded table's `format-version`, as the DuckDB store does (`rowDeleteModeFor`). If the owner-run probe shows R2 Data Catalog
rejects v3, the choice between "v2 position deletes plus native rewrite" and "defer" is the owner's. Nothing is decided here.

### 5.5 Proving a raw byte scan finds nothing

ARCHITECTURE's check (c) in "Erasure (M4)" asks that after `hardErase` and expiry no object holds the subject's email. The proof
helper (to be built once, in `packages/testing`, reused by both archive stores): list **every object under the table location**
(`BlobStore.list` on the warehouse prefix: data, delete, metadata, manifests, manifest lists, table metadata JSON files), and for each
object (1) search the raw bytes for the UTF-8 value, and (2) additionally decode Parquet and Avro content, because Snappy-compressed
column pages do not contain the cleartext, so a raw grep on compressed pages proves little (M4l already notes "verification helper that
decodes Parquet (not byte grep)"). Also scan the metadata that can carry PII outside the data files:

- **Manifest bounds and Parquet statistics hold values.** An Iceberg manifest entry's `lower_bounds` and `upper_bounds` and the Parquet
  footer's column statistics contain the first 16 bytes of min and max strings. For `user_email`, `user_id`, `user_name` and `user_ip`
  that is PII, and it survives in old manifests and old Parquet footers until those objects are deleted. **Design rule: write no
  bounds and no Parquet statistics for the PII columns and for `event`** (`statistics: false` per column in `hyparquet-writer`,
  bounds omitted for those field ids, or Iceberg's `write.metadata.metrics.column.<name> = none`). They are never used for pruning
  anyway (not in the sort order), so nothing is lost. Never put identifiers, emails or selectors in snapshot summary properties:
  summaries and table metadata JSON persist in the metadata log; use salted hashes or opaque ids only (`errtraq.erasure-id`).
- The table metadata JSON files (`metadata/*.metadata.json`) list all snapshots with summaries; expiring snapshots rewrites it and
  old versions are deleted with the orphan sweep (`write.metadata.delete-after-commit.enabled` may also be set).

The end-to-end timing is bounded by Errtraq's own snapshot expiry (configured `snapshotExpiryDays`) plus one maintenance tick, not by
Cloudflare's 30-day default, as long as the committer does the deletion itself.

### 5.6 What R2 Data Catalog's maintenance does to erasure (summary)

Compaction on the table may undo or defeat masking and is the main risk (section 1.4): keep it off until the probe says otherwise.
Catalog expiration is a backstop, not the mechanism. The catalog never removes orphans. Cloudflare's own deletion of objects is
immediate at the R2 layer once `DELETE` runs (the R2 docs say files are "marked for cleanup" for the catalog case, which is the same
reference-tracking caveat), so the proof helper must be run after the sweep, not after the commit.

## 6. Crash safety on bounded Worker invocations

### 6.1 Mapping

ARCHITECTURE's batch state machine has **five** steps after the lease (SCAN, COMMIT, MARK, DELETE, CLEAR); the brief says six, which
likely counts lease acquisition. Mapping onto Workers, with the lease and watermark CAS the D1 store provides (`MetaRepo` with
compare-and-set on `version`, M6b2/M6c):

| Step | Worker work and CPU/memory | Crash recovery (unchanged state machine) |
| --- | --- | --- |
| lease | CAS on `ArchiveState` (D1 batch), renewed by every CAS. Lease 2x invocation timeout. | A takeover resumes from `batch.state`. |
| SCAN | `events.scanOlderThan(limit)`, re-inline overflow blobs (R2 reads). One page of at most the Workers batch bound. | Nothing durable, rescan. |
| COMMIT | CAS `committing`; build rows; write Parquet and manifests to R2; REST commit with `errtraq.batch-id`. About 1 to 3 s CPU for a 16 MiB batch (estimate). | `hasBatch`; if absent, clear `batch` and rescan. |
| MARK | CAS `committed`, advance `archivedThrough`. | covered by `hasBatch`. |
| DELETE | `batchEventIds` (metadata plus two columns), `events.deleteBatch` in D1-sized chunks (at most 100 bound params), overflow blob deletes. | rerun, idempotent. |
| CLEAR | CAS `batch = undefined`, `seq += 1`. | as is. |

Queue-driven continuation is what ARCHITECTURE specifies already: the worker stops starting new batches at 60% of the invocation
budget, releases the lease by CAS, and enqueues `archive.project {projectId, continuation: true}` keyed `archive-continue/<projectId>/<seq>`.
On Workers the budget variable is **CPU time**, which the Worker cannot read cheaply; use a conservative count of batches per
invocation (default 1, configurable) and wall-clock as the proxy. Cloudflare Queues redelivery gives at-least-once, which the
state machine already tolerates. Cron-driven planning is the existing `archive-planner` job.

Erasure and housekeeping steps (DV commit, rewrite per file, expiry sweep) are each resumable by the same pattern: one unit of work per
message, state in the ledger entry in `MetaRepo`, idempotence by `errtraq.erasure-id` and unique object keys.

### 6.2 Commit outcomes

- 409 (`CatalogCommitConflictError`): other projects' workers and Cloudflare compaction commit to the same table; the commit is
  retried against fresh metadata. The data files and the new data manifest stay valid; only the manifest list (parent link,
  sequence number, `first_row_id` running sum, `first-row-id` of the snapshot) is rewritten, which the spec says is the retry path
  (sequence numbers are inherited, so "to change a sequence number for a retry, only the snapshot root file must be rewritten").
  Before every retry, reload and re-check for a snapshot carrying `errtraq.batch-id`: if present, the earlier attempt actually
  committed, return it. Bounded attempts with jitter, the existing `maxAttempts` and delays config shape applies.
- 5xx or timeout (`CatalogCommitStateUnknownError`): do not blindly retry; reload the table and probe the summary, then decide.
- Concurrent identical `append` calls (the contract case): the second fails the requirement, reloads, finds the first's batch id
  in the summary and returns its result (`{ snapshotId, rowCount }` stored in the summary as `errtraq.row-count`).
- **Stale holder** (the lease expired, a late append arrives): same as above, first commit wins, per ARCHITECTURE.

### 6.3 Object naming and orphans (a correctness point, not housekeeping)

Rebuilding a batch under the same `batchId` after "COMMIT did not happen" can produce **different rows** (late events landed in the
scanned range). If file names were derived from `batchId`, a retry could overwrite an object that a stale holder's later-landing
commit already references: the table would then point at a file whose content is not what its manifest says. Therefore every
object name (data file, manifest, manifest list, Puffin) gets a random nonce (UUIDv4 via `crypto.randomUUID`) per attempt, never
reused. This also avoids R2's 1-write-per-second-per-key limit. The cost is orphans from failed attempts; they are swept by archive
housekeeping under the lease: list `data/` and `metadata/` objects older than a threshold (lease timeout plus margin), compare with
the files reachable from all snapshots in the loaded metadata plus the metadata log, delete the rest. The catalog never does this
(section 1.4), so the sweep is a required part of M6k, not optional.

Update 2026-12-15 (intent records, option B of `ARCHIVE_SWEEP_BOUND_DESIGN.md`): the listing sweep above is no longer the per-tick
path, because its cost (every object listed, every manifest read) grows with the table. Each write path (append, deletion-vector
commit, physical erasure) now puts an intent record under `<table location>/errtraq/intents/<op>/<seq>.json` before it uploads the
objects it names, and the per-tick sweep lists only that prefix and decides from the loaded metadata whether a snapshot names the
operation's manifest list (committed: delete the losing attempts' files; not committed: delete all). Operations past the retention
window minus a margin, or whose witness an expiry may have removed (one immutable marker per expiry under `errtraq/intent-state/expiries/`, the effective cutoff being the maximum of their names), or whose record
is unreadable, are left alone and reported. The listing sweep above runs at most once a day (`errtraq/intent-state/full-sweep.json`)
as the backstop and skips the files of live intents. See `native/intents.ts` and `native/sweep.ts`.

## 7. Local verification

### 7.1 What stands in for what

| Production | Local stand-in | Fidelity |
| --- | --- | --- |
| R2 Data Catalog REST | Lakekeeper v0.15.1 with Postgres (existing `docker/archive/compose.yaml`, `pnpm archive:smoke`) | Real Iceberg REST server with `assert-ref-snapshot-id` conflicts; no vended-credential parity (the warehouse uses static creds, `sts-enabled false`); no R2-specific URI, auth or maintenance behavior. |
| R2 bucket | Two lanes: Miniflare R2 (the Worker-side binding path) and winterbaume S3 (path-style, existing) | Miniflare R2 verifies the binding code path but is only visible to workerd; winterbaume is visible to DuckDB. |
| Maintenance (compaction, expiry) | Lakekeeper open-source image has **no** maintenance queues (M4d answer 4), so Errtraq's own expiry and sweep are what run locally | R2's catalog maintenance is not modeled; probed only in the owner run. |
| Worker runtime | Miniflare 4 (`4.20260730.0`, workerd `1.20260730.1`, already pinned) running a test Worker bundle, pattern from `scripts/d1-proof` and `scripts/workers-smoke.mjs` | Real workerd CPU and memory semantics; limits are only partially enforced locally, so memory is measured, not trusted. |

### 7.2 Two lanes

- **Lane S3 (interoperability and the crash matrix).** The committer's `BlobStore` is `blob-s3` against winterbaume (the same warehouse
  Lakekeeper writes its metadata to), the catalog is Lakekeeper, the host DuckDB engine reads and writes the same table. The committer
  runs inside workerd (Miniflare) for realism but could also run in Node for speed.
- **Lane R2 (binding path).** The `BlobStore` is `blob-r2-binding` over Miniflare R2; Lakekeeper still stores *its* metadata in
  winterbaume, while the Worker's data and manifests live in Miniflare R2. DuckDB cannot read Miniflare R2, so this lane verifies the
  binding code path, the committer's own reader, and the contract; it is not an interop lane. This is a limitation to state, not hide.
  Because both lanes use the same code through `BlobStore`, a shared `blobStoreContract` pass (M6f) is the guarantee that lane S3's
  results transfer. The Worker needs the host's Lakekeeper port; the current compose publishes no ports (only the internal network),
  so the harness either adds `ports` for Lakekeeper (8181) and winterbaume (5555) in a Workers-specific compose override, or runs the
  Miniflare test inside the runner container (node image; workerd for linux glibc ships as an npm package, UNVERIFIED for this image).

### 7.3 Contract and matrix in workerd

- `archiveStoreContract` runs against the native store through a thin test Worker exposing RPC-style calls, or (preferred, cheaper)
  runs in Node with the native store and a `BlobStore` over Miniflare, and a smaller workerd-resident suite covers bundling, limits,
  memory and the binding. The contract-first rule applies: new port behavior (summary-based `hasBatch` with the snapshot-expired
  fallback, `errtraq.erasure-id` idempotence) is added to `archiveStoreContract` and the DuckDB store keeps passing it.
- The M4b fault matrix (`packages/testing/src/archival.ts`, `faults.ts`, `duckdb/fault-matrix.opt-in.test.ts`) wraps `ArchiveStore`
  with injected failures at COMMIT and MARK; it runs unchanged against the native store. New injection points specific to a native
  committer: crash after data files written but before manifest, after manifest list but before commit, after commit but before the
  response (unknown outcome), 409 during retry. The matrix must also run the stale-holder and concurrent-append cases.
- The erasure matrix does not exist yet (section 0, point 3); once M4j/M4l land it is engine-agnostic and runs here too, with the
  capability-aware physical-removal assertion decoded by the proof helper of section 5.5.

### 7.4 Interoperability checks (both directions, opt-in like `pnpm archive:smoke`)

1. Workers committer writes batches and an erasure; host DuckDB attached to Lakekeeper counts rows, sees the DV effect, reads the
   `tags` map and `timestamptz` correctly, and `iceberg_snapshots`/`iceberg_metadata` accept every manifest.
2. DuckDB writes batches and DVs; the Workers reader returns the same ordered pages and honors the DuckDB DVs (including run-container
   bitmaps).
3. Same table, alternating writers (DuckDB then native then DuckDB), no 409 loops, sequence numbers and `next-row-id` consistent.
4. icebird (host dev dependency, if approved) reads the native output as an independent third reader.
5. A byte-exactness golden test for each Avro file and Puffin blob (decoded by DuckDB `read_avro`, by icebird, and by the native reader).

### 7.5 The owner-run probe against a real account (not an agent task)

A script under `scripts/` (not part of `pnpm test`) that an owner runs once with a scoped token and a throwaway bucket, recording
results in JOURNAL: create a v3 table through REST; commit an append whose data files were written by a Worker through the binding;
read it back with DuckDB attached to the catalog and with Basin SQL; commit a DV and check both readers hide the rows; enable
compaction on the table and check DV handling; set expiration to the minimum value the API accepts and measure when a rewritten
file's predecessor disappears; record the URI forms the catalog returns, and 409 behavior under a forced stale `assert-ref-snapshot-id`.
Without this probe M6 cannot honestly claim a working R2 Data Catalog `ArchiveStore`.

## 8. Feasibility verdict and refined slices

### 8.1 Verdict

Feasible within M6 for append, tagged idempotency, the pruned read path, DV masking and a native v3 hard erase, **conditional on the
owner-run probe (7.5)** for the R2-specific behavior and on the M4 erasure prerequisites (8.3). If the probe shows a failure, the parts
that could fail and the alternatives, none chosen here:

- Catalog rejects v3 or DV-bearing commits: v2 table with Parquet position deletes plus native rewrite, or defer the Workers archive
  (the plan's earlier recommendation), or a separately hosted DuckDB runtime (against the owner's decision 1).
- Catalog rejects externally written files (must be written through vended credentials with some catalog-controlled path): switch
  `BlobStore` to `blob-s3` with vended credentials (the design already allows it).
- Catalog compaction cannot be kept off or mishandles DVs: erase must then not rely on DVs and run as copy-on-write rewrite (a
  `copy-on-write` capability value exists in the port).

### 8.2 Refined slices

M6k (committer, `ArchiveStore`, reads) and M6l (erasure, crash matrix), each gated by `pnpm typecheck`, `pnpm lint`, focused tests, and
the named opt-in lanes. Every slice keeps the contract-first rule.

| Slice | Scope | Gate | Dependencies |
| --- | --- | --- | --- |
| M6k0 | Owner-run probe script and its runbook (7.5); records answers to the unknowns in 1.5. No library code. Can run in parallel with M6k1 to M6k3. | Probe run by the owner, JOURNAL entry, plan updated with the answers. | Owner, a scoped token, a throwaway bucket. |
| M6k1 | Pure codecs in `archive-iceberg/src/native/`: Avro writer and reader for the manifest, manifest list and partition struct; Puffin and roaring (read all container kinds, write array and bitmap); CRC-32; golden vectors. | Unit tests; byte-for-byte vs icebird (dev oracle, host only) and vs DuckDB `read_avro` (opt-in); workerd bundle check; no `node:` import (`scripts/check-layering.mjs`). | Owner approval of any new dependency (none needed for this slice). |
| M6k2 | Iceberg metadata builder: schema and spec from loaded metadata (by name), manifest entries with bounds, manifest list with `first_row_id`, snapshot with custom summary, REST `add-snapshot` and `set-snapshot-ref` types in the catalog client, the 409 retry loop with the batch-id re-probe, table creation with explicit field ids. | Unit tests against a fake REST server; opt-in Lakekeeper test (extends `lakekeeper.opt-in.test.ts`); host DuckDB reads a table appended by the builder; sequence and row-id numbering vectors from the spec examples. | M6k1. |
| M6k3 | Parquet writer for the archive schema (`hyparquet-writer`), batch bound for Workers, `BlobStore`-based object IO, `append`, `hasBatch`, `batchEventIds`; nonce object names; orphan sweep under the lease. | `archiveStoreContract` (append, batch, retention cases) in Node over Miniflare R2 and winterbaume; host DuckDB reads the Workers file (tags map, timestamptz, stats off on PII and `event`); memory and CPU measurement at 8, 16, 32 MiB in workerd recorded in JOURNAL. | M6k2, M6f (`blob-r2-binding`), owner approval of `hyparquet-writer` and `hyparquet`. |
| M6k4 | Read path: manifest and file pruning, row-group pruning, DV application, keyset merge, `query`, `getEvent`, `deleteOlderThan` and `deleteProject` (DV writes land in M6l1; until then they reject with `TODO(M6l)`, like `deleteWhere`). | `archiveStoreContract` read cases and federation tests (`federation.ts`, `api-federation.test.ts`) over the native store; DuckDB-written data readable; pruning is asserted by counting reads (no table scan). | M6k3. |
| M6k5 | Workers platform wiring: store selection and stack descriptor (`archive-iceberg` native variant, `infra` for `cloudflare_r2_data_catalog` and the token secret binding), archive role queue consumer and cron planner on Workers, batch bound option, continuation messages. | `archivalSuite`, `housekeepingSuite`, the M4b fault matrix with the new injection points, in Node plus a workerd run; `pnpm infra:validate`; `pnpm test:workers-smoke`. | M6k4, M6c, M6g. |
| M6l0 | **Prerequisite check**: whether M4j, M4k, M4l (erasure ledger, subject index, store erasure, engine erasure, the matrix) are available. If not, owner decides (8.3). | Written decision. | Owner. |
| M6l1 | `deleteWhere` and the DV writer (merge with existing DV, delete manifest, summary `errtraq.erasure-id`), `deleteOlderThan`/`deleteProject` via DVs, `capabilities.rowDelete` from table format. | Contract erasure cases; host DuckDB honors the DVs; DuckDB-written DVs honored by the native reader; idempotence on repeat. | M6k4, M6l0. |
| M6l2 | `hardErase` (rewrite with lineage columns, `replace` snapshot) and `expireSnapshots` (remove-snapshots plus unreferenced object deletion with the age floor); the raw byte and decode proof helper in `packages/testing`. | Capability-aware physical-removal assertion; the proof helper finds nothing after hardErase and expiry, including manifests and metadata JSON; bounds and stats on PII columns are absent. | M6l1. |
| M6l3 | The M4 crash and erasure matrix against the Workers committer (a to e of Verification "Erasure"), maintenance interaction tests, documentation and runbook; owner-run repeat of the probe with the full flow, results in JOURNAL. | Matrix green in Node and workerd lanes; owner-run real-account run recorded; only then M6 closes the archive requirement. | M6l2, M6k0 answers. |

### 8.3 Dependencies needing the owner

1. **New runtime dependencies in `archive-iceberg`** (Workers-compatible, MIT): `hyparquet-writer` 0.18.1 (247 KB unpacked, about 36 KB
   gzip with hyparquet), `hyparquet` 1.33.2 (308 KB). Reason: only maintained pure-JS Parquet writer and reader with Iceberg field ids
   and row-group statistics; writing both by hand is about 1,500 lines. Caveat: young 0.x packages from one vendor; mitigated by the
   contract tests and the DuckDB interop lane. (`M4_PLAN.md` M4k already names them as candidates for the `SubjectIndex`, so one
   approval serves both; they were removed with M4a and the M4 doc says re-adding needs a Workers bundling check, done here.)
2. **Dev-only, host-only oracle**: `icebird` 0.9.10 (MIT) for cross-checks, optional. Not in any runtime bundle.
3. **Real-account probe** (7.5) and a scoped API token plus a throwaway bucket. Agents cannot do it.
4. **Plan or milestone questions**: (a) whether M6 closure requires M4j to M4l to land first, or M6l builds the engine-agnostic erasure
   pieces; (b) the position on catalog compaction (off until proven) and on turning on Cloudflare's own snapshot expiration; (c) the
   Worker batch bound (16 MiB, 10,000 rows) once measured; (d) the v2 fallback and its trigger if the probe fails; (e) the Cloudflare
   API token scope and where the secret lives (M6 secrets plan).
5. Plan decision 1 stands: no one is asked to defer; the choice in 8.1 only applies if the probe fails.

## 9. Things wrong or underspecified in `ARCHITECTURE.md` and the plan

1. `ARCHITECTURE.md` (ArchiveStore section) says "no mature pure-JS Iceberg writer exists". `icebird` 0.9.10 exists (experimental) and a native committer is
   a viable path on Workers, so the sentence and the "Workers stacks query over HTTP or delegate archive writes" sentence (line 222)
   should be revised after M6l, not before the probe.
2. The product is now "Basin Catalog" (R2 Data Catalog); ARCHITECTURE (the intro, the engine list and the housekeeping bullet on compaction) and `M6_PLAN.md` use the old name and the old
   `r2-data-catalog` URLs. They still resolve; use both names.
3. The archival job table lists five steps, the brief says six; the "Archival job" section never names the count. Clarify.
4. `DEFAULT_BATCH_LIMITS` (50k rows, 128 MiB) is a DuckDB-era default and the whole archival design quotes it ("e.g. 50k rows or 128 MB"); on
   Workers the memory limit is 128 MB per isolate, so the bound is per-platform, not a constant. Make it an explicit stack option
   with a platform default.
5. ARCHITECTURE's "hasBatch can read the snapshot summary property" is correct but incomplete: summaries disappear with snapshot
   expiry, so a fallback probe on `archive_batch` is required for the (rare) late probe. The contract should state the guarantee window.
6. The erasure design says "`archive-erased` ... rewrites just the touched data files ... cheap". That is true only with small
   single-project files, and it omits **row lineage preservation on v3 rewrite** (section 3.1) and the **PII in manifest bounds and Parquet
   statistics** (section 5.5): raw scans can find 16-byte prefixes of emails in old manifests and footers. Add a statement that PII columns
   carry no bounds or statistics.
7. ARCHITECTURE says compaction and snapshot expiry are "automatic on S3 Tables and R2 Data Catalog". For R2 they are opt-in, expiry
   defaults to 30 days with no documented minimum, orphan removal does not exist, and delete-file handling in compaction is undocumented.
8. The plan's M6j row says "R2 emulation"; there is none (Miniflare R2 is object storage only, with no catalog). Lakekeeper is the stand-in.
9. M6 closure says "passes the M4 crash and erasure matrix locally". The erasure matrix and its prerequisites (M4j to M4l) do not exist yet.
   Closure of M6 therefore depends on M4 work the plan does not list as a dependency of M6l.
10. `M6_PLAN.md` says "R2 Data Catalog ... vends storage credentials. Thus a Worker can make authenticated catalog HTTP calls". True, but
    vended credentials are not needed if the Worker writes through the R2 binding; the unresolved part is whether the catalog accepts such files.
11. No documented endpoint list, URI format or v3 statement exists for the product (section 1.2 and 1.3); any plan sentence that treats
    them as known should be marked unverified until M6k0.

## 10. Sources (all fetched 2026-11-28 unless noted)

- Cloudflare Basin Catalog (formerly R2 Data Catalog): [overview](https://developers.cloudflare.com/basin-catalog/) (dateModified 2026-10-01),
  [manage catalogs](https://developers.cloudflare.com/basin-catalog/manage-catalogs/) (2026-10-01),
  [table maintenance](https://developers.cloudflare.com/basin-catalog/table-maintenance/) (2026-10-01),
  [deleting data](https://developers.cloudflare.com/basin-catalog/deleting-data/), [full docs dump](https://developers.cloudflare.com/basin-catalog/llms-full.txt),
  [PyIceberg example](https://developers.cloudflare.com/basin-catalog/config-examples/pyiceberg/),
  [changelog](https://developers.cloudflare.com/changelog/product/basin-catalog/), entries
  [2025-12-18](https://developers.cloudflare.com/changelog/post/2025-12-18-r2-data-catalog-snapshot-expiration/index.md),
  [2026-04-22](https://developers.cloudflare.com/changelog/post/2026-04-22-snapshot-expiration-cleans-data-files/index.md),
  [2026-07-07](https://developers.cloudflare.com/changelog/post/2026-07-06-r2-data-catalog-delete-warnings/),
  [Terraform 2026-04-27](https://developers.cloudflare.com/changelog/post/2026-04-27-terraform-support/).
- [Basin SQL limitations](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) (dateModified 2026-10-21).
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (2026-11-25); [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) (2026-10-30);
  [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) (2026-11-20, as quoted in `M6B_D1_PROOF.md`).
- Apache Iceberg: [table spec](https://iceberg.apache.org/spec/) (raw `format/spec.md` on `main`, latest commit 2026-11-21; sections cited: Row Lineage,
  Snapshot Row IDs, data_file fields 142 to 145, Deletion Vectors, manifest list fields 500 to 520), [Puffin spec](https://iceberg.apache.org/puffin-spec/)
  (`deletion-vector-v1`), [REST catalog spec](https://iceberg.apache.org/rest-catalog-spec/). Local copies under `.agents-workspace/tmp/m6j/`.
- npm registry (2026-11-28): `icebird` 0.9.10 (2026-11-27, MIT), `hyparquet-writer` 0.18.1 (2026-11-26, MIT), `hyparquet` 1.33.2 (2026-11-24, MIT),
  `hyparquet-compressors` 1.1.3 (2026-11-02, MIT), `squirreling` 0.17.10 (2026-11-25, MIT), `hysnappy` 1.1.1 (2026-02-22, MIT), `fzstd` 0.1.1 (2024-03-15, MIT),
  `avsc` 5.7.9 (2025-07-13, MIT), `avro-js` 1.12.2 (2026-08-18, Apache-2.0), `roaring-wasm` 1.1.0 (2024-10-08, Apache-2.0), `parquet-wasm` 0.9.0 (2026-09-25),
  `@dsnp/parquetjs` 1.9.4 (2026-10-04), `parquetjs-lite` 0.8.7 (2022-05-12). Repositories: [hyparam/icebird](https://github.com/hyparam/icebird),
  [hyparam/hyparquet](https://github.com/hyparam/hyparquet), [hyparam/hyparquet-writer](https://github.com/hyparam/hyparquet-writer),
  [duckdb/duckdb-iceberg #1249](https://github.com/duckdb/duckdb-iceberg/issues/1249).
- Repository: `ARCHITECTURE.md` (ArchiveStore, archival job, erasure, engine support), `M6_PLAN.md`, `M4_ICEBERG_SPIKE_RESEARCH.md`,
  `M4D_LOCAL_ARCHIVE_SPIKE.md`, `M4_PLAN.md`, `packages/core/src/ports.ts` and `archive-rows.ts`, `packages/adapters/archive-iceberg/**`,
  `packages/testing/src/contracts.ts`, `archival.ts`, `docker/archive/compose.yaml`.
- Measurements by me: esbuild bundle of `hyparquet` plus `hyparquet-writer` (360 KB for all of `icebird`; 120 KB / 36 KB gzip for the pair;
  `--platform=browser --conditions=workerd,worker,browser`); Node 26.4 write benchmark (script and output in `.agents-workspace/tmp/m6j/scripts/bench.mjs`,
  indicative only).
