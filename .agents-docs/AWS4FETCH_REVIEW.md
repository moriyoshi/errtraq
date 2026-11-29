# aws4fetch 1.0.20 review

Date: 2026-11-29. Closes the TODO item "M3h / security: review the pinned `aws4fetch` 1.0.20 signing dependency".

## Scope and method

Scope: the third-party signer `aws4fetch` 1.0.20 as used through `packages/aws-signing` (`packages/aws-signing/src/index.ts`), and that wrapper itself.

Method (offline apart from read-only `gh` reads of the upstream repository):

* Read the installed `node_modules/.pnpm/aws4fetch@1.0.20/node_modules/aws4fetch/dist/aws4fetch.esm.mjs` (292 lines) in full; line numbers below refer to it.
* Compared it with upstream `src/main.js` at tag `v1.0.20` (commit 629b108): after stripping comments and the `export` keywords, the two differ only by the trailing export statement. The published ESM bundle is the upstream source.
* Ran small scratch experiments (kept under `.agents-workspace/tmp/a4f`): the AWS "get-vanilla" test vector, CR/LF in header values, empty region, S3 path with `+` and `%2B`, non-S3 double encoding and query sorting.
* Enumerated every caller (below) to see which features are exercised.

### What errtraq exercises

Only `AwsV4Signer` is used (through `signAwsRequest`). `AwsClient` (its built-in retry loop and `Request` handling) is never used; errtraq has its own `awsRequest` retry layer.

| Feature | Callers |
| --- | --- |
| Header signing, explicit `service` and `region` | `awsRequest` for S3 (`blob-s3`, `archive-iceberg` objects), SQS (`queue-sqs`), DynamoDB (`store-dynamodb`, `kv-dynamodb`), Secrets Manager (`platforms/aws-lambda` secrets and bootstrap vault, `cli` remote bootstrap) |
| Header signing with a caller-supplied `x-amz-content-sha256` | `blob-s3` (`request`, hashes string or bytes) |
| Header signing, `signingName` default `s3tables` | `archive-iceberg` catalog sigv4 auth |
| Query (presigned) signing, `X-Amz-Expires` set by caller | `blob-s3` `presign` (1..604800 enforced by errtraq), `signRdsAuthToken` (900 s, service `rds-db`) used by `store-sql` |
| Session tokens | all credential providers; header form for header signing, query form (signed) for presigning |
| Service and region inference | not relied on in production code; every production call passes both. Tests call `signAwsRequest` without them against emulators |
| Stream body hashing | not used; bodies are strings or `Uint8Array` |
| `allHeaders`, `singleEncode`, `appendSessionToken`, `datetime` | `allHeaders` and `datetime` only in tests; the others are not used |

## Findings

### F1. Provenance and supply chain (severity: none)

* Exact pin `1.0.20` in `packages/aws-signing/package.json` and in the lockfile (`pnpm-lock.yaml`, resolution with `sha512-/djoAN709iY6...` integrity). No range, no tarball URL.
* License: MIT (copyright Michael Hart). Compatible.
* Dependencies: none (`package.json` has no `dependencies`; devDependencies are build and lint tools and are not installed with the package). Runtime needs only `crypto.subtle`, `TextEncoder`, `URL`, `Headers`, `Request`.
* Content matches upstream `v1.0.20` as described above. Published ESM bundle SHA-256: `3049cd99d00a2fb83ce0e77f0e6b3fb22c17d8e708b740821f906145a8f978e9`.
* The tag is the latest at review time (v1.0.19 and v1.0.18 precede it), so there is no pending upstream fix to adopt.

Recommendation: keep. Bumps stay deliberate (exact pin) and each bump should repeat the comparison above (a 290-line file makes this cheap).

### F2. SigV4 correctness (severity: none)

Evidence, all in `aws4fetch.esm.mjs`:

* Canonical request layout, method upper-casing, `\n`-joined sections, trailing newline after headers: lines 197-206. The AWS get-vanilla vector reproduces exactly (signature `5fa00fa3...f6`).
* Path encoding (lines 125-137): S3 decodes once and encodes once (single encoding, `//` preserved); other services collapse `//` and encode twice, then RFC 3986 fix-up for `!'()*` (line 242). Verified: `/a//b%2Fc/<utf8>` becomes `/a/b%252Fc/%25E3%2581%2582`.
* Query (lines 138-151): decoded by `URLSearchParams`, re-encoded with `encodeURIComponent` plus RFC 3986 fix-up, sorted by encoded key then value (code point order on ASCII output, as the spec requires). Verified `a=%20&a=1&b=2`. Empty-valued parameters such as `uploads=` keep the `=`.
* Header canonicalisation (lines 109-115): lower-case names from `Headers`, sorted, `host` taken from `url.host` (port kept when non-default), internal whitespace folded with `/\s+/g`. Leading and trailing whitespace is not trimmed by the library but `Headers` already strips it (verified: `"  a   b  "` canonicalises to `a b`), so the result is correct in all runtimes that implement the Fetch `Headers` normalisation (Node, Workers, browsers).
* Signed header set (lines 18-28, 109-111): everything except `authorization`, `content-type`, `content-length`, `user-agent`, `presigned-expires`, `expect`, `x-amzn-trace-id`, `range`, `connection`. All `x-amz-*` headers (including `x-amz-security-token`, `x-amz-content-sha256`, `x-amz-target`) are signed, which is what S3, SQS, DynamoDB and Secrets Manager require. See F6 for the unsigned `content-type`.
* Payload hash (lines 207-216): uses `X-Amz-Content-Sha256` when present, `UNSIGNED-PAYLOAD` for S3 presigning, otherwise SHA-256 of string or `ArrayBuffer`/view; a stream body without the header throws instead of silently hashing nothing. For S3 header signing without the header it adds `UNSIGNED-PAYLOAD` (lines 101-103); errtraq `blob-s3` sets the real SHA-256 whenever it sends a body.
* Date and scope (lines 97, 116): `YYYYMMDDTHHMMSSZ` from `toISOString`, scope `date/region/service/aws4_request`.
* Signing key (lines 176-188): the standard HMAC chain through WebCrypto.
* Presigning (lines 117-124, 154-158): `X-Amz-Date`, `X-Amz-Security-Token`, `X-Amz-Expires`, `X-Amz-Algorithm`, `X-Amz-Credential`, `X-Amz-SignedHeaders` are placed in the query before the signature is computed, so the security token is part of the signed canonical query as AWS requires; `X-Amz-Signature` is appended last. The library does not bound `X-Amz-Expires` (defaults to 86400 for S3 only); errtraq enforces 1..604800 in `blob-s3` `presign` and sets 900 for RDS.

### F3. Service, region and host inference (severity: low, not reachable in production)

* `guessServiceRegion` (lines 245-290) handles Lambda URL, R2, Backblaze, dualstack, FIPS, `s3-<region>`, China and GovCloud hosts. It does not know VPC interface endpoints (`vpce-...vpce.amazonaws.com` would be misparsed), custom domains, path-style custom endpoints or emulators (`localhost:4566` yields service `""` and region `us-east-1`).
* Every production call in errtraq passes `service` and `region` explicitly, so inference is only a fallback. The fallback is fail-open: `region || guessed || "us-east-1"` and `service || guessed || ""` (lines 94-95), so an empty string from a misconfigured caller is silently replaced by a guess and the request is signed for a scope the operator did not choose.
* Fixed in errtraq: `awsRequest` now rejects an empty `service` or `region` with a `RangeError` before any credential read or network call (`packages/aws-signing/src/index.ts`, regression test "rejects an empty region or service ..." in `index.test.ts`). `signRdsAuthToken` already validated its region. `signAwsRequest` itself keeps the optional fields (the emulated tests rely on it); direct callers outside `awsRequest` are the iceberg catalog auth (always passes both) and `blob-s3` presign (always passes both).

### F4. Library edge cases that fail closed or are not reachable (severity: low)

* S3 path `+` handling (line 127): `pathname.replace(/\+/g, ' ')` treats a literal `+` as a space, whereas S3 treats a literal `+` in a path as `+`. A caller that builds a URL with an unescaped `+` gets `SignatureDoesNotMatch` (fails closed). `blob-s3` always uses `encodeURIComponent` per segment (`%2B`), so it is unaffected; this matches the real-S3 run recorded in TODO ("`+` and `%2B` in encoded listings").
* S3 invalid percent-encoding falls back to the raw pathname (line 129): signature mismatch, fails closed.
* S3 repeated query keys keep only the first value (lines 142-145): a request with `x=1&x=2` would be signed over `x=1` only. errtraq never sends repeated S3 query keys (`url()` uses `searchParams.set`; list calls set each key once).
* Dot segments in paths are normalised by `URL` before signing and sending, so signature and request agree, but a key like `a/../b` would address a different object. `validateBlobKey` (`packages/core/src/blob-key.ts`) rejects `.` and `..` segments, and the iceberg object store builds keys from engine-supplied URIs that go through `parseS3Uri`; keep that validation in front of any new S3 caller.
* Duplicate query parameters for non-S3 services are kept and sorted correctly.

Recommendation: no change; remember these when adding a new S3 caller (always `encodeURIComponent` keys, never repeat a query key).

### F5. Secret handling, input handling, dynamic code (severity: none)

* The library throws only fixed messages (`url is a required option`, `accessKeyId is a required option`, `secretAccessKey is a required option`, the stream body message). No key, token or signature appears in any thrown message or log; it has no logging.
* Key cache (lines 96, 178-186): a new `Map` per signer unless the caller passes `cache`; errtraq never passes one, so the derived key is not shared across requests and nothing is retained after the call. The key is `secret,date,region,service` (the plain secret is part of the key string, only inside that per-call map). A caller-supplied shared cache would be unbounded across days and would hold secrets as key strings; errtraq should not start passing one. Cost of no caching: four HMACs per request, negligible.
* Only WebCrypto (`crypto.subtle.importKey` non-extractable, `sign`, `digest`); no `eval`, `Function`, dynamic import, `node:*` or network access. Bundles for Workers.
* Header injection: `new Headers()` rejects CR, LF and NUL in values and invalid names with a `TypeError` (verified with `"a\r\nb: c"`); the URL parser strips tab and newline from URLs. No injection path through headers or URL parts.
* Userinfo in the URL (`https://u:p@host/`) is ignored by signing (`url.host` excludes it) and rejected by `fetch`; errtraq endpoints come from validated stack config.

### F6. Unsigned `content-type` and `range` headers (severity: low, accepted)

`content-type` and `content-length` are in the unsignable set (lines 18-28), so a PUT's content type is not covered by the signature. This is permitted by SigV4 and is what the AWS SDKs do for several services, and traffic is HTTPS, so on-path tampering is out of scope; it also means S3 metadata set via `content-type` is not integrity-protected by the signature itself. The body is covered through `x-amz-content-sha256`. For JSON services (`x-amz-target`, `content-type: application/x-amz-json-1.x`) the operation is selected by the signed `x-amz-target`. Pass `allHeaders: true` (supported) if a use case needs content-type bound; nothing requires it today.

### F7. Retries, idempotency, re-signing, clock (severity: low, errtraq layer)

* `AwsClient.fetch` (with up to 10 retries, retrying every 5xx and 429 for any method, jittered 50 ms base) is not used. errtraq's `awsRequest` (`packages/aws-signing/src/index.ts`) is the only retry layer: at most 4 attempts, full-jitter backoff capped by an overall timeout of at most 300 s, `Retry-After` honoured.
* Each attempt calls `signAwsRequest` again, so the date is fresh per attempt; a retry never reuses a stale signature.
* The retry covers non-idempotent methods (SQS SendMessage, DynamoDB writes, S3 POST) after 5xx, 429, throttling codes and transport errors. This is a deliberate design: port contracts are idempotent (`EventRepo.put`, queue handlers on `eventId`), and ambiguity is surfaced via `AwsRequestError.ambiguous`. Not a defect, but any new non-idempotent caller must tolerate duplicates.
* `ExpiredToken`/`ExpiredTokenException` triggers one credential re-read and a re-sign without consuming an attempt (single shot), so rotation is handled without a loop.
* Clock: the signer uses the local `Date`. A skewed clock yields 403 `RequestTimeTooSkewed`/`SignatureDoesNotMatch`, which `awsRequest` does not retry and reports as a non-retryable `AwsRequestError` with a sanitised code. `signRdsAuthToken` takes the datetime from the caller (`options.now`), tests inject it. No skew correction exists; acceptable for Lambda, Cloud Run and Workers whose clocks are NTP-synced.
* `redirect: "manual"` is passed to `fetch` (line in `awsRequest`), so signed headers are never forwarded to a redirect target; a 3xx is an error.

### F8. errtraq wrapper hardening and gaps (severity: low)

Strengths:

* Error messages and codes are sanitised: `cleanCode` accepts only `[A-Za-z][A-Za-z0-9._-]{0,127}` and drops any value containing the access key, secret or session token (tested). Network error text is replaced by `NetworkError`.
* Credentials are fetched per attempt through a callback, validated non-empty, and failures map to a generic `CredentialsUnavailable`.
* Per-attempt and overall timeouts are range-checked; a body idle timeout guards streamed S3 reads.
* RDS: `signRdsAuthToken` validates host (hostname characters only, no `..`), port range, user, region and credentials, forces `https`, `Action=connect`, `DBUser`, `X-Amz-Expires=900`, and returns `host:port/?...` without scheme.

Gaps:

* Fixed: empty service or region was accepted (F3).
* Not fixed, informational: `signAwsRequest` is a thin passthrough exposing `singleEncode`, `allHeaders`, `appendSessionToken` and `datetime`; none is dangerous, but keeping them out of new production call sites is advisable.
* Not fixed, informational: `awsRequest` preserves caller-supplied headers (for example a caller `x-amz-content-sha256`) without verifying that it matches the body; `blob-s3` computes it itself, so this is a caller contract, not a bug.

## Conclusion

Keep the exact `aws4fetch` 1.0.20 pin. It is a 290-line, dependency-free, MIT-licensed, WebCrypto-only file whose published bytes match the upstream tag; its canonicalisation matches SigV4 for every feature errtraq exercises (header signing for S3 / SQS / DynamoDB / Secrets Manager / Iceberg catalog, S3 and RDS presigning, session tokens), and it reproduces the AWS test vector. It leaks no secrets, runs no dynamic code, and rejects header injection. The findings are low-severity edge cases that fail closed or are unreachable given errtraq's call sites. The one actionable weakness, silent scope guessing on an empty region or service, is fixed in `awsRequest` with a regression test. Re-run this comparison on any version bump.
