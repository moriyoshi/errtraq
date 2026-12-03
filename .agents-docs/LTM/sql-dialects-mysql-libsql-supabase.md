# SQL dialects: MySQL, libSQL, Supabase recipe, mysql2 bundling

## Summary

`store-sql` serves SQLite, Postgres, MySQL (M7f), D1 and libSQL (M7i); Supabase (M7h) needs no adapter, only an issuer preset, a pooler guard and an example stack. This document keeps the dialect decisions with their reasons. Context: [alerts-m7.md](alerts-m7.md) (same milestone), [../M7_PLAN.md](../M7_PLAN.md), [../../ARCHITECTURE.md](../../ARCHITECTURE.md); Postgres role specifics are in [../PER_ROLE_DB_USERS.md](../PER_ROLE_DB_USERS.md).

## Key Facts

- `store-sql/mysql` uses `mysql2` 3.24.6 (exact) and passes 128 tests on each of MySQL 8.4 and `lts` via `pnpm test:mysql` (images pinned by digest).
- libSQL reuses the D1 store: `createLibsqlStore` is `createD1Store(libsqlBinding(client))`; 119 of 119 pass against `sqld` (pinned by digest) via `pnpm test:libsql`; the offline suite uses a `file:` database.
- Supabase: no adapter. A `supabase` issuer preset, a transaction-pooler guard (port 6543 on a Supabase host, checked at store creation in `postgres.ts` because the URL is a secret stack validation cannot see) and `stacks/supabase.ts`.
- mysql2 bundles load because of the existing `createRequire` banner in `build.ts`; two tests prove it for Lambda and Cloud Run bundles and fail if the banner's `require` is removed.

## Details

### MySQL dialect decisions

- Keys are `varbinary(255)`: the shared rule bounds indexed text at 255 UTF-8 bytes, so comparison is byte-wise with no PAD SPACE (`utf8mb4_bin` pads), and an over-long value fails under `STRICT_ALL_TABLES`. mysql2 decodes binary columns as latin1, so a `typeCast` reads them back as UTF-8 (the byte-order contract case caught this). Documents are `longtext` `utf8mb4_0900_bin` (`text` stops at 64 KB and the issue update compares `data` for equality).
- `CLIENT_FOUND_ROWS` is pinned on every pool so `didUpdate` counts matched rows (tested both ways); the same flag makes `ON DUPLICATE KEY UPDATE` report 1 for both a fresh row and an unchanged duplicate.
- `insertIfAbsent` is a plain `INSERT` treating only a `<table>.PRIMARY` duplicate as present (`INSERT IGNORE` would turn data-too-long into warnings). `upsert` is `UPDATE` then `INSERT` because `ON DUPLICATE KEY UPDATE` updates whichever unique key matched. A natural-key clash stays a `ConflictError`, as on Postgres.
- Transaction locks are `FOR UPDATE` on one of 1024 pre-created `errtraq_locks` rows (`GET_LOCK` rejected: session-scoped, outlives the commit). The migration lock is `GET_LOCK` on one dedicated connection, named from a hash with the database name because locks are server-wide; a transaction cannot span DDL (implicit commit); migration steps are idempotent. Sessions run `READ COMMITTED`.
- `CREATE INDEX` and `DROP INDEX` have no `IF [NOT] EXISTS`, so the dialect checks `information_schema.statistics`. New optional hooks `dropIndex`, `incrementCounters`, `withMigrationLock` leave SQLite and Postgres unchanged (postgres lane 67 of 67).
- EXPLAIN fixture: with 200 rows per project, 8.4 legitimately chose an index plus a filesort, so the fixture is skewed to test the indexes rather than the cost model.

### Supabase recipe

- Preset `supabase`: `projectRef`, a fixed key set URL, ES256 and RS256 only, an audience required, HS256 refused with an actionable error. The `aud` of Supabase user tokens is undocumented, so the operator chooses it. The key set endpoint serves keys only for projects on asymmetric signing keys.
- `s3Blob` assumes an AWS bucket module, so the example uses a stack-local external `infra` descriptor; later, `existingS3Blob` (blob-s3's first-class selection for an existing S3-compatible bucket: `provider: "local"`, `existing: {}`, secret-binding authorization; the key pair is all by identifier or all by value, never mixed) and two `SUPABASE_STORAGE_*` variables naming the secrets replace the direct `AWS_*` reads.
- The plan's claim of "session advisory locks" was wrong: the Postgres store uses `pg_advisory_xact_lock`. Prepared statements remain the only documented reason to refuse 6543; whether the store really breaks there is untested. Not run: `supabase start` and any live project. The plan's decision that the 6543 pooler forbids advisory locks and prepared statements is the origin of the guard.

### libSQL

- `D1Binding` already was the executor interface, so `libsqlBinding(client)` adapts `client.execute`, `client.batch(stmts, "write")` and `executeMultiple`; triggers, `RAISE(ABORT)` guards and scratch tables carry over, and rollback is proven over HTTP. Limits stay at D1's (100 parameters, 1.9 MB row budget).
- The runtime imports `@libsql/client/http` because `/web` failed the Workers bundle check; both entries pull in `@libsql/isomorphic-ws`, whose `typeof global` feature check was flagged. The layering bundle check (not the source check) now ignores reads of a global behind a `typeof x !== "undefined"` guard (`allowGuardedGlobals`); `check-layering` also accepts `errtraqWorkersRuntime` as an array.
- `rowsAffected` is 0 for `INSERT ... RETURNING` on local libSQL, where D1 reports the change count. The store does not read it but it is a trap for later code.
- Not done: a workerd run, and `turso dev`.

### mysql2 bundling and binding names

The binding-name constants for blob-s3 live in `bindings.ts` because the runtime must not import `stack.ts`; `runtime-bundles.test.ts` caught the zod that importing it pulled in.

## Files

- `packages/adapters/store-sql` (`mysql`, `postgres.ts`, D1 and libSQL stores), `packages/adapters/blob-s3` (`bindings.ts`, `existingS3Blob`), `packages/cli` build (`build.ts` banner)
- `stacks/supabase.ts`, the `supabase` issuer preset, `check-layering` script

## Test Coverage

- `pnpm test:mysql` (MySQL 8.4 and `lts`, 128 each), `pnpm test:libsql` (119), `pnpm test:postgres` (67 of 67); runtime bundle tests for mysql2 on Lambda and Cloud Run.

## Pitfalls

- mysql2 binary columns decode as latin1 without the `typeCast`.
- Do not use `INSERT IGNORE` or `ON DUPLICATE KEY UPDATE` for insert-if-absent or upsert on MySQL.
- Do not assume `rowsAffected` on libSQL `RETURNING` inserts.
- Do not import `/web` from `@libsql/client` in Workers bundles.
- Earlier belief to avoid: Supabase is blocked by session advisory locks on the 6543 pooler (the store uses transaction-scoped locks).
- Bundling mysql2 into a platform artifact was first listed as unverified; it is verified by the two bundle tests (see Key Facts).

Sources: M7f: MySQL dialect of store-sql; M7h: Supabase recipe; M7i: libSQL store; TODO sweep C: mysql2 bundling and existingS3Blob.
