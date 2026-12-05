# GCP Archive: lakekeeper-firestore on Cloud Run (D9, M7g)

## Summary

The GCP archive runs Lakekeeper with a Firestore catalog store and a GCS warehouse on Cloud Run, using Errtraq's native Iceberg engine over Lakekeeper's REST catalog. The owner chose this (D9) over the native engine on BigLake, so the prepared BigLake probe was never run. This document records the decision, the catalog module and the Cloud Run `archive` role. The plan is `M7g2 plan` in [M7_PLAN.md](../M7_PLAN.md); GCP platform context is in [GCP_PLAN.md](../GCP_PLAN.md) and [gcp-adapters-and-terraform.md](gcp-adapters-and-terraform.md); the archive engine background is in [iceberg-archive-and-erasure.md](iceberg-archive-and-erasure.md).

## Key Facts

- **D9 (decided):** Lakekeeper on Cloud Run, backed by the owner's `lakekeeper-firestore` (Firestore catalog store, GCS warehouse), deployed by Errtraq's Terraform as a pinned module. The M7g1 BigLake probe is not needed and stays unrun (BigLake REST is v2 GA, v3 Preview, no v3 maintenance).
- Engine: the native engine, not DuckDB (DuckDB `httpfs` reaches `gs://` only through HMAC keys).
- Module `infra/modules/google/lakekeeper-firestore`: pinned image (`:latest` refused), warehouse bucket without versioning or soft delete (so an erasure removes the only copy), catalog ingress `all` gated by `run.invoker` (public members are rejected by validation: the catalog has no access control of its own), a separate `<name>-catalog` Firestore database, warehouse bootstrap by the archive role at first use.
- archive-iceberg gained `gsLocationMapper` (the shipped `s3LocationMapper` cannot read `gs://`), a `google-id-token` catalog auth fed by a `googleIdToken(audience)` binding, and an `archive-iceberg/gcp` export. The archive role uses its own identity for GCS (`sts-enabled: false`).
- The lakekeeper-firestore module's `read` policy also carries `roles/run.invoker` on the catalog (owner decision: core requirement rows have no `invoke` capability and adding one would touch every archive selection).
- Lakekeeper 0.15 answers a duplicate warehouse with 400 `CreateWarehouseStorageProfileOverlap` (not 409) and a repeat bootstrap with `CatalogAlreadyBootstrapped`; `ensureWarehouse` accepts the overlap only for the same warehouse name. A missing warehouse on the config call is 404, which the api role reads as an empty archive.

## Details

- **M7g1 probe (prepared, never run):** `scripts/gcp-archive-probe/` (library, CLI, 38 offline tests) and [M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md](../M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md) drove Errtraq's own code (native engine, catalog client, `blob-gcs`) against the BigLake REST catalog to answer the five questions of M7_PLAN 3.6 (v3 DV commits, OAuth scope, Cloud Run service account tokens, vended credential keys, table-name form). Its safety design: env opt-in, `--disposable`, typed `--confirm <project>/<catalog>`, resource names starting `errtraq-probe-`, manual catalog creation and teardown, a ledger of what it created. An agent was about to run it at the owner's request and stopped before any cloud call when D9 was decided.
- Open items listed when D9 was decided (all resolved by M7g2a/b): the `gs://` mapper, GCS credentials, ID-token auth to the private catalog, warehouse bootstrap, Firestore indexes.
- M7g2a defaults (owner may overturn): the archive role's own identity for GCS, separate catalog Firestore database, bootstrap by the archive role.
- **M7g2b Cloud Run archive role:** the archive service's 100 s timeout is forced by Pub/Sub's 600 s ack-deadline cap over the six-timeouts rule; fine for now but must be measured on a real project (TODO). Spreading `ARCHIVE_ROLE_DEFAULTS` into the Cloud Run manifest pulled the platform manifest into the ingest bundle, so `archiveRoleSettings` uses literals pinned by a test.
- Worked in a separate git worktree (another session had in-flight files in the main checkout), rebased onto main and fast-forwarded; gate, `infra:validate` and mutations ran on the rebased tree. 24 `lkfs-*` mutations (module) and 22 (role) live in `scripts/infra-mutations.json` (at that HEAD `infra-mutate.mjs` read only that file) and were all detected.

## Files

- `infra/modules/google/lakekeeper-firestore/`, `infra/modules/google/gcs`.
- `packages/adapters/archive-iceberg/` (`gsLocationMapper`, `google-id-token` auth, `gcp` export; `tsconfig.tests.json` path for the `archive-iceberg/gcp` export is required by `pnpm lint` check-exports).
- `packages/platforms/` Cloud Run manifest (`archiveRoleSettings`).
- `scripts/gcp-archive-probe/` (unrun), `scripts/infra-mutations.json`.

## Test Coverage

- Default gate: 38 offline probe tests, module and role contract tests, 24 + 22 mutations, `pnpm infra:validate`.
- Local lane: Lakekeeper + winterbaume (store, lakekeeper, crash and erasure matrices; 112 tests) ran; `test:gcp-emulated` did not run (images not installed). Real-account GCP archive behaviour is not yet measured.

## Pitfalls

- Pitfall (superseded): earlier plans waited on the BigLake probe (v3 DV commits unknown); D9 removed that dependency. Do not run the probe to answer D9.
- Missing `tsconfig.tests.json` path for a new package export breaks `pnpm lint` (check-exports) without breaking tests; M7g2b once did exactly that.
- Spreading platform defaults across bundle boundaries can pull the platform manifest into the ingest bundle.
- Never write to `TODO.md` with a script that opens it for writing in the same expression that reads it: a failed assertion left the working copy empty and destroyed another session's uncommitted edit (restored from HEAD and replayed from that session's transcript). Read everything first, check, then write.

Sources: 2026-11-29 — M7g1: GCP archive probe prepared (not run); 2026-11-30 — D9 decided: lakekeeper-firestore on Cloud Run for the GCP archive; 2026-12-01 — M7g2a: the lakekeeper-firestore catalog module and GCS support in archive-iceberg; 2026-12-01 — M7g2b: the Cloud Run archive role.
