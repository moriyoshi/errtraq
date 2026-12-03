# HTTP API Surface and Limits

## Summary

Small but load-bearing rules at the HTTP and store boundary: the narrow ingest key-read capability, shared identifier limits enforced for every store, operator token list and revoke, ingest decompression framing, and the WHATWG `URL.host` setter pitfall behind public URLs. Ports are canonical in [../../ARCHITECTURE.md](../../ARCHITECTURE.md); the DynamoDB layout is in [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md).

## Key Facts

- Ingest derives a distinct `key-read` store capability (only `getKey`). The DynamoDB module grants `GetItem` on the table with mandatory `KEY|*` LeadingKeys; API and consumer keep broader read policies. SQLite and Postgres map the capability to their existing authorization.
- Identifier limits live in core `identifier-limits.ts` and are applied by every store through `withIdentifierLimits` (a Proxy from the SQL store factory and the `DynamoStore` / `MemoryActiveStore` constructors). Violations raise `InvalidIdentifierError` (HTTP 400). Reads are not validated.
- Token administration is CLI-only: `errtraq token list|revoke --stack --org [--id] [--force]`. No HTTP endpoint, no new scope, no new Terraform IAM.
- Ingest picks zlib or raw deflate from the first two bytes.
- After setting `url.host` always set `url.port` too.

## Details

### Identifier limits

Port identifiers were unbounded while Postgres indexes `varchar(255)` columns and the composite key `JSON.stringify([projectId, id])`.

| Class | Rule |
|---|---|
| Identifiers (org, project, key, token, issue, event, release, bundle, erasure IDs) | 1-100 characters of `[A-Za-z0-9._:@+=~-]`, starting alphanumeric; never needs JSON escaping, so a two-part key is at most 207 characters |
| Indexed text (slugs, public keys, token hashes, release versions, fingerprints, debug IDs, event user / release / environment values) | at most 255 UTF-8 bytes (bounds Postgres characters and btree row size at once) |

`normalizeEvent` truncates event user, release and environment on code point boundaries: they are client-controlled and a rejection would poison the queue. `vi.spyOn(store, ...)` works on the guarded store through set / defineProperty traps; the byte-order Postgres test uses ASCII ids ("B" before "a") since non-ASCII ids are invalid; Biome needs a `noConstructorReturn` ignore on the two constructors.

### Token list and revoke

Port: `ProjectRepo.listTokens(orgId, cursor?, limit?)` returns `ApiTokenSummary` (no hash) ordered by token ID; `revokeToken(orgId, id, at)` is idempotent, keeps the first `revokedAt`, and returns null for an unknown or other-organization token. `ApiToken` gained optional `label` and `createdAt`; no `lastUsedAt` (it would put a write on the auth path). The CLI uses the same store construction as `errtraq bootstrap` (`openDeployedStack`). Revoking the last active token needs `--force`.

Storage: SQL tokens reuse the unused `scope` column as the organization key (migration 5 backfills it from stored JSON and indexes `(scope, pk)`). DynamoDB tokens are indexed on `GSI7` (`ENTITY|tokens|org`, sort by id); `revokeToken` finds the item through the existing `KEYID|token|id` marker, so pre-index tokens are revocable without an index. DynamoDB cannot enumerate unindexed items without a scan, so legacy tokens are backfilled lazily: `putToken` or revocation rewrites them with the index, and `bootstrapDeployed` rewrites a token lacking `createdAt` on rerun (re-reading first; a narrow race with concurrent revocation remains because `putToken` replaces the whole item). `summarizeApiToken` is exported from `@moriyoshi/errtraq-core/store`, since importing it from the root pulled zod into the DynamoDB runtime bundle (caught by `runtime-bundles.test.ts`). Real AWS run 2 confirmed list, last-token refusal and 401 after revoke.

### Ingest deflate framing

The installed Sentry Node SDK 11.15.0 transport sends gzip above 32 KiB and otherwise uncompressed; it does not settle which deflate framing other SDKs use, and no local Sentry server source established what that server accepts. Ingest therefore accepts both, selected by a two-byte header heuristic; a raw stream whose first two bytes happen to form a valid zlib header cannot be distinguished.

### Public URL and the `host` setter

Assigning `url.host = "errors.example"` (no port) to a WHATWG `URL` keeps the existing port. `publicRequestUrl` in `packages/http/src/public-url.ts` therefore turned `http://127.0.0.1:8787/...` into `https://errors.example:8787/...` for `Link` headers, issue permalinks and the chunk-upload URL whenever the request URL carried a port; the same pattern was in `blob-gcs` `sessionUrl`. Both now set `url.port` from the target after `host`. Standalone serves ingest and API on one listener, so `publicUrl` is passed as `publicApiUrl` too (no second setting).

## Files

- `packages/core/src/identifier-limits.ts`; `packages/adapters/store-*` and `store-dynamodb` constructors.
- `packages/http/src/public-url.ts`; `packages/adapters/blob-gcs` `sessionUrl`.
- `packages/cli` token commands; `infra/modules/aws/dynamodb` (key-read policy).

## Test Coverage

`public-url.test.ts`, `dev-platform.test.ts` ("builds Link headers on publicUrl"), blob-gcs "explicit endpoint" case (the standalone and blob-gcs tests fail without the fix); `runtime-bundles.test.ts`; store contract suites; Postgres suite via `pnpm test:postgres`.

## Pitfalls

- `pnpm test:aws-emulated` can fail on its `dynamodb-conditional-atomicity` gap check ("no longer reproduces") because the emulator race is probabilistic; rerun.
- Do not validate reads: an over-long lookup should just miss.
- Rejecting client-controlled event fields at the store would poison the queue; truncate in `normalizeEvent`.
- Event TTL must respect archive commit and project retention changes; issues never receive TTLs (see [retention-ttl-and-blob-cleanup.md](retention-ttl-and-blob-cleanup.md)).

Sources: Ingest project-key read policy; Shared identifier limits for stores; Deployed API token list and revoke; Ingest deflate framing; The URL `host` setter keeps the old port.
