# API authentication: JWT-only Bearer, identity-aware proxies, grants and clock skew

## Summary

The API accepts no opaque tokens: callers present a JWT from a configured issuer (OIDC, presets, or errtraq's own signer), or sit behind an identity-aware proxy whose signed assertion is verified. Grants map claims to org and scopes. Design is in [../../ARCHITECTURE.md](../../ARCHITECTURE.md) ("Sign-in (UI-e)"), [../WEB_UI_DESIGN.md](../WEB_UI_DESIGN.md) and `packages/ui/README.md`; the token issuer service is in [../TOKEN_ISSUER_DESIGN.md](../TOKEN_ISSUER_DESIGN.md).

## Key Facts

- Owner decision (AUTH-a): no `errtraq_` API tokens. Removed: `ApiToken*`, `generateApiToken`/`hashApiToken`, five `ProjectRepo` token methods and contract cases, `token rotate|list|revoke`, token minting in bootstrap (the secret holds the DSN only; an older secret with a `token` field is accepted and ignored). Anything not JWT-shaped is a 401.
- SQL schema version 7 drops the `tokens` table; Firestore has no `tokens` collection, composite index or field exemption; existing DynamoDB `TOKEN|` items are inert (cleanup documented, not scripted: no runtime scan).
- `issuers: [...]` is the config on all three platforms (`oidc` still accepted, deprecated). Selection is by the unverified `iss`, exact match, then only that issuer's keys and rules. Presets: `github-actions`, `gitlab`, `errtraq`; `notBefore`; per-preset lifetime caps.
- Core owns the errtraq signing code (`errtraq-jwt.ts`, WebCrypto only). CLI: `keys generate`, `keys public`, `token mint`. The `testing` package `createTestAuth` (errtraq issuer plus minter) backs every API test.
- Proxy source is tried first, so a valid assertion beats any Bearer.
- A grant is `{ claim?, value?, all?, org, scopes }` (see below). Per-issuer `clockSkewSec` is an integer 0 to 300, absent means the verifier's 60.

## Details

### Sign-in settings placement

- Stack modules cannot import `@moriyoshi/errtraq-http` ("Forbidden stack package import"), so the sign-in settings types and validator live in `packages/core/src/auth-settings.ts` (zod-free, shared by platform stacks and `http` at run time). Config references are validated by substituting a placeholder URL; the unsigned proxy secret must be a reference.
- `infrastructureConfigReferences` keys may be dotted paths (`oidc.issuer`). Lambda delivers references only as `variable` references, via module input `auth_config` and `ERRTRAQ_AUTH_CONFIG`; `assertEnvironmentFits` counts `issuers`. A config reference for `issuers[].jwks` validates as one realistic P-256 key so the environment budget is not under-counted.
- `errtraq dev` keeps working with `ERRTRAQ_PORT=0`: the minted errtraq JWT is always available, only the OIDC sign-in issuer is skipped (its issuer URL names the port); `devIssuer: true` in a stack config is strict and throws. Standalone: `devIssuer`, keys `dev-oidc-key.jwk` and `dev-errtraq-key.jwk` in the token directory; the built standalone bundle and image print a JWT only when `ERRTRAQ_DEV_JWT=1`.

### Vendor facts for proxies (fetched 2026-11-26)

| Proxy | Header | Algorithm and keys | Claims and notes |
|---|---|---|---|
| Google IAP | `x-goog-iap-jwt-assertion` | ES256; `https://www.gstatic.com/iap/verify/public_key-jwk` | `iss` `https://cloud.google.com/iap`; max lifetime 10 min + 2 x 30 s skew; `aud` per platform (App Engine `/projects/N/apps/ID`, backend `/projects/N/global/backendServices/ID`, Cloud Run `/projects/N/locations/R/services/S`); no `email_verified` |
| Cloudflare Access | `Cf-Access-Jwt-Assertion` | RS256; `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` | `iss` the team URL; `aud` contains the application AUD tag; keys rotate about every 6 weeks, previous key valid 7 days |
| AWS ALB | `x-amzn-oidc-data` | ES256; `https://public-keys.auth.elb.<region>.amazonaws.com/<kid>` | segments are base64url with padding; header fields `alg kid signer iss client exp` (so `exp` is in the header); no `aud`; GovCloud has an S3 URL form so `keyUrl` is required there |
| Pomerium | `X-Pomerium-Jwt-Assertion` | JWKS `https://<service-domain>/.well-known/pomerium/jwks.json` | `aud` and `iss` match the service domain; algorithm not named (EC P-256 in the example) |
| Azure App Service | `X-MS-CLIENT-PRINCIPAL` | none (base64 JSON `{ auth_typ, claims: [{ typ, val }], name_typ, role_typ }`) | external requests cannot set the headers |
| oauth2-proxy | `X-Forwarded-User/Email/Groups/Preferred-Username` | none | `--pass-user-headers` default true; stripped from incoming requests by default (`--skip-auth-strip-headers`); groups separator not documented, comma splitting is an assumption |

- Google as a pure SPA IdP is unsupported and untested: the brief's claim that Google requires a client secret was not confirmed (docs list `client_secret` as optional and recommend PKCE), but no SPA public-client path is documented. IAP proxy mode is the route.
- GitHub (docs.github.com OIDC page) states no algorithm, key URL or lifetime; GitLab (`id_tokens`) gives RS256 and a 5 minute default lifetime but no key URL. Both presets use discovery and RS256.

### Grants: conjunctions and nested claims

- `claim` is a string (one top-level claim, exact key, dots included, so existing configs keep their meaning) or an array path into nested objects (at most 5 non-empty segments; deliberately no dotted or escaped syntax because `kubernetes.io` is one key).
- `value` is string, number or boolean, type-strict (GitLab `ref_protected` is the string "true"); the wildcard check stays for strings. `all` holds at most 10 `{ claim, value }` conditions; `claim` and `value` go together and a grant needs the pair or `all`.
- Matching is the pure `grantMatches` / `claimAt` in `core/src/auth-settings.ts` (own-property walk through plain objects only, so `constructor` or array indexes never match); the http verifier calls it. `email` keeps its `email_verified` and case-insensitive rule for the one-segment path, also inside `all`. Presets only fill defaults, never build grants.

### Per-issuer clockSkewSec

- Parsed in `auth-settings.ts`, passed to `verifyJwt` in the Bearer OIDC path of `auth.ts`. Core cannot import `MAX_CLOCK_SKEW_SEC` from `http`, so `MAX_ISSUER_CLOCK_SKEW_SEC` is a second copy of 300 in core (the verifier re-checks it). Injectable skew for ALB is in [alb-exposure.md](alb-exposure.md).
- The Keycloak lane has a `short-lived` realm client (`access.token.lifespan` 5 s); the lane issuer in `stacks/local-keycloak.ts` sets `clockSkewSec: 5` (first choice of 1 s raised in review to leave slack for clock drift between container and VM host). The case checks 200 while valid and 401 after `exp` plus skew plus 1.5 s (7/7 passed, about 11 s). The skew applies to the lane's single issuer, so every lane case runs with that tolerance.

## Files

- `packages/core/src/auth-settings.ts`, `packages/core/src/errtraq-jwt.ts`, `packages/http` (`auth.ts`, verifier), `packages/testing` (`createTestAuth`)
- `stacks/local-oidc.ts`, `stacks/local-keycloak.ts`, `infra-roots.mjs` (expects `ERRTRAQ_AUTH_CONFIG` mimicking `jsonencode`: sorted keys, variable defaults resolved)

## Test Coverage

- `packages/core/src/grants.test.ts`, `workload-identity-recipes.test.ts` (Kubernetes namespace plus service account, GitHub repository AND ref or environment, GitLab project AND protected ref), `packages/testing/src/auth-issuers.test.ts` (expired 10 s ago gives 401 with skew 0 and 5, 200 by default; bounds and types), Keycloak lane (7/7).
- The UI e2e starts `stacks/local-oidc.ts` (OIDC plus a generic signed proxy header) with a fake IdP and a signing proxy in front of `vite preview`; the SSO build is a second `vite build` with `VITE_ERRTRAQ_OIDC_*` in `process.env`.
- A migration test covers a database with token rows.

## Pitfalls

- About 80 old test tokens (`secret`, `read`, `other`) had to be prefixed when the `errtraq_` prefix was first enforced; that whole scheme is now gone, so do not reintroduce opaque tokens. The old test that a junk `errtraq_` Bearer beat an assertion encoded the removed precedence.
- Not verified: the real `sentry-cli` (source read: it sends `Authorization: Bearer <token>` unchanged and chunk uploads force the same header); no real-cloud script was run for AUTH-a.
- The AUTH-a brief was off in two details: key rotation (`kid` required with several keys) was already how the verifier selects keys.

Sources: UI-e: OIDC Bearer, identity-aware proxies and SPA sign-in; AUTH-a: a JWT-only API (Claude Sonnet, subagent); Grants: conjunctions (`all`) and nested claim paths; Per-issuer clockSkewSec and the Keycloak expired-token case.
