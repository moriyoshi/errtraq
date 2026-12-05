# Token issuer: design proposal (machine-to-machine)

Status: proposal, revised 2026-11-29; owner decisions D1 to D8 in section 1 settle placement, client authentication,
registry, order and lifetimes. Design only so far: no code, stack or infra change accompanies this document, and `ARCHITECTURE.md` is not
edited until a slice lands.

The first draft (eb8419a) designed a human sign-in service (OIDC relying party, proxy sign-in, token page, `errtraq
login`, personal access tokens). The owner's answers made the issuer mechanical-only, so that draft's human flows are
removed here, not deferred. The retained parts are the signer port and KMS custody, the `errtraq` preset trust model,
least privilege, one issuer per stack and the issuer's own origin.

## 1. Decisions (owner, 2026-11-29)

- D1. Placement: a new `issuer` function role (the recommendation of the first draft, accepted). It is not a route on
  the API function and not a separately deployed service.
- D2. Purpose, verbatim: "The user should want to integrate issuer invocation in their applications so that they can
  supply fresh tokens to the applications."
- D3. Sign-in and token kind, verbatim: "It's for the mechanical use only." Consequence: no human sign-in of any
  kind (no OIDC relying-party web flow, no proxy-assertion sign-in, no token page, no cookies, no CSRF surface, no
  `errtraq login`, no personal access tokens). Every caller is application code.
- D4. Why a companion issuer at all: the API already trusts any OIDC issuer, but many users have no IdP that issues
  machine tokens (cloud workload identities exist only on their platform, AWS IAM roles have no OIDC token for an
  arbitrary audience, corporate IdPs are often set up for people only). The issuer lets Errtraq work with no separate
  IdP; trusting an external IdP stays available for teams that have one.
- D5. Client authentication: `private_key_jwt` (RFC 7523) as the baseline, plus workload identity through token
  exchange where the platform provides it (section 4.6 as recommended); `client_secret` only as an explicit opt-in;
  no mTLS.
- D6. Client registry: the stack config (`tokenIssuer.clients`, section 5.1); no store-backed registry.
- D7. Order: TI-a (signer port and KMS custody) first, then TI-b (the issuer app with `private_key_jwt` on
  standalone, the fetch helper and `errtraq token fetch`).
- D8. Lifetimes, verbatim: "Depend on the configuration, 12h by default, considering the usage in SPAs." So the
  issuer-wide default is 12 hours, configurable per issuer and per client (this replaces the 15-minute default and
  1-hour per-client maximum proposed in sections 5 and 11; any hard cap is a configuration value). A browser cannot
  hold a client's private key, so the assumed SPA pattern is that the SPA's own backend calls the issuer and hands the
  token to the SPA; a stateless 12-hour token is revoked only by rotating the issuer key, which section 9 must state.
- D9. OIDC workload identity goes to the API directly. The owner, verbatim: "tokens issued as WI can directly be
  used already". GCP service-account ID tokens, Kubernetes service-account tokens and GitHub or GitLab CI tokens are
  OIDC JWTs that the API's `issuers` list verifies with `grants`; routing them through the issuer would only add a
  hop. So the issuer has no OIDC token exchange; the docs get one recipe per source instead. This narrows D5.
- D10. AWS IAM bridge included. The owner, verbatim: "that would be a nice addition. Include it in the plan". AWS
  roles have SigV4 credentials but no OIDC JWT, so the issuer accepts a signed, unsent `sts:GetCallerIdentity`
  request (signature covering an issuer-audience header), forwards it unchanged to a pinned STS endpoint, maps the
  returned role ARN to a configured client and mints the token. Before building it, check whether AWS now offers a
  native OIDC token for IAM principals (outbound identity federation); if it does, document that path as well and
  keep the bridge only where it is still needed.
- D11 (2026-11-30). Replay cache and rate limiting: "plan those later" (TI-f; not started).
- D12 (2026-11-30). mTLS: "opt-in". A future slice, off by default; the platform limits stay to be designed (Lambda
  function URLs and Cloud Run have no native client-certificate auth, so on those it means a trusted front end that
  forwards the verified certificate, like `proxyAuth`; standalone and Kubernetes can terminate TLS themselves).
- D13 (2026-11-30). `client_secret` method and a store-backed client registry: open. The owner asked for elaboration;
  the trade-offs given were a long-lived bearer secret (only for clients that cannot sign a JWT) and runtime
  registration at the cost of store access for the issuer, a new repository on every store and an admin API.
  Decided the same day: `client_secret` is added as an explicit per-client opt-in (owner: "Add as opt-in"; hash-only
  storage, documented as the weakest method); the client registry stays in the stack config (owner: "Stay with stack
  config"). The `client_secret` part is done (TI-f1, 2026-11-30): see section 4.2.1.

- D14 (2026-12-06). D3 narrowed: the owner chose built-in GitHub sign-in for the web UI, served by this issuer behind
  an opt-in `tokenIssuer.signin` block with its own `/signin` routes. The machine endpoints keep every rule above.
  Design and slices: `GITHUB_SIGNIN_PLAN.md`.

Carried over from the first draft and still in force as design constraints (not owner-decided questions): one issuer
per stack, own origin, the API trusts the issuer only through the existing `errtraq:<stack>` preset with inline JWKS
(never fetched), the API never depends on the issuer at request time, ES256, least privilege.

## 2. Current state (as of AUTH-a)

Sources: ARCHITECTURE.md "Sign-in (UI-e, AUTH-a)" and "Stack configuration + infra abstraction"; JOURNAL.md
"2026-11-26 AUTH-a: a JWT-only API"; `docs/content/docs/auth/*.mdx`; `packages/core/src/errtraq-jwt.ts`,
`auth-settings.ts`; `packages/http/src/jwt.ts`; `packages/cli/src/token.ts`.

The API turns a Bearer JWT into a `Principal` (`orgId`, `scopes`); routes read only those. There is no user table,
no opaque token and no server-side token record. A JWT is accepted from an issuer in the platform's `issuers: [...]`
(exact `iss` selection, no fall-through): a generic OIDC IdP with `grants` (claim to org and scopes), the
`github-actions`, `gitlab` and `supabase` presets, or the `errtraq` preset (issuer `errtraq:<stack name>`, audience
`errtraq`, ES256, inline `jwks`, `org` plus a space separated `scope` claim from `API_SCOPES`, `iat` required,
lifetime capped by `maxLifetimeSec`, default 24 h, at most 90 days).

How machine callers get a token today:

| Caller | Today | Pain |
|---|---|---|
| CI on GitHub Actions or GitLab | The job fetches its provider token and passes it; the preset's `grants` map claims to org and scopes. | Scope and org rules live in the API's stack config; the provider token is the credential itself (audience and lifetime are the provider's). |
| CI elsewhere (Jenkins, CircleCI, Buildkite, cron box) | A minted Errtraq JWT, long-lived. | "A static secret that cannot be revoked" (errtraq-keys.mdx). |
| An application backend (tests, release tooling, ops scripts) | Same: a minted JWT, or an IdP token if the IdP issues a usable audience and `alg`. | The application has to be handed a long-lived token. There is no way to ask for a fresh one. |
| `sentry-cli` in a release script | `SENTRY_AUTH_TOKEN` must be a JWT; the client sends it unchanged as Bearer and cannot refresh. | The script must obtain a token before it runs `sentry-cli`; nothing provides it. |
| Operator minting | `errtraq keys generate` writes a 0600 private JWK; `token mint --key <file>` signs locally. | The private key sits on laptops and in CI secret stores; anyone holding it mints any org and scope for up to 90 days. |
| Revocation | Key rotation or the issuer-wide `notBefore`. | Nothing per client. |

## 3. Goals and non-goals

Goals:

- G1. Application code obtains a fresh, short-lived Errtraq API JWT by calling the issuer programmatically, then
  calls the Errtraq API with it. The integration is one HTTP call (or one helper call), usable from backends, CI
  jobs, scripts and release tooling that drives `sentry-cli`.
- G2. The caller proves who it is without anyone distributing a long-lived Errtraq JWT, and where the platform offers
  workload identity, without holding any stored secret at all.
- G3. The signing key is held by a managed key service where the platform has one, never by a person.
- G4. Access rules reuse the `grants` model and scope vocabulary (`API_SCOPES`): one mental model. A verified client
  identity maps to one org and a scope ceiling; the token is never broader.
- G5. The API stays stateless and unchanged: it verifies a JWT against the `errtraq` preset. No per-request lookup,
  no dependency of the API on the issuer being up.
- G6. Prefer a stateless issuer. State (a store or KV) only where a security property needs it and is opt-in.

Non-goals:

- No human interface of any kind (decision D3). Humans who want a token use the existing paths: the IdP in the UI,
  `errtraq token mint` (operator).
- No user, password, MFA or account model. A client record is a credential binding, not a profile.
- No change to the API's verification, the proxy path or `grants`; no opaque tokens on the API.
- No fine-grained per-project scopes (the vocabulary is org plus the six scopes).
- No multi-stack federation: one issuer serves one stack.
- The issuer is not a general OAuth authorization server: it implements the token endpoint for machine grants only
  (no authorization endpoint, no refresh tokens, no consent, no dynamic client registration).

Lifetime (derived): access JWTs are short by default (section 5.4); with no refresh tokens the caller simply asks
again, which is the point of the service.

## 4. How a client authenticates to the issuer (the central question)

The issuer needs to answer one question per request: which registered client is this, provably, right now? Four
families of answer. For each: what the application holds, what the issuer stores, rotation, revocation, and which
Errtraq platforms can verify it, with how it is tested offline (the repo's default lane has no daemons, network or
credentials).

### 4.1 (a) OAuth 2.0 client credentials with `private_key_jwt` (RFC 7523, RFC 7521, OIDC Core 9)

Request: `POST /token`, `grant_type=client_credentials`, `client_assertion_type=
urn:ietf:params:oauth:client-assertion-type:jwt-bearer`, `client_assertion=<JWT>`. The assertion is signed by the
client's private key with `iss = sub = client_id`, `aud =` the issuer's exact token endpoint URL, `exp` within 60
seconds of `iat` (cap, with 30 s clock skew), and a `jti`.

- Application holds: a private key (an ES256 JWK or PEM) and its `client_id`. Signing is a few lines with WebCrypto
  (the helper in section 6.3 does it); a KMS-held client key works too (the same `TokenSigner` port, section 7).
- Issuer stores: the public JWK(s) per client, as data. No secret. Leaking the issuer's config leaks nothing usable.
- Rotation: add the new public key to the client's `jwks` (`kid` required once there are two), deploy the issuer,
  switch the application, remove the old key. No coordination window beyond the two deploys. Because the issuer reads
  its config at startup, this is a redeploy of the issuer only (not the API).
- Revocation: remove the client (or key) from config and redeploy; effective for the next `/token` call. Tokens
  already issued live until `exp` (section 5.4); emergency cut-off is the API issuer's `notBefore`.
- Replay: an assertion is a bearer credential for at most 60 s. Without a replay cache, an attacker who captures one
  (needs TLS interception or a log leak) can mint tokens inside that window. Optional `jti` replay cache via KV
  (`increment` returns 1 on first sight, TTL = remaining assertion lifetime): section 8.
- Platforms: all. Pure WebCrypto verification with the existing verifier (`packages/http/src/jwt.ts`, ES256, no
  `none`, no HS*), so it runs on Workers, Lambda, Cloud Run and standalone. Fully offline testable.
- Weakness: the application must protect a private key; this is a stored secret, merely not one the issuer holds.
  Cheap to use from code, awkward from plain `curl` (cannot sign): use the helper or `errtraq token fetch`.

### 4.2 (b) Client secret (`client_secret_post`, `client_secret_basic`)

Request: `POST /token`, `grant_type=client_credentials`, `client_id`, `client_secret` (body or HTTP Basic).

- Application holds: a 256-bit random secret. The simplest possible integration, works from `curl` and any OAuth
  library.
- Issuer stores: a SHA-256 hash of the secret in config (high entropy, so unsalted hash is adequate), compared in
  constant time. Leaking the config does not leak the secret, which makes this less bad than a plaintext stored
  secret; but it is still a bearer secret on every request, so any request log or proxy leak is a full compromise
  (no short assertion window).
- Rotation: the client entry takes a list of hashes, so old and new overlap; deploy the issuer, switch the
  application, remove the old hash.
- Revocation: as (a).
- Platforms: all; offline testable. Weakest security; recommended only as an explicit opt-in per client for
  environments with no other option (section 4.6).

#### 4.2.1 As built (TI-f1)

- Config: `auth: { method: "client_secret", secretHash: "sha256:<64 lowercase hex>" }`, one string (not the
  `sha256: [..]` list sketched above): exactly one method per client, and rotation is replacing the hash and
  redeploying the issuer (a second client entry gives an overlap when one is needed). A plain secret, uppercase or short
  hex, a list and extra keys fail validation; the message never echoes the value.
- Hash choice: unsalted SHA-256 of the secret as UTF-8. The secret is 32 bytes from `crypto.getRandomValues` (43
  base64url characters), so the search space is 2^256 and neither a salt nor a work factor adds anything; a slow
  password hash (bcrypt, scrypt, argon2) is unavailable on Workers and would be a per-request CPU cost. It is
  wrong for human-chosen secrets, which the minimum length keeps out: the issuer refuses a presented secret under 32 or
  over 256 characters as `invalid_client`, and the CLI only ever issues 43. `hashClientSecret`,
  `generateClientSecret` and `CLIENT_SECRET_HASH_PATTERN` live in `packages/core/src/client-secret.ts` so the CLI and
  the issuer cannot disagree.
- Wire: `client_secret_basic` (RFC 6749 2.3.1, id and secret form-urlencoded before Base64) and `client_secret_post`.
  Credentials for two methods, or both secret locations, are `invalid_request` (the app counts the authenticators whose
  `applies` is true). A `client_id` in the body that differs from the Basic id is `invalid_client`. Failed Basic attempts
  also carry `WWW-Authenticate: Basic realm="token"` (RFC 6749 5.2). Metadata lists `client_secret_basic` and
  `client_secret_post`.
- Verification: the presented secret is hashed and compared with `timingSafeEqual` (the identity proxy's helper, which
  hashes both sides again) against the client's hash, or a stand-in hash for an unknown client or an out-of-range
  length, so unknown client, wrong secret and short secret cost the same and answer the same generic `invalid_client`.
  The audit line records the client and `method: "client_secret"`, never the secret or the header.
- Tooling: `errtraq token secret generate` (prints the secret once and the config line), `errtraq token fetch --method
  client-secret --secret-env NAME` (never a flag), and `clientSecret` / `secretIn` on `@moriyoshi/errtraq-token-client`.

### 4.3 (c) Cloud and CI workload identity (no stored secret)

The workload already has a platform-issued identity; the issuer verifies a proof of it and maps it to a client by
policy. The application holds nothing it must manage. Several concrete verifiers:

| Proof | Request shape | Issuer verifies | Mapping key |
|---|---|---|---|
| GitHub Actions OIDC token | RFC 8693 token exchange: `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token=<JWT>`, `subject_token_type=urn:ietf:params:oauth:token-type:jwt` | JWT signature against GitHub's JWKS, `iss`, `aud` = the issuer's URL (the job requests the token with `audience=<issuer url>`) | claims: `repository`, `ref`, `environment`, `job_workflow_ref` |
| GitLab CI `id_tokens` | same | same, GitLab's JWKS, configured `aud` | `project_path`, `ref`, `environment` |
| Kubernetes projected service-account token | same | cluster OIDC JWKS (inline or discovery), audience requested in the pod's projected volume | `sub = system:serviceaccount:<ns>:<sa>` |
| GCP ID token (metadata server, Cloud Run, GKE workload identity) | same, `subject_token_type=...:id_token` | Google's JWKS, `aud` = the issuer's URL, `email` / `sub` of the service account | service account email |
| AWS IAM (Vault-style) | `grant_type=token-exchange`, `subject_token_type=urn:errtraq:token-type:aws-sts-get-caller-identity` (a custom type: no standard exists), subject token = the base64 JSON of a SigV4-signed `sts:GetCallerIdentity` request (method, URL, headers, body) | the issuer forwards that signed request to the pinned STS endpoint and reads the ARN back; the signed headers must include `X-Errtraq-Issuer-Audience: <issuer url>` (Vault's `X-Vault-AWS-IAM-Server-ID` pattern), so a request signed for another service cannot be replayed here | the assumed-role ARN (role, not session), account id |
| Any other OIDC IdP | same | the generic `issuers` entry shape (`issuer`, `audience`, `jwks`/`jwksUri`) | any claim |

- Application holds: nothing stored. A GitHub job fetches its token from the runner (`ACTIONS_ID_TOKEN_REQUEST_URL`
  with `audience`), a pod reads the projected file, a Cloud Run service calls the metadata server, a Lambda or EC2
  workload signs a `GetCallerIdentity` request with its role credentials.
- Issuer stores: the trusted issuer entries and, per client, the claim or ARN match (exact values; no wildcards on
  ARN session names, `repository` globs only as an explicit `prefix` form). No secret. JWKS inline or `jwksUri`
  (cached, rate-limited refetch, fail closed: the existing verifier's behavior).
- Rotation: nothing for the application; the provider rotates its keys and the verifier follows `jwksUri`. Policy
  changes (a repository renamed) are config edits.
- Revocation: remove or narrow the match and redeploy the issuer; the provider's token lifetime (minutes to an hour)
  bounds the window for an already-obtained proof.
- Platforms: the JWT proofs need only the existing verifier plus, for `jwksUri`, an outbound fetch (any platform
  with egress). Offline tests use a local JWKS and `errtraq dev`'s dev OIDC provider, exactly like the preset tests.
  The AWS method needs an outbound call to STS: offline tests use a fake STS endpoint (the same pattern as the AWS
  adapters' fake endpoints); a real STS lane is opt-in. Variant worth checking before relying on it (unverified here):
  a Lambda function URL with `AWS_IAM` auth lets AWS verify SigV4 at the edge and hands the caller identity to the
  function, removing the outbound STS call, but it fixes the issuer's front door to a function URL and excludes a CDN
  in front. Decided in TI-d: rejected, see 4.3.1.
#### 4.3.1 AWS: native token research and the bridge as built (TI-d, 2026-11-30)

Research (STEP 0, read on 2026-11-30). AWS now has a native OIDC token for IAM principals, "IAM outbound identity
federation": the STS API `GetWebIdentityToken` returns a signed JWT for the caller, with the audience the caller names.
It is the replacement of the premise in D4 ("AWS IAM roles have no OIDC token for an arbitrary audience").

- Announced 2025-11-19 ("AWS IAM enables identity federation to external services using JSON Web Tokens"), available
  in all commercial, GovCloud (US) and China Regions per that post; added in the European Sovereign Cloud on
  2026-08-18. The pages do not use the words "generally available"; they describe it as available with no preview
  label, which is the only basis for treating it as GA here. Sources:
  https://aws.amazon.com/about-aws/whats-new/2025/11/aws-iam-identity-federation-external-services-jwts ,
  https://aws.amazon.com/blogs/aws/simplify-access-to-external-services-using-aws-iam-outbound-identity-federation ,
  https://aws.amazon.com/about-aws/whats-new/2026/08/aws-iam-european-sovereign-cloud/ .
- Per account, opt-in: `aws iam enable-outbound-web-identity-federation` (or the console, IAM Account settings) returns
  the account-specific issuer URL, `https://<id>.tokens.sts.global.api.aws`; the caller needs `sts:GetWebIdentityToken`
  (conditions `sts:IdentityTokenAudience`, `sts:DurationSeconds`). The API is not on the global STS endpoint: call a
  regional one. Parameters: `Audience` (1 to 10 values; the token's `aud`), `SigningAlgorithm` (`RS256` or `ES384`,
  required), `DurationSeconds` (60 to 3600, default 300), optional tags and `SubjectMode`/`Scope`.
  https://docs.aws.amazon.com/STS/latest/APIReference/API_GetWebIdentityToken.html ,
  https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_outbound_getting_started.html .
- Token: `iss` the account issuer, `aud`, `sub` (the caller's IAM ARN by default), `iat`, `exp`, `jti`, and the
  namespaced claim `https://sts.amazonaws.com/` with `aws_account`, `source_region`, `principal_id`, `principal_tags`,
  `org_id` and session context. Discovery and keys at `<issuer>/.well-known/openid-configuration` and
  `/.well-known/jwks.json`, cached by `max-age` (1 hour for the keys).
  https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_outbound_token_claims.html .
- Unclear in the pages read: (1) whether `sub` of an assumed-role session is the role ARN
  (`arn:aws:iam::<acct>:role/<name>`, as the sample shows) or the session ARN; the claims page says only "ARN of the
  IAM principal that requested the token" for `sub` and states explicitly that `principal_id` is the role ARN, not
  the session ARN. (2) Whether a `GetWebIdentityToken` JWT carries a `typ` header or `at+jwt`; not stated. (3) A
  precise statement of "generally available" (above). The recipe therefore tells operators to decode one real token
  and confirm `sub` before writing the grant. Not tested against real AWS.
- Verifier fit: Errtraq's verifier accepts RS256, ES256, PS256; AWS's ES384 is not supported, so the recipe asks for
  `RS256`. The grant matches a top-level claim, so `sub` (not the namespaced `principal_id`) is the grant claim.

Decision: both. The API's `issuers` trusts these tokens directly like any workload identity (D9; the recipe is in
`docs/content/docs/auth/machine-clients.mdx` and a test with an AWS-shaped token is in
`packages/testing/src/aws-outbound-federation.test.ts`). The bridge is still built because the feature needs an
account-level opt-in, an API that must reach the AWS issuer URL for discovery, and a per-account issuer entry in the
API config (one `issuers` entry and grant per account, edited in the API), whereas the bridge keeps AWS clients in the
issuer's registry with the other machine clients, works in accounts or partitions where the feature is not enabled, and
needs no change to the API's trust. An operator on a supported account who prefers the native token loses nothing.

The bridge as built:

- Client: `@moriyoshi/errtraq-token-client/aws-iam` (`createAwsIamAssertion`, `fetchErrtraqTokenWithAwsIam`,
  `awsIamTokenSource`, `awsCredentialsFromEnv`) signs a POST `Action=GetCallerIdentity&Version=2011-06-15` to
  `https://sts.<region>.amazonaws.com/` with `packages/aws-signing` (SigV4, all headers signed), including the signed
  header `x-errtraq-issuer: <token endpoint URL>`. The assertion is base64url JSON `{method, url, headers, body}`, sent
  as `client_assertion` with `client_assertion_type=urn:errtraq:params:client-assertion-type:aws-sigv4-get-caller-identity`
  to the normal `client_credentials` endpoint (not RFC 8693 token exchange as the table above first sketched: no
  `client_id` or subject token is needed, and the type is Errtraq's own). Credentials: the standard environment
  variables or a function (the CLI resolves the whole SDK chain, so container, instance, SSO and profile credentials
  work there); the helper itself does not call the container or instance metadata services. The secret key is never in
  the assertion; the session token is only the signed `x-amz-security-token` header.
- Issuer (`packages/http/src/aws-iam-auth.ts`): exact POST, exact body, exact URL string from the allowlist
  `tokenIssuer.awsIam.stsRegions` (an explicit list, required with an `aws-iam` client; never a client-chosen URL),
  the credential scope's region equal to the endpoint's and its service `sts`, `host`, `x-amz-date` and
  `x-errtraq-issuer` in `SignedHeaders`, only the five known header names accepted (host, content-type, x-amz-date,
  x-amz-security-token, x-errtraq-issuer), every header sent signed, the audience header equal to the token endpoint,
  size bounds (6000 characters of assertion, 16 headers, 4096 per value, 16 KB of STS answer), `x-amz-date` at most 60
  seconds old and 30 seconds ahead (STS itself tolerates about five minutes: its "Signature expired" errors state
  "- 5 min", the AWS pages read do not state the figure, so the issuer's window is deliberately tighter). Then it
  forwards unchanged (no redirects, 5 second timeout; the only outbound call and no AWS credentials of its own), reads
  `Arn` and `Account` from the XML (an account that disagrees with the ARN is refused) and maps it. STS 4xx is
  `invalid_client`; STS 5xx, a timeout or an unparseable answer is a 500 `server_error` (fail closed, never a token).
- Mapping: `tokenIssuer.clients[].auth = { method: "aws-iam", account, role }`, matching
  `arn:aws:sts::<account>:assumed-role/<role>/<session>` on account and role. `sessionName` pins one exact session
  (no wildcard; a pinned client wins for its session, the role-wide client takes the rest, at most one client per
  identity). `user` (name with path) instead of `role` maps `arn:aws:iam::<account>:user/<user>` and exists only when
  written out; the root user, federated users and everything else map to nothing. Role names, not ARNs, are
  configured, so a path in a role ARN cannot make two roles look alike.
- Replay: inside the date window (60 seconds) a captured assertion can be replayed, but only against this issuer (the
  audience header is signed, and a request signed for another audience is refused before STS is called). There is no
  `jti` in a SigV4 request and no replay cache in the issuer, so a per-request nonce would need the KV cache:
  recorded under TI-f together with the `jti` cache. Residual risk and TLS-only transport as for `private_key_jwt`.
- Lambda function URL `AWS_IAM` variant (Q10): rejected. It would make AWS verify the caller at the edge and remove
  the STS call, but (1) it fixes the issuer's front door to a Lambda function URL: no custom domain or CDN in front, no
  non-AWS client, and the same issuer could not serve `private_key_jwt` clients since the edge would demand SigV4 from
  all; (2) the caller's identity would arrive in the Lambda event, outside the Web-standard `Request` the shared
  issuer app takes, so it needs a Lambda-only path through the handler; (3) it exists on one of five platforms,
  while the bridge works on every platform with egress to STS; (4) access would be an IAM resource-policy matter
  (`lambda:InvokeFunctionUrl`), a second registry beside `tokenIssuer.clients`. `settings.issuer.urlAuth: "AWS_IAM"`
  stays refused, with the message naming the aws-iam client method.

- Note on overlap: for GitHub Actions and GitLab the API already trusts the provider preset directly. The exchange
  adds value only where the owner wants (1) one policy and one audit point for all machine access, (2) an Errtraq
  token that is narrower and shorter than the provider token, (3) the same flow for providers with no preset. It is
  therefore not required for those two providers; the first slice of workload identity should be the ones with no
  preset (Kubernetes, GCP, AWS).

### 4.4 (d) mTLS client certificates (RFC 8705)

- Application holds: a client certificate and key. Issuer stores: the certificate subject or SPKI thumbprint per
  client. Rotation: certificate lifecycle (CA or self-issued with overlap); revocation: remove the entry (CRL/OCSP
  only if a CA is used, which this design does not build).
- Platforms: poor. TLS terminates at the platform edge, so the issuer sees only forwarded headers: AWS Lambda
  function URLs do not do client certificates (API Gateway or ALB would, which changes the platform shape), Cloud Run
  needs a load balancer with mTLS, Cloudflare needs API Shield and then reads `request.cf.tlsClientAuth`, standalone
  needs the process to terminate TLS itself. The verification is a trusted header from infrastructure the stack
  config cannot assert, so it is not offline-testable beyond a unit test of the header parser.
- Verdict: not recommended; defer unless an owner has an existing mTLS fleet. Everything it provides, (a) gives with
  less infrastructure.

#### 4.4.1 As designed and built (TI-g, 2026-11-30)

Owner decision D12: "opt-in". mTLS is a per-client method, off unless a client names it, and a stack without such a
client behaves exactly as before. Two RFC 8705 methods are offered:

- `tls_client_auth` (PKI): the TLS layer validated the certificate chain to a CA the operator configured; the client
  entry then pins which certificate it is: `subjectDn` (RFC 2253 string) or one of `sanDns`, `sanUri`, `sanEmail`,
  and optionally `issuerDn` (needed when several CAs are trusted, so that one CA's `CN=ci` is not another's).
  `{ method: "tls_client_auth", subjectDn?, sanDns?, sanUri?, sanEmail?, issuerDn? }` with at least one of the first
  four.
- `self_signed_tls_client_auth`: no CA; the entry lists SHA-256 thumbprints of the accepted certificates (up to 5, so a
  rotation overlaps): `{ method: "self_signed_tls_client_auth", certificateSha256: ["<64 hex>"] }`. Deviation from RFC
  8705, which registers the certificate's public key as a JWK: pinning the certificate thumbprint works on every
  platform that can offer the method (Cloudflare exposes the fingerprint, not the key) and a key-only rotation is
  just a second thumbprint. Possession of the key is proven by the TLS handshake itself.

Where the chain is verified. The core and http code contain no X.509 parser (Web APIs only), so neither method
validates a chain there; the chain check belongs to the TLS terminator, as RFC 8705 section 2.1 intends. The platform
hands the app a normalized `ClientCertificate` (`chainVerified`, subject and issuer DN, SANs, SHA-256 fingerprint,
validity) through a separate, typed channel (`IssuerAppOptions.peerCertificate`), never from request headers. The
authenticator takes it from there: the `client_id` form parameter is required and selects the entry (a certificate is
never searched across clients), the entry's method must match, PKI needs `chainVerified`, validity is re-checked
against `now` (no skew), then the DN or SAN or thumbprint must match. Every failure is the generic `invalid_client`.
The method applies only when a verified certificate is present and the request carries no other client credential
(an `Authorization` header, `client_assertion*` or `client_secret`), so a client that authenticates another way over an
mTLS listener is not disturbed.

Per platform (the trust mechanism decides):

| Platform | Decision | Trust mechanism |
|---|---|---|
| standalone | accepted | the issuer terminates TLS itself: `tokenIssuer.tls { certFile, keyFile, clientCaFile? }`, Node `https` with `requestCert`; `chainVerified` is the TLS stack's own `authorized` against exactly `clientCaFile` (never the system roots) |
| Cloudflare | accepted | `request.cf.tlsClientAuth`, filled by the edge from the handshake; a client cannot set it. PKI needs `certVerified === "SUCCESS"` and `certRevoked !== "1"`. The edge exposes no SANs, so SAN entries never match there (use `subjectDn`); the operator must enable mTLS on the issuer host (a WAF rule may or may not block certificate-less requests: the issuer refuses them itself) |
| Kubernetes | accepted, implemented (K8s-g, 2026-11-30) | the issuer pod terminates TLS itself (`tokenIssuer.tls { clientCa?, expose? }`): the chart mounts a `kubernetes.io/tls` Secret and the client CA (ConfigMap or Secret) into that pod only, and the exposure passes TLS through (Gateway API `TLSRoute`, `LoadBalancer` or `NodePort` Service); a terminating Ingress is refused. Same `issuerTlsOptions` and `peerCertificateFrom` as standalone, shared as `@moriyoshi/errtraq-issuer-tls`; the files are re-read every minute. An ingress that verifies and forwards a certificate header stays refused (below) |
| AWS Lambda function URL | refused | no client-certificate support. API Gateway HTTP API mTLS fills `requestContext.authentication.clientCert` (not forgeable), but it changes the platform shape (custom domain, truststore in S3, disabled default endpoint) and hands over a PEM that needs an X.509 parser; follow-up if asked |
| Cloud Run | refused | an external HTTPS load balancer with mTLS can forward certificate headers, but nothing in the stack can prove that the load balancer is the only path to the service (a `run.app` URL or another ingress route reaches it without the header being set by Google) |

A forwarded certificate header is never trusted: there is no code path that reads one. A reverse proxy cannot sign a
header the way `proxyAuth` assertions are signed, and "the proxy is the sole network path" is something the stack
config cannot assert, so a header-forwarding mode is not offered at all. Refusal at configuration time: stack
validation of every platform other than standalone, Cloudflare and Kubernetes rejects these two methods (Kubernetes accepts them
only with `tokenIssuer.tls`, and refuses an Ingress for such an issuer), and `createIssuerApp` throws at initialization
when a client uses them but the platform supplied no certificate source (so a Lambda or Cloud Run issuer, or a
Kubernetes issuer without `ERRTRAQ_ISSUER_TLS`, cannot start with them).

Audit: the log line carries `method`, `client` and the certificate's SHA-256 fingerprint and, for `tls_client_auth`,
the matched subject DN; never the certificate body or a chain. Metadata lists `tls_client_auth` and
`self_signed_tls_client_auth` in `token_endpoint_auth_methods_supported` and `tls_client_certificate_bound_access_tokens:
false`.

Out of scope: certificate-bound access tokens (`cnf` `x5t#S256`). They also need the API to compare the presented
certificate on every request, which makes it a TLS terminator too; the issued tokens stay bearer tokens like the other
methods'. CRL and OCSP are not consulted by Errtraq; revocation is "remove the entry" (and, on Cloudflare, the edge's
`certRevoked`). Replay of a certificate is not a threat in itself (the handshake proves key possession), but a stolen
private key mints tokens inside the client's ceiling until the entry is removed, like any other method.

### 4.5 Comparison

| | Application holds | Issuer stores | Rotation | Revocation | Offline-testable | Platforms |
|---|---|---|---|---|---|---|
| (a) `private_key_jwt` | private key | public JWK | add key, deploy issuer | remove entry, deploy | yes, fully | all |
| (b) client secret | secret | hash | overlap list, deploy | remove entry, deploy | yes, fully | all |
| (c) workload identity | nothing | trust rule | provider's | remove rule, deploy | JWT: yes; AWS: fake STS | all with egress (AWS method: STS reachable) |
| (d) mTLS | cert and key | cert thumbprint | cert lifecycle | remove entry | no (header trust) | poor |

### 4.6 Recommendation

A combination, delivered in this order, with every method selectable per client:

1. `private_key_jwt` (a) as the baseline and the first slice: works on every platform, needs no network at
   verification time, stores only public keys, and its short assertion window beats a bearer secret. It is the
   method documented first and the one the helper implements.
2. Workload identity (c) only where no OIDC JWT exists: the AWS IAM method (D10). OIDC workload identities
   (Kubernetes, GCP, GitHub, GitLab, any OIDC IdP) are trusted by the API directly through `issuers` (D9), with
   documented recipes; the issuer does no OIDC token exchange.
3. `client_secret` (b) as an explicit per-client opt-in (`method: "client_secret"`), documented as the weakest
   choice, for `curl`-only scripts. Off unless a client names it.
4. mTLS (d): opt-in per client (D12), standalone, Kubernetes and Cloudflare only: section 4.4.1.

Decided by the owner (D5 as narrowed by D9 and D10); the design keeps the methods behind one `ClientAuthenticator` interface
(`authenticate(request) -> { clientId, evidence } | refusal`) so that adding one never touches policy or signing.

## 5. Client registry and policy

### 5.1 Where clients are declared

In the stack config, as data, the way `issuers` and `grants` are declared today: a `tokenIssuer.clients` list.
Stateless, versioned with the stack, reviewable in a pull request, needs no store and no CRUD interface. The cost:
adding or removing a client is a deploy of the issuer function (only that function; the API is untouched). That is
acceptable for machine clients, which change at the pace of infrastructure. Config size: the issuer's own env budget
applies (the API's `ERRTRAQ_AUTH_CONFIG` 3072 byte budget is not involved, since the issuer gets its own config);
a P-256 public JWK is about 200 bytes, so the issuer's config should be deliverable as a file or secret-source value
when large (the platform's existing external-delivery rule), and the slice states the measured limit.

Store-backed registry (clients created and revoked at runtime through an admin API, a `ClientRepo` port with a store
capability, the shape the first draft gave `CredentialRepo`): rejected for now. It adds a store dependency and, on
binding-presence platforms, whole-store access for the issuer (section 8), plus an admin surface to authenticate. It
becomes worth it only if client churn makes redeploys painful (Open question Q3). The authenticator interface keeps
that door open.

### 5.2 Entry shape (illustrative, not implemented)

```ts
tokenIssuer: {
  publicUrl: "https://tokens.example.com",        // own origin, never the API's; the assertion audience
  maxLifetimeSec: 3600,                           // issuer hard cap, must not exceed the errtraq issuer's own cap
  clients: [
    { id: "release-bot", org: "my-org", scopes: ["event:read", "event:write"], lifetimeSec: 900,
      auth: { method: "private_key_jwt", jwks: [/* public JWK, kid */] } },
    { id: "ci-prod", org: "my-org", scopes: ["event:write"],
      auth: { method: "oidc", issuer: "https://token.actions.githubusercontent.com", audience: "https://tokens.example.com",
              match: [{ claim: "repository", value: "acme/app" }, { claim: "ref", value: "refs/heads/main" }] } },
    { id: "batch", org: "my-org", scopes: ["event:read"],
      auth: { method: "aws-iam", accountId: "123456789012", roleArn: "arn:aws:iam::123456789012:role/batch" } },
    { id: "legacy-script", org: "my-org", scopes: ["event:read"],
      auth: { method: "client_secret", sha256: ["<hex>"] } },
  ],
}
```

For the generic `oidc` method one client entry may instead carry the existing `grants` array
(`{ claim, value, org, scopes }`) so that several workloads of one provider map to different orgs and ceilings with
the same entry shape operators already know; a static `org` and `scopes` is the degenerate single-grant case.

### 5.3 From verified identity to token

1. The authenticator yields a client (or refuses: `invalid_client`, 401).
2. Ceiling: the client's `org` and `scopes` (static, or the matching `grants` entry). One org per token, as
   `grants` already requires; a client never gets two orgs in one token.
3. Requested `scope` (space separated, optional): the token carries the requested set intersected with the ceiling;
   a request naming a scope outside the ceiling is `invalid_scope` (an explicit refusal, not silent narrowing). No
   `scope` parameter means the full ceiling.
4. Lifetime: the client's `lifetimeSec` (default 900 s, 15 minutes), reduced by an `expires_in`-style request
   parameter if smaller, and never above the client's `maxLifetimeSec` (default 3600) nor the issuer's
   `maxLifetimeSec` (hard cap 24 h, and not above the API's `errtraq` issuer cap: validated at stack time).
5. Defaults are least privilege: a client with no `scopes` listed is a configuration error (no implicit
   `event:*`); `erasure:*` and `alerts:*` must be named explicitly per client, because erasure is destructive.
6. Token claims: unchanged `mintErrtraqJwt` shape: `iss=errtraq:<stack>`, `aud=errtraq`, `sub=client:<id>`, `org`,
   `scope`, `iat`, `exp`, `jti`. Audit logs record `client`, `method`, `jti`, `org`, scopes, `exp`, and for workload
   identity the matched claim values (never a token, key or secret). `client_id` must not start with `errtraq:` and
   no assertion or subject token is ever valid at the API (different `iss` and `aud`).

### 5.4 State

The issuer is stateless by default: verification is signature plus config, issuance is signature plus clock.
Optional state, each off by default:

- `jti` replay cache for `private_key_jwt` assertions: a `KV.increment` with TTL, first-use only (get-then-delete is
  not atomic). Default off; the 60 s assertion window and `exp` check are the baseline.
- Per-client rate limiting: also a counter with TTL, if the repo's existing rate-limit approach is not reusable.

No per-token state, no listing: short lifetimes replace revocation (section 8).

## 6. Wire protocol

### 6.1 Endpoint

An OAuth 2.0 token endpoint (RFC 6749 section 3.2) so standard client libraries (any language's OAuth client
credentials flow, with `private_key_jwt` where the library supports it) work without Errtraq code:

- `POST {publicUrl}/token`, `Content-Type: application/x-www-form-urlencoded` (JSON rejected: one parser, no
  ambiguity), body at most a few KB.
- Grants: `client_credentials` (methods a and b) and `urn:ietf:params:oauth:grant-type:token-exchange` (method c).
- Success, 200, `Cache-Control: no-store`, `Pragma: no-cache`:

  ```json
  { "access_token": "<jwt>", "token_type": "Bearer", "expires_in": 900, "scope": "event:read event:write" }
  ```

  (`issued_token_type` added on token exchange, per RFC 8693.)
- Errors: RFC 6749 shapes (`invalid_request`, `invalid_client` with 401, `invalid_scope`, `unauthorized_client`,
  `unsupported_grant_type`), minimal bodies: nothing distinguishes "unknown client" from "bad proof" beyond
  `invalid_client`.
- `GET /.well-known/jwks.json`: the issuer's public keys, for tooling. The API does not fetch it.
- `GET /.well-known/oauth-authorization-server` (RFC 8414): optional metadata (`token_endpoint`,
  `token_endpoint_auth_methods_supported`, `grant_types_supported`), so OAuth libraries can configure themselves.
- No CORS (browsers are not clients), no cookies, no redirects, no HTML.

### 6.2 curl examples (documented)

Workload identity (no stored secret), GitHub Actions job requesting its OIDC token for the issuer's audience, then
exchanging it:

```sh
OIDC=$(curl -sH "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://tokens.example.com" | jq -r .value)
export SENTRY_AUTH_TOKEN=$(curl -s https://tokens.example.com/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d subject_token="$OIDC" -d subject_token_type=urn:ietf:params:oauth:token-type:jwt \
  | jq -r .access_token)
```

Client secret (method b, opt-in):

```sh
export SENTRY_AUTH_TOKEN=$(curl -s https://tokens.example.com/token -u "$CLIENT_ID:$CLIENT_SECRET" \
  -d grant_type=client_credentials -d scope="event:write" | jq -r .access_token)
```

`private_key_jwt` cannot be produced by `curl` alone (it must sign): use the helper or the CLI below.

### 6.3 Minimal client helper and CLI

A tiny TypeScript function, Web-standard only (`fetch`, WebCrypto, `TextEncoder`; no `node:*`, no dependencies), so it
runs in Node 22, Workers and browsers-as-tests. Proposed home: a small new package (Open question Q6) or `core`
if the owner prefers one fewer package; either way it depends on nothing but `core`'s ES256 signing helper.

```ts
// illustrative, not implemented
export async function fetchErrtraqToken(opts: {
  issuerUrl: string; clientId: string;
  auth: { privateKey: JsonWebKey; kid?: string } | { subjectToken: () => Promise<string>; subjectTokenType?: string } | { clientSecret: string };
  scope?: string[]; fetch?: typeof fetch; now?: () => number;
}): Promise<{ accessToken: string; expiresAt: number; scope: string[] }>;
```

Plus a caching wrapper (`tokenSource(opts)` returning `() => Promise<string>`, refreshing at 80 percent of the
lifetime with one in-flight refresh), which is what an application passes to its Errtraq client calls so that "fresh
tokens" is one line.

CLI: `errtraq token fetch` (the machine form: client id and key, secret or subject token from environment variables
or files, never arguments; prints the JWT only to stdout, diagnostics to stderr). A sentry-cli driven release script:

```sh
export SENTRY_AUTH_TOKEN=$(errtraq token fetch --issuer https://tokens.example.com --client release-bot \
  --key-file "$RELEASE_BOT_KEY" --scope event:write)   # key from a CI secret
sentry-cli releases new "$VERSION" && sentry-cli sourcemaps upload ... && sentry-cli releases finalize "$VERSION"
```

`sentry-cli` holds a static string and cannot refresh, so fetching must precede it and the token lifetime must
outlast the whole release step (set the client's `lifetimeSec` accordingly, or call `fetch` once per sentry-cli
invocation; the 15 minute default covers a normal release). No `errtraq login`, no keychain, no stored refresh
credential.

## 7. Key custody, signing, JWKS (retained from the first draft)

### 7.1 Signer abstraction

`signJwt` (core `errtraq-jwt.ts`) takes a private JWK. The issuer needs a `TokenSigner` port in core:
`{ kid: string; alg: "ES256"; sign(signingInput: Uint8Array): Promise<Uint8Array> }` returning the raw 64-byte JOSE
signature. `mintErrtraqJwt` gains a signer variant (the JWK path stays for `errtraq token mint --key`). Cloud KMS
ECDSA returns DER; the DER to raw r||s conversion lives in core as plain byte handling so it works on Workers.
Signing is per issued token, not per API request; KMS cost and latency are acceptable (cost not verified here). The
same port lets a machine client keep its own `private_key_jwt` key in KMS.

| Platform | Signer adapter | Key | Grant (least privilege) |
|---|---|---|---|
| AWS Lambda | `signer-aws-kms` | KMS `ECC_NIST_P256`, `SIGN_VERIFY`, `ECDSA_SHA_256`, `MessageType=RAW`; REST with `packages/aws-signing` (no SDK) | `kms:Sign` and `kms:GetPublicKey` on that one key, to the issuer function only. Module `infra/modules/aws/kms-signing-key`; the private half is not exportable. |
| Cloud Run | `signer-gcp-kms` | Cloud KMS `EC_SIGN_P256_SHA256`, `asymmetricSign` over the digest (REST, `packages/gcp-auth`) | `cloudkms.signerVerifier` (or a custom role with `useToSign` and `viewPublicKey`) on the key, bound to the issuer service account only. |
| Cloudflare Workers | `signer-secret` | ES256 private JWK as a Worker secret (no KMS on Workers) | Secret binding on the issuer Worker only. Weaker custody, documented. |
| Standalone | `signer-secret` / `signer-file` | The 0600 JWK file in `tokenDirectory` | File mode. |

A JWK in Secrets Manager or Secret Manager is the non-recommended fallback (exportable at runtime); `signer-secret`
reads it through the existing `SecretSource`.

### 7.2 Public keys and JWKS

The API trusts the issuer through the existing `errtraq` preset, unchanged: issuer `errtraq:<stack name>`, inline
`jwks`. With KMS the public key is a Terraform output (`aws_kms_public_key`, `google_kms_crypto_key_version`),
converted to a JWK with `kid` = thumbprint and passed to `issuers[].jwks` as a module-output reference, which the
infra abstraction already models. Rotation: a new key, both public keys listed (`kid` required), the issuer switches
`signer.kid`, the old key is removed after the longest token lifetime (now short: at most the issuer's
`maxLifetimeSec`), API redeploy as the cost of inline keys. A `jwksUri` option on the `errtraq` preset stays out
(Q7): it would weaken "never fetched" and tie the API's key refresh to the issuer.

### 7.3 Operator CLI custody

`errtraq token mint --signer aws-kms:<key arn>` / `gcp-kms:<key version>` signs with the same port using the
operator's own cloud credentials: removes the private key file from laptops with no service deployed. First slice
(TI-a) because it also proves the port and adapters offline.

## 8. Placement and stack config

Placement is decided (D1): a new `issuer` function role, like `bootstrap` (ARCHITECTURE.md "Deployed bootstrap";
AWS `awsLambda({ roles: [..., "issuer"] })`). Core always gives it its own physical function, never grouped into
`shared`; requirement rows state exactly what it holds; per-role bindings deliver only the signer and its config.
Unlike `bootstrap` it is HTTP-exposed. Rejected: a route on the API function (the API role would then hold the
signing grant, so a flaw in any API route could mint tokens for any org) and a separately deployed service outside
the stack (duplicates stack-config and infra machinery). App code: a Hono `issuer-app` in `packages/http`,
Web-standard APIs only, Workers-bundleable; signer adapters are separate packages depending on `core` only.

Stack config (illustrative):

```ts
awsLambda({
  roles: ["ingest", "api", "consumer", "cron", "issuer"],
  issuers: [{ preset: "errtraq", issuer: "errtraq:my-stack", jwks: fromModuleOutput(signerPublicJwks) }],
  tokenIssuer: { publicUrl: "https://tokens.example.com", maxLifetimeSec: 3600, clients: [/* section 5.2 */] },
});
stack({ signer: awsKmsSigner({ /* ... */ }) });
```

Validation rules added with the slice: the `errtraq` issuer entry and `tokenIssuer` name the same stack; `jwks`
contains the signer's `kid`; `tokenIssuer.maxLifetimeSec` and each client's lifetime do not exceed the `errtraq`
issuer's `maxLifetimeSec`; client ids are unique and do not start with `errtraq:`; every client lists explicit
scopes from `API_SCOPES` and a single org; a `client_secret` entry carries only hashes; `publicUrl` differs from the
API and UI origins and is the exact assertion audience.

Infra per platform: AWS gets a seventh function role with a function URL (own CloudFront alias or custom domain) and
IAM limited to `kms:Sign` and `kms:GetPublicKey` on one key (and, only for the `aws-iam` method, outbound STS access,
which needs no IAM); Cloud Run a separate service whose service account holds the KMS signer role on that key;
Cloudflare a Worker on its own hostname with the signing JWK as a secret binding; standalone a second listener or a
`/_issuer/` route group, which `errtraq dev` can exercise end to end against its dev OIDC provider and the API's real
verifier (how TI-b becomes offline testable). Store access: none by default, since the issuer is stateless.

## 9. Security analysis

Assets: the signing key (can mint any org and scope the API's `errtraq` issuer accepts), each client's private key or
secret (held by applications, not the issuer), and the issuer's availability to those applications.

The issuer becomes an internet-facing, unauthenticated-at-the-edge machine endpoint whose compromise equals minting
tokens; the first draft's human surface (cookies, redirects, CSRF, CLI codes) is gone, which removes most of its
threat rows.

| Threat | Impact | Mitigation |
|---|---|---|
| Stolen client key (application leak, CI secret exfiltration) | Attacker mints tokens within that client's ceiling and org until the key is removed | Per-client least-privilege ceiling (explicit scopes, one org); short token lifetime; workload identity preferred (nothing to steal); KMS-held client keys supported; revoke by config removal plus deploy; audit log per `client` and `jti` to see use; `notBefore` as the emergency cut-off. Residual: tokens already issued live up to their lifetime. |
| Replay of a client assertion | Attacker mints tokens within the 60 s window | `exp` cap 60 s plus 30 s skew, required `jti`; `aud` bound to the exact endpoint URL; optional KV first-use cache (`increment`); TLS only (plain HTTP refused). Without the cache, residual risk is capture-and-replay inside the window; accept or enable the cache. |
| Replay of a workload identity proof (OIDC token, AWS signed request) | Same | OIDC: audience must equal the issuer URL (the job asks for that audience, so a token minted for another service is refused), provider tokens are short lived. AWS: the signed `X-Errtraq-Issuer-Audience` header, a pinned STS endpoint (never a URL from the request), and a short signed-request validity (STS enforces its own window). |
| Audience confusion | A token or assertion meant for one service accepted by another | Assertion `aud` = issuer token endpoint; issued token `aud` = `errtraq`; assertions and provider tokens are never valid at the API (different `iss`, `aud`); the issuer accepts only the trusted issuers named in its own `clients` (never the API's presets implicitly); `client_id` cannot impersonate `errtraq:<stack>`. |
| Scope or org escalation | A client gets more than its ceiling or another org | Ceiling comes from config only, never from request fields; the token is the requested set intersected with the ceiling, an out-of-ceiling request is `invalid_scope`; one org per token; `erasure:*` and `alerts:*` opt-in per client; ceiling enforced at signing time in one function; for `oidc` clients matching is exact on claims (globs only as an explicit `prefix`), and a claim that is absent never matches. |
| Compromised issuer function (stolen role, RCE, SSRF) | Mints arbitrary tokens while the compromise lasts | Own function and origin; minimal dependencies; outbound limited to KMS, STS (pinned), and configured JWKS URIs; KMS key non-exportable and `Sign` granted only to this function; CloudTrail or Cloud Audit Logs on key use and an alarm on signing volume; `notBefore` on the API issuer. The `signer-secret` platforms (Workers, standalone) cannot offer non-exportability: a leaked key is permanent until rotated (runbook in 7.2). SSRF: no request-supplied URLs are fetched. |
| Brute force or abuse of `/token` | Secret guessing, KMS cost, denial of service | 256-bit secrets and key-based methods make guessing infeasible; per-client and per-IP counters (KV `increment` with TTL) where a KV exists, platform-level throttling (function concurrency, WAF) where not; small body cap; constant-time comparisons; uniform `invalid_client` responses. KMS signing volume is bounded by a per-client rate limit. |
| Issuer unavailable | Applications cannot get new tokens; existing tokens keep working | By design the API never calls the issuer. Applications cache tokens until 80 percent of lifetime and retry with backoff; document the dependency window (the token lifetime). |
| Logging | Secrets in logs | Log class, `client`, `method`, ids only (as the bootstrap role does); never tokens, assertions, subject tokens, secrets or keys; client secret hashes are not logged. `Authorization` and form bodies are scrubbed. |
| Clock and algorithm downgrade | Accepting `none`, HS*, or a wrong key | Reuse the verifier (ES256 for assertions; RS256, ES256, PS256 for provider tokens; no `none`/HS*); `kid` lookup within the client's own keys only. |

Store-access trade-off (binding-presence platforms). The default issuer needs no store: only the signer and its own
config, so on AWS and Cloud Run its grant is `kms:Sign` on one key, the strongest least-privilege story available. The
two opt-in features that need state (jti replay cache, rate-limit counters) use the `KV` port. Per the infra model,
on binding-presence platforms ("binding selects which functions receive a resource, but does not enforce read-only")
a KV or store binding gives the issuer function access to that whole resource, so enabling them weakens the issuer's
least privilege and lets a compromised issuer touch whatever else lives in that resource. Mitigation: use a dedicated
KV resource for the issuer where the platform provides one (a separate table, namespace or key prefix with its own
IAM condition) as the refinement before TI-f; keep both features off by default; document the choice. A store-backed
client registry would carry the same cost, which is one more reason to keep clients in config.

## 10. Slices

Names provisional; each testable offline (no daemons, network or credentials in the default lane), each with
contract and negative tests as in the other slices, each leaving a `TODO(TI-x)` where the next plugs in. None starts
before the owner approves this document.

- TI-a, signer port and operator custody. `TokenSigner` port and contract suite in `packages/testing`; DER to raw
  conversion with vectors; `signer-secret` and an in-memory fake KMS; `mintErrtraqJwt` signer variant;
  `errtraq token mint --signer ...`; `signer-aws-kms` and `signer-gcp-kms` against fake endpoints (a real-KMS lane
  opt-in); infra modules for the KMS keys with HCL mutation tests. No service.
- TI-b, issuer app with the first client-auth method on standalone. The `ClientAuthenticator` interface, `private_key_jwt`
  (and the shared policy: registry validation, ceiling and intersection, lifetime rules, audit log), the token
  endpoint (`client_credentials`, errors, `no-store`), `tokenIssuer` config and validation (`stack-schema`,
  `auth-settings`), the `issuer` role on the standalone platform, the helper (`fetchErrtraqToken`, `tokenSource`),
  `errtraq token fetch`, JWKS and metadata endpoints. Offline: `errtraq dev` plus the API's real verifier accept what
  the issuer mints; negative tests per row of section 9 that is local (wrong audience, expired or over-long
  assertion, wrong key, scope outside the ceiling, over-cap lifetime, `client_id` with the `errtraq:` prefix).
- TI-c, platform roles. `issuer` on AWS Lambda, Cloud Run and Cloudflare: descriptor, requirement rows, bindings,
  generated Terraform snapshots, env budget checks. Emulated lanes follow the UI-i style; real clouds opt-in and
  recorded in TODO.
- TI-d (done 2026-11-30, see 4.3.1), AWS IAM bridge (D10): first check the current AWS documentation for a native OIDC token for IAM principals
  and record the finding; then the `aws-iam` method: the client helper signs (without sending) an
  `sts:GetCallerIdentity` request over packages/aws-signing with the issuer-audience header; the issuer checks the
  pinned regional STS endpoint, the method, the signed headers and the signature date window, forwards the request
  unchanged, parses the caller ARN, and matches it against `tokenIssuer.clients` rules (account and role, never a
  session-name wildcard by default). Tested offline against a fake STS; the real-STS lane opt-in. Decide the
  function-URL `AWS_IAM` variant here.
- TI-e, workload identity recipes (D9): documentation, not issuer code: how to trust GCP service-account ID tokens,
  Kubernetes service-account tokens (public discovery or inline keys), and GitHub or GitLab CI tokens directly in
  `issuers` with `grants`, each with a tested example config.
- TI-f (optional, each separately approved): `client_secret` method (done, TI-f1, section 4.2.1); KV replay cache and rate limiting with the
  dedicated-resource decision; mTLS; store-backed registry; `jwksUri` on the `errtraq` preset.

Each slice ends with the standard gate (`pnpm typecheck`, `pnpm lint`, `pnpm test`), a JOURNAL entry, and an
ARCHITECTURE.md update only after the owner has approved the design.

## 11. Open questions for the owner

Settled by the owner and removed from the list: placement (D1), human sign-in and personal access tokens (D3, so the
first draft's PAT, no-IdP-org, PAT-honesty and cookie questions no longer exist), the long-lived-credential
question (short tokens, ask again).

Q1. **Settled (D7).** First deliverable: the operator-custody slice (TI-a) then the service (TI-b)? Recommended: yes, in that order;
TI-a is useful alone and de-risks the signer.

Q2. **Settled (D5, D9, D10).** Client authentication: adopt `private_key_jwt` as the baseline plus workload identity (token exchange, then AWS)
as the preferred path, with `client_secret` only as an explicit opt-in and mTLS not built? Recommended: yes, as
section 4.6.

Q3. **Settled (D6).** Client registry in the stack config (data, redeploy of the issuer to change) or store-backed with an admin API?
Recommended: stack config; revisit only if client churn hurts.

Q4. Replay protection default: stateless with the 60 s assertion cap and no `jti` cache, KV cache opt-in?
Recommended: yes; the cache needs a dedicated KV resource to keep least privilege.

Q5. **Settled (D8).** Lifetimes: default 15 minutes, per-client maximum 1 hour, issuer hard cap 24 hours (and never above the
`errtraq` preset's cap)? Recommended: yes. Release scripts that run longer set a larger per-client `lifetimeSec`.

Q6. Where does the helper live: a small new dependency-free package (for example `@moriyoshi/errtraq-token-client`) or
inside `core`? Recommended: a new package, so applications do not depend on all of `core`; its only dependency is
`core`'s ES256 signing helper, or none if it inlines WebCrypto (justify in the slice report).

Q7. Should the `errtraq` preset gain `jwksUri` so signer rotation needs no API redeploy? Recommended: no; inline keys
keep the API independent of the issuer.

Q8. Is there an existing mTLS fleet that justifies method (d)? Recommended: no; not built.

Q9. Scope defaults: no implicit scopes; `erasure:*` and `alerts:*` only when a client names them? Recommended: yes.

Q10. **Settled (D10, TI-d: STS method built, function-URL variant rejected, section 4.3.1).** For the AWS method, forward a signed `sts:GetCallerIdentity` to STS (portable, needs egress) or rely on a function
URL with `AWS_IAM` auth (no egress, but fixes the front door)? Recommended: the STS method first; evaluate the URL
variant in TI-e.

Q11. **Settled (D9: they stay on their presets, directly trusted by the API).** Should GitHub Actions and GitLab also go through the issuer (one policy and audit point) or keep using their
presets directly? Recommended: keep the presets for existing users; offer the exchange for owners who want one point.

Q12. `signer-secret` custody on Workers and standalone accepted as weaker than KMS? Recommended: yes, documented; the
operator may instead mint with a KMS key for those stacks.

Q13. Own origin for the issuer (`tokens.<domain>`), never a path on the API origin? Recommended: yes (it is also the
assertion audience, so it must be exact).

## Appendix: repository references

- Verifier and issuers: `packages/http/src/jwt.ts`; settings and presets `packages/core/src/auth-settings.ts`
  (`API_SCOPES`, `ERRTRAQ_ISSUER_PREFIX`, `notBefore`).
- Signing: `packages/core/src/errtraq-jwt.ts` (`mintErrtraqJwt`, `signJwt`); CLI `packages/cli/src/token.ts`.
- Role precedent: `bootstrap` in `packages/platforms/aws-lambda/src/stack.ts` and ARCHITECTURE.md "Deployed bootstrap".
- Ports: `KV` and `MetaRepo` in `packages/core/src/ports.ts`.
- Docs the API-side auth model lives in: `docs/content/docs/auth/*.mdx` (`errtraq-keys.mdx`, `ci.mdx`).
- Standards referenced: RFC 6749 (OAuth 2.0), RFC 7521 and 7523 (assertion grants, JWT client authentication), RFC 8693
  (token exchange), RFC 8414 (authorization server metadata), RFC 8705 (mTLS client authentication).
