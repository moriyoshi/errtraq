# Token issuer: design proposal

Status: proposal, 2026-11-29, owner decisions pending (section 8). Design only: no code, stack or infra
change accompanies this document, and `ARCHITECTURE.md` is not edited until the owner decides.

Request (owner, 2026-11-29): errtraq ships a separate companion service, deployed alongside a stack, that
issues errtraq API JWTs to users.

## 0. Current state (as of AUTH-a)

Sources: ARCHITECTURE.md "Sign-in (UI-e, AUTH-a)"; JOURNAL.md "2026-11-26 AUTH-a: a JWT-only API";
`docs/content/docs/auth/*.mdx`; `packages/core/src/errtraq-jwt.ts`, `auth-settings.ts`; `packages/http/src/jwt.ts`;
`packages/cli/src/token.ts`; `packages/ui/src/auth/`.

The API turns a credential into a `Principal` (`orgId`, `scopes`, optional subject and email) and routes read only
`orgId` and `scopes`. There is no user table, no opaque token and no server-side token record. A credential is one of:

1. A Bearer JWT from an issuer listed in the platform's `issuers: [...]` (selected by exact `iss`; a failed
   verification never falls through to another issuer). Entries: a generic OIDC IdP with `grants`
   (claim to org and scopes), the `github-actions`, `gitlab` and `supabase` presets, or the `errtraq` preset.
2. A signed proxy assertion (`proxyAuth`: IAP, Cloudflare Access, ALB, Pomerium, generic), tried first; its
   failure is final. Its principal rides a cookie, so writes need `X-Errtraq-Csrf: 1`.
3. An `errtraq`-preset JWT: issuer `errtraq:<stack name>`, audience `errtraq`, ES256, public keys inline in the
   issuer's `jwks` (never fetched), grants carried in the token (`org` plus a space separated `scope` claim from
   `API_SCOPES`), `iat` required, lifetime capped by `maxLifetimeSec` (default 24 h, at most 90 days).

What each client must do today:

| Client | Today | Pain |
|---|---|---|
| Browser UI, org with an IdP | The SPA runs Authorization Code + PKCE against the IdP (`packages/ui/src/auth/oidc.ts`) and sends the IdP token as Bearer. The operator writes `grants` in the stack config (group claim to org and scopes) and redeploys. | Every access rule lives in the stack config; a membership change is a deploy. The IdP must issue tokens the API can verify (audience, `alg`, key discovery). |
| Browser UI, behind a proxy | Proxy assertion, no token page. | Requires IAP, Access, ALB or Pomerium in front. |
| Browser UI, no IdP and no proxy | Paste a JWT (phase 1 of `WEB_UI_DESIGN.md`) that someone minted with `errtraq token mint`. | A human with the private key must mint for every user. |
| `sentry-cli` on a developer machine | `SENTRY_AUTH_TOKEN` must be a JWT (the client sends it unchanged as Bearer). Options: an IdP access token (short, needs a way to fetch it), or an `errtraq token mint` JWT. | There is no "log in once" story. The IdP's token is awkward to obtain from a terminal; a minted JWT needs the private key. |
| CI | GitHub Actions or GitLab preset: the job fetches its provider token and passes it. Elsewhere (Jenkins, CircleCI, Buildkite, a cron box): a minted errtraq JWT. | Providers with no preset need a long-lived minted JWT, which "is a static secret that cannot be revoked" (errtraq-keys.mdx). |
| Operator minting | `errtraq keys generate` writes a 0600 private JWK on the operator's disk; `token mint --key <file>` signs locally. | Key custody sits on laptops and in CI secret stores. Rotation means editing `jwks` and redeploying the API, and every mint needs the file. Anyone with the file can mint any org and scope for up to 90 days. |
| Revocation | Key rotation (all tokens signed by that key) or the issuer-wide `notBefore`. | Nothing per token, per user or per client. |

## 1. Goals and non-goals

Goals:

- G1. A person who can authenticate to the organization (IdP, proxy) obtains an errtraq JWT for themselves
  without anyone holding the signing key by hand, in the browser (a token page) and from a terminal
  (`errtraq login`).
- G2. A developer or a CI system with no provider preset gets a credential that outlives one hour yet is
  revocable, usable with `sentry-cli`.
- G3. The signing key is held by a managed key service where the platform has one, and never by a person.
- G4. Access rules for humans move out of the API's stack config redeploy loop only as far as needed. The
  issuer's policy is the same `grants` model (`{ claim, value, org, scopes }`), with the same scope
  vocabulary (`API_SCOPES`), so there is one mental model.
- G5. The API stays stateless and unchanged: it still verifies a JWT against the `errtraq` issuer preset. No new
  per-request lookup, no new dependency of the API on the issuer being up (see 3 for the one optional
  exception).

Lifetime and revocation needs (derived): access JWTs 1 h by default, at most 24 h (the verifier's default cap
stays), so that revocation of the long-lived credential takes effect within the access lifetime.

Non-goals:

- No password database, no user registration, no MFA, no account recovery. Authentication is delegated (IdP,
  proxy, CI OIDC). This is not an IdP replacement. The IdP-less path stays `errtraq token mint` (see 2.5).
- No change to the proxy, preset or `grants` verification; no opaque tokens on the API (the AUTH-a decision
  stands: a Bearer that is not a JWT is a 401).
- No per-user data model in the API (assignment, bookmarks): a user record in the issuer is a credential
  record, not a profile.
- No fine-grained per-project scopes (the vocabulary is org plus the six scopes).
- No multi-stack federation: one issuer serves one stack, matching `errtraq:<stack name>`.

## 2. How users authenticate to the issuer

### 2.1 Options

(a) Issuer as an OIDC relying party. The user signs in at the issuer with the organization's IdP
(Authorization Code with PKCE, confidential client: the issuer holds a client secret). The issuer verifies the
ID token with the existing verifier (`packages/http/src/jwt.ts`), applies `grants` to get an org and scope
ceiling, and mints a scoped errtraq JWT (subset of the ceiling, requested lifetime up to the cap).

(b) Trust the same proxy assertions. The issuer sits behind the same IAP, Cloudflare Access or ALB; the
`proxyAuth` verification (already a shared module) yields the principal, `grants` map it. No sign-in redirect
code at all.

(c) Token exchange from a CI OIDC token (RFC 8693 style `POST /token`, `subject_token_type=...:jwt`). The job
presents its provider token (GitHub, GitLab, any OIDC), the issuer verifies it with an `issuers` entry and
`grants`, and returns an errtraq JWT.

(d) Personal access tokens: a long-lived opaque secret (`errtraq_pat_<random>`; hash stored server-side with
owner, org, scope ceiling, expiry, last-used) that is only accepted at the issuer's `/token` endpoint and is
exchanged for a short JWT. Revoking the record stops the next exchange. (The API still never sees an opaque
token, so the AUTH-a rule holds. The name `errtraq_` should be avoided to keep legacy-token confusion out:
use a distinct prefix, `etpat_`.)

### 2.2 Comparison

| | Who it serves | New state | New code and surface | Weakness |
|---|---|---|---|---|
| (a) OIDC RP | Humans in orgs with an IdP; the gateway to (d) | none for the web flow beyond a signed cookie | redirect, callback, token page; client secret; CSRF and open-redirect surface | Needs an IdP and registering the issuer as a client |
| (b) proxy | Humans behind IAP/Access/ALB | none | smallest: reuse `proxyAuth` verifier | Only where a proxy is deployed; cookie principal, so CSRF headers apply |
| (c) exchange | CI and automation with an OIDC token | none | one JSON endpoint, no browser | Duplicates preset verification in the CI case; its value is only mapping to one policy and getting the errtraq issuer's narrower, shorter token. CI that already has a preset gains little. |
| (d) PAT | `sentry-cli`, scripts, CI with no OIDC | records (needs a store) | create, list, revoke, exchange; storage; hashing | The only option with real state; weakest secret (static bearer secret for the exchange) |

No option removes the need for an IdP or proxy for humans: that is a deliberate non-goal.

### 2.3 Recommendation

A combination, delivered in order:

1. (a) and (b) as the two interchangeable human authenticators, selected by issuer config (exactly one
   configured: the same mutual exclusion the UI already assumes, proxy first). They produce a short errtraq JWT
   and nothing else, so the first slice needs no state.
2. (d) as the answer for `sentry-cli` and scripts, created from an authenticated session, with the explicit
   trade-off in section 4. `errtraq login` stores the PAT (or a refresh credential) in the OS keychain or a 0600
   file; `errtraq token fetch` exchanges it and prints only the JWT, so
   `export SENTRY_AUTH_TOKEN=$(errtraq token fetch)` works in a shell, a Makefile or a CI step. (`sentry-cli`
   itself holds a static string; it cannot refresh, so the exchange step must precede it. The same pattern as
   the GitHub Actions `curl` in `ci.mdx`.)
3. (c) is deferred. Presets cover GitHub Actions and GitLab. Add it only when an owner needs one policy for all
   machine access, or a CI system whose OIDC token needs mapping to a narrower scope than the preset's `grants`
   (it is a small addition once (a) exists because it reuses the issuer's verifier and `grants`).

### 2.4 Policy: who may get what

The issuer's policy is a stack-config block, with the same entry shape as `issuers[]` (`issuer`/`preset`,
`audience`, `jwks`/`jwksUri`, `grants`), not a second model. It answers "what is the ceiling for this
authenticated principal". The requested token is the intersection of the request and the ceiling; the
issuer never issues more than the ceiling and never mints an org outside it (one org per token, as `grants`
already requires; two orgs at once is a 403). `erasure:*` and `alerts:*` remain separate scopes and are not
implied; a deployment may cap the issuer to `event:*` only with a `maxScopes` setting (recommended default:
`event:read` and `event:write` unless the operator names more, least privilege for a token page).

### 2.5 Orgs without an IdP

The issuer deliberately offers no password or magic-link login. For these orgs the fallbacks are, in order:
a proxy (b) in front of the issuer (Cloudflare Access with a one-time-PIN login is a no-IdP option that
exists on the platform already supported); or the operator CLI, improved by custody (section 3.4):
`errtraq token mint` using the cloud KMS key through the operator's own cloud credentials, which needs no issuer
service at all. The proposal does not hide that for an org with neither, the operator mints (Open question Q3).

## 3. Key custody, signing, JWKS

### 3.1 Signer abstraction

Today `signJwt` (core `errtraq-jwt.ts`) takes a private JWK and calls `crypto.subtle.sign`. The issuer needs a
`TokenSigner` port in core: `{ kid: string; alg: "ES256"; sign(signingInput: Uint8Array): Promise<Uint8Array> }`
returning the raw 64-byte JOSE signature (r then s). `mintErrtraqJwt` gains a signer variant (the JWK path is
kept for `errtraq token mint --key`). Cloud KMS ECDSA returns DER; the conversion DER to raw r||s lives in core,
WebCrypto-free byte handling, so it works on Workers. Signing happens per mint, not per API request, so KMS
latency and cost (one signing call per issued token, roughly cents per 10,000 on the clouds' list prices; not
verified here) are acceptable.

Adapter packages (each the triple `manifest`, `create(config, bindings)`, `infra`, with a contract suite in
`packages/testing` first, per CLAUDE.md):

| Platform | Signer adapter | Key | Grant (least privilege) |
|---|---|---|---|
| AWS Lambda | `signer-aws-kms` | KMS asymmetric key, `ECC_NIST_P256`, `SIGN_VERIFY`, `ECDSA_SHA_256`, `MessageType=RAW`; the call is `kms:Sign`, signed with `packages/aws-signing` (no SDK, like the rest of the repo) | `kms:Sign` and `kms:GetPublicKey` on that one key ARN, to the issuer function only. The key is created by an `infra/modules/aws/kms-signing-key` module; the private half is not exportable. |
| Cloud Run | `signer-gcp-kms` | Cloud KMS `EC_SIGN_P256_SHA256` crypto key version, `asymmetricSign` over the digest (REST, `packages/gcp-auth` for the token) | `roles/cloudkms.signerVerifier` (or a custom role with `cloudkms.cryptoKeyVersions.useToSign` and `viewPublicKey`) on the key, bound to the issuer service account only. |
| Cloudflare Workers | `signer-secret` | An ES256 private JWK as a Worker secret (Workers has no KMS) | Secret binding on the issuer Worker only. Custody is weaker (the key is in Cloudflare's secret store and in the operator's provisioning path); the doc states this. |
| Standalone | `signer-secret` (or `signer-file`) | The existing 0600 JWK file in `tokenDirectory` (the same place `errtraq dev` keeps its keys) | File mode. |

Secrets Manager / Secret Manager holding a JWK is the fallback on AWS and GCP where KMS is not wanted (it is
exportable at runtime, so a compromised function leaks the key): not recommended, and `signer-secret` reads it
through the existing `SecretSource` abstraction rather than a new one.

### 3.2 Public keys and JWKS

The API trusts the issuer through the existing `errtraq` preset, unchanged for the first slices: issuer string
`errtraq:<stack name>`, inline `jwks` (a stack variable of type `json` or a file). With KMS the public key is
only known after the key exists, which is a Terraform output. The proposal:

- S1 to S4: the infra module exports the public JWK (`aws_kms_public_key` / `google_kms_crypto_key_version`
  data source, converted to a JWK with `kid` = a thumbprint of the key), the stack passes it to the API's
  `issuers[].jwks` as a module-output reference, which the infra abstraction already models ("Symbol-tagged
  references distinguish module outputs ..."). The issuer also publishes `GET /.well-known/jwks.json` for
  human and tooling use. The API does not fetch it.
- Rotation: create a new KMS key (or key version); both public keys are listed in `jwks` (`kid` required once
  there are several, which is already how the verifier works); the issuer switches `signer.kid`; after the
  longest token lifetime elapses, the old key is removed and the API is redeployed. The API redeploy is the
  cost of inline keys, and the 3072 byte `ERRTRAQ_AUTH_CONFIG` budget (one P-256 JWK is roughly 200 bytes) is
  not threatened.
- Optional later (Q5): extend the `errtraq` preset to accept `jwksUri` pointing at the issuer, so rotation needs
  no API redeploy. This weakens a stated property ("never fetched") and ties API availability for key refresh to
  the issuer service (the verifier already caches and rate-limits refetches and fails closed). Not recommended
  in the first round.

### 3.3 Token shape

Unchanged from `mintErrtraqJwt`: `iss=errtraq:<stack>`, `aud=errtraq`, `sub`, `org`, `scope`, `iat`, `exp`, `jti`.
`sub` is the upstream identity qualified by its source (`<issuer>|<sub>`, or the proxy preset name and
subject) so two IdPs cannot collide, and it is what audit logs record. No claim the API does not read is
required. The issuer logs `jti`, `sub`, `org`, scopes and `exp` (never the token).

### 3.4 Operator CLI custody (independent, valuable early)

`errtraq token mint --signer aws-kms:<key arn>` / `gcp-kms:<key version>` signs with the same `TokenSigner`
using the operator's own cloud credentials (the CLI already resolves AWS credentials). This removes the private
key file from laptops with no service deployed. It should be the first slice (S1) because it also proves the
signer port and adapters offline-testable.

## 4. Revocation and listing: stateless versus recorded

Two tiers; both fit the API unchanged because the API only ever sees a short JWT.

Tier 0, stateless (S2, S3): the issuer holds no per-token state. Web and CLI sign-in produce a JWT of at most the
requested lifetime (default 1 h, cap 24 h at the issuer). Revocation is only what exists now: key rotation and
the API issuer's `notBefore`. Exposure of a stolen token is its remaining lifetime. Listing: not possible and
not needed.

Tier 1, recorded personal access tokens (S4): a record per PAT in a store, exchange verified against it.

Fit with the ports. `MetaRepo` is project-scoped (archive state, erasure requests, subject manifests), with CAS
on `version`: wrong shape, a credential belongs to a user and an org. `KV` (`increment`, `get`, `put` with
ttl, `delete`; `packages/core/src/ports.ts`) cannot list or index by owner, and CLAUDE.md forbids table scans.
Proposed: a new `CredentialRepo` port on `ActiveStore` (own namespace, like `projects` and `meta`):

```
create(record)                                   // idempotent on id
getByHash(secretHash) / getById(id)
listByOwner(owner, cursor, limit)                // owner = "<issuer>|<sub>", requires an owner index
revoke(id)                                       // CAS on version
touch(id, usedAt)                                // best effort, coarse (at most once per N minutes)
```

with a store capability `credentials` so a store that cannot serve `listByOwner` without a scan rejects the stack
(no silent degradation); first implementation in `store-sql` (all dialects share it), then DynamoDB (an owner GSI
or a key design with `owner` as partition key) and Firestore (a composite index in the generated Terraform).
The contract suite is extended first. A PAT secret is 256 random bits; only its SHA-256 is stored (no salt
needed for a high-entropy secret), compared in constant time; the id is separate from the secret; expiry is
mandatory (default 90 days, max 1 year).

Trade-off against statelessness, stated plainly:

- State adds a store dependency to the issuer role and a new credential table to every supported store. The
  issuer therefore needs store `read` and `write`. On binding-presence platforms (AWS and Cloud Run per the
  infra model: "binding selects which functions receive a resource, but does not enforce read-only ...") the
  issuer function would hold whole-store access, i.e. it could write events, so the least-privilege story is
  weaker than the signer's `kms:Sign`-only grant. Mitigation: a dedicated credentials resource where the store
  supports it (a second DynamoDB table or Firestore collection prefix with its own IAM condition) as a later
  refinement; for SQL a dedicated database user is already out of scope of this design. This cost is the main
  argument for shipping tier 0 first and treating tier 1 as an owner decision (Q2).
- The benefit: revocation within one access-token lifetime, per-user listing ("who has long-lived access"),
  `last used`, expiry, and an audit trail. Without a record, the only way to give a developer a "long-lived"
  credential is a 90-day JWT that cannot be revoked, the thing the current docs warn against.
- Rejected alternative: per-request `jti` denylist in the API. It would put a store or KV read on every API
  request and make the API depend on the issuer's state; revocation within one hour does not justify it.
  Keep as a future option only if an owner needs instant revocation.

## 5. Placement in the architecture

### 5.1 Options

1. A route on the API function. Rejected: the API role would hold `kms:Sign` (or the signing secret), so a
   vulnerability in any of the API's many routes could mint tokens for any org; the API serves Sentry-compatible
   clients and the cookie-credentialed proxy path, and mixing the issuer's cookie session with it enlarges the
   CSRF surface (the proxy principal already needs `X-Errtraq-Csrf` for that reason).
2. A new platform function role `issuer`, like `bootstrap` (ARCHITECTURE.md "Deployed bootstrap"; for AWS
   `awsLambda({ roles: [..., "issuer"] })`). Core always gives it its own physical function, never grouped into
   `shared`; requirement rows state exactly what it holds; per-role bindings deliver only the signer and (S4) the
   store. Unlike `bootstrap` it is HTTP-exposed. Recommended.
3. A separately deployed service outside the stack (its own repo or package, own Terraform). It would duplicate
   the stack-config, infra abstraction and platform machinery for no gain, and could not use the stack's
   derived grants and bindings, so it is not what "deployed alongside a stack" means.

Recommendation: option 2, with the app code in `packages/http` as a Hono app (`issuer-app`), Web-standard APIs
only, bundling for Workers like the API and ingest apps. The signing adapters are separate packages
(`packages/adapters/signer-aws-kms`, `signer-gcp-kms`, `signer-secret`), depending on core only, per the layering rule.
Platforms compose them; nothing imports a platform.

### 5.2 Stack config

Illustrative only (a stack-level `tokenIssuer` block, consistent with how `issuers`/`proxyAuth` are platform
settings, plus a signer selection like the other port selections):

```ts
// illustrative, not implemented
awsLambda({
  roles: ["ingest", "api", "consumer", "cron", "issuer"],
  issuers: [{ preset: "errtraq", issuer: "errtraq:my-stack", jwks: fromModuleOutput(signerPublicJwks) }],
  tokenIssuer: {
    publicUrl: "https://tokens.example.com",           // own origin, never the API's
    signIn: { issuer: "https://login.example.com/", audience: "errtraq-issuer", clientSecret: secretRef("issuer-oidc"),
              grants: [{ claim: "groups", value: "errtraq-admins", org: "my-org", scopes: ["event:read", "event:write"] }] },
    // or: proxy: { preset: "cloudflare-access", ... }
    maxLifetimeSec: 86400, maxScopes: ["event:read", "event:write"],
  },
});
stack({ signer: awsKmsSigner({ ... }), /* S4: credentials via the store */ });
```

Validation rules to add with the slice: the `errtraq` issuer entry and `tokenIssuer` must name the same stack;
`jwks` must contain the signer's `kid`; `tokenIssuer.maxLifetimeSec` must not exceed that issuer's
`maxLifetimeSec` (otherwise tokens would be accepted at issue and refused at the API); the sign-in client secret
is a value secret (never in Terraform, delivered per the platform's external-delivery rule); the issuer origin
differs from the API and UI origins.

### 5.3 Infra per platform

- AWS Lambda: a seventh function role `issuer` with a function URL (own CloudFront alias or custom domain; as with
  the UI, "Lambda-served by default"), IAM limited to `kms:Sign` and `kms:GetPublicKey` on one key, the OIDC client
  secret read (Secrets Manager `GetSecretValue` on one secret, like the bootstrap secret statement in the
  `lambda-app` module), plus store grants only from S4. New HCL: `infra/modules/aws/kms-signing-key` (key,
  alias, key policy with no `kms:*` for the account principal beyond the standard root statement, the grant on the
  function role, output public key as JWK).
- Cloud Run: a separate service `issuer`, service account with the KMS signer role on that key; public ingress
  with IAP optional (b); module `infra/modules/google/kms-signing-key`.
- Cloudflare Workers: a Worker `issuer` with a route on its own hostname, secret bindings (signing JWK, OIDC
  client secret); Workers Secrets are provisioned outside generated files, as the existing value-secret rule
  already states; behind Access optionally (b).
- Standalone: a route group on the same process under `/_issuer/` only if the server binds loopback or the
  operator opts in; otherwise a second port. Dev experience: `errtraq dev` already runs the dev OIDC provider
  and trusts a local errtraq key, so the issuer can be exercised end to end locally against it (this is how
  S2 and S3 become testable offline).
- Env budget: the issuer function does not receive `ERRTRAQ_AUTH_CONFIG` for the API; its own config is small.
  The API's gains a `jwks` entry only.

### 5.4 UI flow (web token page)

A page served by the issuer itself (a static HTML page with no inline script, strict CSP; not the SPA, so the
SPA's `connect-src` limited to the API origin and IdP is untouched). Flow: GET `/` with no session redirects to
the IdP (Authorization Code, PKCE S256, `state` and `nonce` in a `__Host-`, `HttpOnly`, `SameSite=Lax`,
`Secure` cookie; exact redirect URI match). Callback verifies state, exchanges the code (client secret), verifies
the ID token with the shared verifier, applies `grants`, and sets a short session cookie (10 minutes,
`__Host-`, `HttpOnly`, `SameSite=Strict`, HMAC-signed with a dedicated session secret, not the errtraq signing key).
The page shows org, the ceiling and a form (scopes, lifetime) whose POST needs the session cookie plus a CSRF
token bound to it and a JSON/form content-type check; the response is the JWT displayed once, with
`Cache-Control: no-store`. From S4: PAT create, list and revoke on the same page. The SPA may later link to it
("Get a CLI token") and its phase-1 paste field remains for the IdP-less case.

### 5.5 CLI flow

`errtraq token mint` stays (operator, key or KMS signer). New:

- `errtraq login --issuer https://tokens.example.com`: loopback redirect with PKCE (RFC 8252): the CLI listens on
  `127.0.0.1:<random port>`, opens the issuer's `/cli/authorize?code_challenge=...&redirect_port=...`; after the
  web sign-in the issuer redirects to the loopback with a one-time code; the CLI redeems it at `/cli/token`
  with the verifier. The one-time code needs state: a KV record with a 60 s TTL; single use is enforced
  atomically with `KV.increment(key, 1)` returning 1 for the first redeemer (get-then-delete is not atomic).
  Code is bound to the challenge, the redirect port and the principal. So S3 needs the KV port on the issuer
  role (not the active store). Headless alternative (device authorization, RFC 8628) is the same state shape.
- `errtraq token fetch [--org --scope --ttl]`: prints a JWT only on stdout, from the stored refresh credential (a
  PAT in S4, or a re-login in S3 where the session is not persisted). Credentials are stored in the OS keychain
  (macOS Keychain, Secret Service) when available, otherwise a 0600 file, never printed.
- `errtraq token exchange --subject-token-env <VAR>` (S6, option (c)): token exchange for CI.

## 6. Security analysis

Assets: the signing key (can mint any org and scope the API's `errtraq` issuer accepts), PAT secrets and the
OIDC client secret.

| Threat | Impact | Mitigation |
|---|---|---|
| Stolen issuer credentials (function role, service account, Worker secret) | Attacker mints arbitrary-scope tokens for any org | KMS: the key is non-exportable and the grant is `Sign` on one key to one function; loss of the role still permits minting while the role is held, so: CloudTrail / Cloud Audit Logs on KMS use, alarm on signing volume, key policy denies other principals, `notBefore` on the API issuer cuts everything issued before a time. The `signer-secret` platforms (Workers, standalone) cannot offer this: the leaked key is permanent until rotated. Rotation is a documented runbook (3.2). |
| Compromise of the issuer app (RCE, SSRF) | Same as above, mint within the policy only if the code path is bypassed | Own function and origin, minimal dependencies, no outbound calls except the IdP and KMS endpoints, which the platform pins where it can; policy evaluated in the issuer, not trusted from request fields; `maxScopes` ceiling enforced at signing time in one function. |
| Token theft (a minted JWT leaks) | Usable until `exp` | 1 h default, 24 h cap at the issuer; never logged; `Cache-Control: no-store`; shown once; revocation by `notBefore`/rotation (tier 0) or PAT revocation preventing renewal (tier 1). |
| PAT theft | Usable at `/token` until revoked | High entropy, hash-only storage, expiry, per-PAT scope ceiling, `last used` and listing, rate limit on `/token` (the issuer is a new unauthenticated endpoint: reuse the repo's rate-limiting approach, per-IP and per-PAT), revoke on the page. A PAT exchanged only returns a token within its own ceiling. |
| Scope escalation | A user obtains more than the ceiling, or another org | Token is the intersection of request and `grants` ceiling; server recomputes from the verified IdP claims on every mint (session cookie carries no scopes); one org per token; the PAT record fixes org and ceiling at creation, has a hard expiry, and is renewed only by a fresh web sign-in, which re-applies `grants` (the issuer has no user directory to re-check an owner at each exchange; see Q4 for the residual window) |
| Confused deputy | An errtraq JWT accepted where an IdP token is expected or the reverse; the issuer's session JWT or ID token used against the API | Distinct audiences (`errtraq` for the API, the issuer's own client id for sign-in); the issuer's session cookie is an HMAC value, not a JWT, and uses its own secret; the API's `errtraq` issuer string is never the IdP's; `typ` and `aud` checks already refuse crossings. The issuer must not accept tokens from the API's other presets (GitHub etc.) unless explicitly configured in its own `signIn`/exchange list. |
| CSRF on the issuer's web flow | A third-party page triggers "create token" or "revoke" for a signed-in user | `SameSite=Strict` session cookie, per-session CSRF token in the form, content-type checks, no state change on GET, `Origin` check; CORS never enabled on the issuer; token creation responses are not cross-origin readable. Login CSRF: `state` bound to a cookie. |
| Open redirect / authorization code interception | Token handed to an attacker | Exact `redirect_uri` match, loopback CLI redirect only to `127.0.0.1` with a port-bound code; PKCE S256 on both legs; codes are single use (atomic `increment`), 60 s TTL, bound to challenge. |
| Replay of the OIDC callback or the CLI code | Duplicate tokens | `state`/`nonce`, single use as above. |
| Clock and downgrade | Accepted `alg` confusion on the issuer's own verification | Reuse the verifier (RS256/ES256/PS256, no `none`/HS*). |
| Issuer unavailable | Users cannot get new tokens; existing tokens keep working | By design: the API does not depend on the issuer at request time (inline JWKS). Document the 1 h dependency window. |
| Logging | Secrets in logs | Log class and ids only, as the bootstrap role does (scrubbed errors, error class and short code). |

Residual risk to flag: re-validating the user at PAT exchange time is the hard part of long-lived delegation
without a user directory. Q4 gives the recommended rule.

## 7. Milestone slicing

Names are provisional (`TI-a` ...), each testable offline (the repo's default lane: no daemons, network or
credentials), each with contract and mutation-style negative tests as in the other slices, and each leaves a
`TODO(TI-x)` where the next plugs in. None starts before the owner approves this document.

- TI-a, signer port and operator custody. `TokenSigner` port and contract suite in `packages/testing`; the DER to
  raw conversion with vectors; `signer-secret` (JWK, in-memory fake KMS for tests); `mintErrtraqJwt` signer
  variant; `errtraq token mint --signer ...`; `signer-aws-kms` and `signer-gcp-kms` against recorded or fake
  endpoints (the AWS one follows the `aws-signing` test style; a real-KMS lane is opt-in). Infra modules for the
  KMS keys with HCL mutation tests like the other modules. No new service.
- TI-b, issuer app, stateless, OIDC RP (a) and proxy (b). Hono `issuer-app` in `packages/http`, the stack
  `tokenIssuer` config and validation (core `stack-schema`/`auth-settings`), the `issuer` role in the standalone
  platform (and `errtraq dev` using its own dev issuer), the token page, session and CSRF handling, policy
  (`grants` ceiling, `maxScopes`), audit logging. Offline test: `errtraq dev` plus the API's real verifier accept
  what the issuer mints; negative tests for every row of section 6 that is local.
- TI-c, platform roles. `issuer` role on AWS Lambda, Cloud Run and Cloudflare (descriptor, requirement rows,
  bindings, generated Terraform snapshots, env budget checks). Emulated lanes follow the existing UI-i style
  (generated bundles run locally); real clouds are opt-in/owner-run and recorded in TODO.
- TI-d, CLI `errtraq login` and `token fetch` with the loopback flow and KV one-time codes (`increment`-based
  single-use), tested against the standalone issuer with a scripted browser step stand-in.
- TI-e, recorded PATs: `CredentialRepo` port, store capability `credentials`, contract suite, `store-sql`
  implementation first, then DynamoDB and Firestore with their generated index changes; PAT create, list,
  revoke on the page; `/token` exchange; `errtraq token pat create|list|revoke`; rate limiting. Decide the
  dedicated-resource question for least privilege before this slice.
- TI-f (optional): token exchange (c), and the `errtraq` preset `jwksUri` option (Q5).

Each slice ends with the standard gate (`pnpm typecheck`, `pnpm lint`, `pnpm test`), a JOURNAL entry, and an
ARCHITECTURE.md update only after the owner has approved the design.

## 8. Open questions for the owner

Q1. Is the first deliverable the operator-custody slice (KMS signing in the CLI, no service), or the service?
Recommended: both, in that order (TI-a then TI-b); TI-a is useful alone and de-risks the signer.

Q2. Do we accept recorded PATs (state, store dependency, whole-store grants for the issuer) or stay stateless
with short JWTs plus re-login? Recommended: stateless first (TI-b to TI-d); add PATs (TI-e) only if developers
find repeated login unacceptable. If yes, accept the weaker least-privilege story with a dedicated credentials
resource as the mitigation, rather than a longer-lived revocable-less JWT.

Q3. Orgs with no IdP and no proxy: accept "the operator mints (with KMS custody)" as the answer, or add a
local-account login (passwords/passkeys) to the issuer? Recommended: do not add accounts; document Cloudflare
Access one-time PIN or any proxy as the lowest-effort route.

Q4. How do we keep PAT holders honest without a user directory? Recommended: a PAT has a hard expiry (default 30 days,
maximum 1 year), is bound to its creator's org and ceiling at creation, and its exchange re-applies the
issuer's current `grants` to the creator's recorded claims only when the creator re-authenticates; a removed
IdP user is therefore cut off at PAT expiry or by an admin revoke, and the listing page makes the admin
revoke possible (admin = a `grants` entry with an extra issuer-only scope such as `issuer:admin`, never an API scope).
State this limit in the docs.

Q5. Should the `errtraq` preset gain `jwksUri` so rotation needs no API redeploy? Recommended: no for now; inline
keys keep the API independent of the issuer. Revisit when rotation redeploys prove painful.

Q6. One issuer per stack and per org policy, or multi-tenant? Recommended: one per stack; the issuer's `grants`
already express several orgs.

Q7. Where does the issuer live on the domain? Recommended: its own origin (`tokens.<domain>`), never a path
on the API origin, for cookie and CSP isolation.

Q8. Token ceiling: allow the issuer to mint `erasure:*` and `alerts:*` scopes? Recommended: default `maxScopes`
to `event:read` and `event:write`, with others opt-in per `grants` entry, because erasure is destructive.

Q9. Default and maximum lifetime at the issuer? Recommended: default 1 h, maximum 24 h (below the verifier's
cap and the errtraq preset's 90 days); the CLI refreshes rather than the issuer minting long tokens.

Q10. Cloudflare and standalone custody (`signer-secret`) accepted as weaker than KMS? Recommended: yes, documented,
since Workers has no KMS; the operator can instead keep minting with a KMS key from their machine for those stacks.

## Appendix: repository references

- Verifier and issuers: `packages/http/src/jwt.ts`; settings and presets `packages/core/src/auth-settings.ts`
  (`API_SCOPES`, `ERRTRAQ_ISSUER_PREFIX`, `notBefore`).
- Signing: `packages/core/src/errtraq-jwt.ts` (`mintErrtraqJwt`, `signJwt`); CLI `packages/cli/src/token.ts`.
- `whoami` route (`packages/http/src/release-routes.ts`) is how clients and the UI read the principal's scopes.
- Role precedent: `bootstrap` in `packages/platforms/aws-lambda/src/stack.ts` and ARCHITECTURE.md "Deployed bootstrap".
- UI sign-in: `packages/ui/src/auth/`; `.agents-docs/WEB_UI_DESIGN.md` "Authentication".
- Ports: `KV` and `MetaRepo` in `packages/core/src/ports.ts`.
