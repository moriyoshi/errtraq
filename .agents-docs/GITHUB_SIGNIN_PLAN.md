# GitHub sign-in for the web UI: plan

Status: accepted 2026-12-06 (owner: "go with the built-in GitHub sign-in plan"); section 7 records the decisions.
GH-b (4930d4f), GH-c (7fe7fae) and GH-d are done; GH-e to GH-g are open in `TODO.md`.

## 1. Goal

People sign in to the web UI with their GitHub account, without the operator running an identity provider
(Keycloak, Auth0, Cloudflare Access, Pomerium). Who gets in, and with which organization and scopes, is decided by
GitHub user, organization or team, in the stack config.

Non-goals: a user table, accounts, invitations or any admin UI; GitHub tokens reaching the API; changes to the API's
verification; other upstream providers (the design keeps a provider-shaped seam, section 3.6, but builds GitHub
only).

## 2. Why Errtraq has to broker it

The UI is a standard OIDC client (Authorization Code with PKCE, discovery, a required ID token carrying the
`nonce`), and the API accepts only JWTs it can verify. GitHub's user sign-in is plain OAuth 2.0: no ID token, no
discovery document, no JWKS, and opaque access tokens. GitHub's only OIDC issuer
(`token.actions.githubusercontent.com`) is for Actions jobs. So something must stand between GitHub and Errtraq that
signs in with GitHub and issues tokens the API trusts.

Today that is an external broker (the recipes are in `docs/content/docs/auth/web-ui.mdx`). This plan builds a
small one into Errtraq.

## 3. Design

### 3.1 Shape: an OIDC provider facade over GitHub

A new opt-in `signin` surface serves a minimal OpenID provider at `{tokenIssuer.publicUrl}/signin`:

| Route | Purpose |
|---|---|
| `GET /signin/.well-known/openid-configuration` | Discovery: `issuer` = `{publicUrl}/signin`, the endpoints below, `S256` only, `code` only |
| `GET /signin/authorize` | Validates the UI's request, sets the binding cookie, redirects to GitHub |
| `GET /signin/callback` | GitHub's redirect target: exchanges GitHub's code, reads the user, applies the rules, redirects to the UI with an Errtraq code |
| `POST /signin/token` | `authorization_code` grant for the public UI client (PKCE, no client secret), CORS for the UI origins only |

The UI needs no change: it is built with `VITE_ERRTRAQ_OIDC_ISSUER={publicUrl}/signin` and the configured client id,
exactly like any other provider. This mirrors the development issuer (`packages/platforms/standalone/src/dev-issuer.ts`),
which already implements the UI-facing half; the new part is the GitHub round trip and the rules.

The machine `/token` endpoint is untouched and keeps its rules (no CORS, no cookies, no redirects): the sign-in routes
live under their own path prefix so the two never share a handler.

### 3.2 Placement: the `issuer` role

The issuer role already has what this needs: its own HTTPS origin on every platform that supports it (Lambda, Cloud
Run, Workers, Kubernetes, standalone), the `signer` (ES256, KMS where available) and a settings channel
(`ERRTRAQ_ISSUER_CONFIG`). The API keeps trusting tokens only through the existing `errtraq:<stack>` preset and its
inline JWKS: no new issuer entry and no API change.

The alternative, a separate `signin` role, would need either its own signer (a second key to custody, rotate and list
in the API's JWKS) or a grant on the issuer's key. That is more moving parts for the same trust.

### 3.3 Tokens

The token endpoint returns two JWTs, both signed by the issuer's signer:

- **Access token**: an ordinary Errtraq JWT (`mintErrtraqJwt` shape): `iss=errtraq:<stack>`, `aud=errtraq`,
  `sub=github:<numeric user id>` (the login can be renamed, the id cannot), `org`, `scope`, `iat`, `exp`, `jti`, plus
  `name`, `email` (verified only) and `preferred_username` (the login) for the UI's display name. The UI sends this
  one (`VITE_ERRTRAQ_OIDC_TOKEN=access`, the default).
- **ID token**: `iss={publicUrl}/signin`, `aud=<ui client id>`, `sub`, `nonce`, `iat`, `exp`; it exists for the UI's
  `nonce` check only and is never accepted by the API (wrong `iss` and `aud`).

Lifetime: `signin.lifetimeSec`, default 8 hours (Q4), capped by the API's `errtraq` issuer `maxLifetimeSec`, checked
at stack validation. There are no refresh tokens: when the token expires the UI signs in again, and GitHub approves
without a prompt after the first consent, so it is a redirect bounce. Revocation is as for every Errtraq token: a rule
change applies at the next sign-in; key rotation or `notBefore` for emergencies.

### 3.4 Rules: from a GitHub identity to an organization and scopes

```ts
tokenIssuer: {
  publicUrl: "https://tokens.example.com",
  signin: {
    clientId: "errtraq-ui",                      // the UI's client id at this facade
    uiOrigins: ["https://errtraq.example.com"],  // redirect URI = <origin>/auth/callback, exact match; CORS
    github: {
      clientId: "Iv1.0123...",                   // the GitHub App or OAuth App
      clientSecret: secret("github-client-secret"),
      // baseUrl / apiUrl for GitHub Enterprise Server; github.com by default
    },
    sealingKey: secret("signin-sealing-key"),    // 32 random bytes
    rules: [
      { team: "acme/oncall", org: "acme", scopes: ["event:read", "event:write", "alerts:read", "alerts:write"] },
      { org: "acme", githubOrg: "acme", scopes: ["event:read"] },
      { user: "octocat", org: "acme", scopes: ["event:read", "event:write", "erasure:read", "erasure:write"] },
    ],
  },
}
```

- A rule matches on exactly one of `user` (login, compared case-insensitively, or `id`), `githubOrg` (membership) or
  `team` (`<org>/<team slug>` membership).
- Matching rules are unioned within one Errtraq organization, as `grants` are; matches naming two organizations, or no
  match, refuse the sign-in (`access_denied` back to the UI, which shows its normal sign-in error). Deny by default.
- Least privilege as in the machine issuer: a rule without `scopes` is a configuration error, and `erasure:*` and
  `alerts:*` must be named. Matching is a pure function in `core`, next to `grantMatches`.
- Only the memberships the rules mention are queried, so a stack with user rules only never asks GitHub for
  organizations.

### 3.5 State without a store

The issuer role holds no store or KV, and this keeps it that way:

- **GitHub round trip.** The UI's request (`client_id`, `redirect_uri`, `code_challenge`, the UI's `state` and
  `nonce`, an expiry of 10 minutes) travels as GitHub's `state` parameter, sealed with AES-GCM under `sealingKey`
  (WebCrypto). The sealed value also carries a hash of a random value set as a `__Host-` cookie (HttpOnly, Secure,
  `SameSite=Lax`, path `/signin`) at `/authorize`; `/callback` refuses a state whose cookie does not match, which stops
  login CSRF and state replay into another browser.
- **Errtraq authorization code.** A sealed blob of the resolved claims, `client_id`, `redirect_uri`, `code_challenge`,
  `nonce` and a 60 s expiry. It is useless without the PKCE verifier, which only the browser that started the flow
  holds. It is not single-use without a store, which RFC 6749 requires; Q3 asks whether to accept that or add an
  opt-in KV for single-use codes together with D11's replay cache.
- **The GitHub token** is used inside `/callback` to read the user and memberships, then dropped: never stored,
  logged, sealed or forwarded.

The sealing key is a new secret because the signer cannot encrypt (KMS ECC keys sign only).

### 3.6 GitHub specifics

- Endpoints: `{baseUrl}/login/oauth/authorize`, `{baseUrl}/login/oauth/access_token`, `{apiUrl}/user`,
  `/user/emails` (the primary verified address only), and per rule kind the membership calls. GitHub Enterprise Server
  through `baseUrl` and `apiUrl`.
- App kind (Q2). A **GitHub App** asks for no broad OAuth scopes, its user tokens expire after 8 hours, and an
  organization sees and approves it explicitly, which makes membership visibility predictable. An **OAuth App** is
  simpler to register but needs the `read:org` scope, and an organization with OAuth App access restrictions hides
  its membership until an owner approves the app. Recommended: GitHub App. Which membership endpoints work with each
  kind must be confirmed against GitHub's documentation in GH-b, not assumed.
- Checked against GitHub's docs in GH-b (2026-12-06, "Generating a user access token for a GitHub App" and the REST
  pages for org and team members):
  - The code exchange requires `client_secret`, so it happens in the issuer; the docs do not mention CORS on the token
    endpoint. PKCE is supported (`S256` only), so the issuer also sends its own `code_challenge` to GitHub.
  - User access tokens expire after 8 hours (`expires_in` 28800); the issuer asks for no refresh token and drops the
    token anyway.
  - Organization: `GET /user/memberships/orgs/{org}`, admitted on `state: "active"` (404 when not a member, 403 when
    the organization blocks the app). `GET /user/orgs` is not used: the docs say a fine-grained token gets an empty
    list.
  - Team: `GET /orgs/{org}/teams/{team_slug}/memberships/{login}`, admitted on `state: "active"`.
  - Email: `GET /user/emails`, the primary verified address only.
  - Not stated in the fetched docs, so confirmed in GH-g with a real app: the GitHub App permissions each call needs
    (expected: organization "Members" read, user "Email addresses" read) and the `Accept: application/json` response
    of the token endpoint.
- Outbound calls are limited to the configured GitHub hosts, with a timeout, and failures fail closed with a class
  only in the log (as the JWKS fetcher does).
- The provider seam: the callback calls one `UpstreamIdentity` function (`exchange(code)` then `identity()` returning
  `{ subject, login, name, email, memberships }`). Only GitHub implements it.

### 3.7 Audit

Each sign-in logs `sub`, login, the matched rules, `org`, scopes, `jti` and `exp`, and each refusal its reason class.
Never a code, token, cookie or sealed value.

## 4. Platforms and infrastructure

- Settings travel inside `ERRTRAQ_ISSUER_CONFIG`; the two secrets are `SecretSource` references resolved like the
  `client_secret` hashes. The rules count against the environment budgets (Lambda's 3072 bytes): validation reports a
  stack whose config does not fit.
- The issuer function needs outbound HTTPS to GitHub. On AWS with `nat: true` it needs the NAT path the OIDC JWKS
  fetch already needs (`ARCHITECTURE.md`, `nat: true` note).
- Cloud Run, Lambda function URLs and Workers need no new exposure: the issuer origin is already public. Kubernetes:
  the existing issuer Service and Ingress.
- Generated infra: only the new secret references on the issuer role; goldens change accordingly.

## 5. UI

No change is required. One optional slice: `VITE_ERRTRAQ_OIDC_LABEL` for the sign-in button text ("Sign in with
GitHub" instead of the generic label).

## 6. Slices

| Slice | Content | Verification |
|---|---|---|
| GH-a | Owner answers to section 7; this plan updated | none |
| GH-b | `core`: settings schema and validation (`tokenIssuer.signin`), rule matching, AES-GCM sealing helper. Confirm GitHub's membership endpoints per app kind | Unit tests, incl. two-org refusal, unverified email, deny by default, budget overflow |
| GH-c | `http`: the four routes and the GitHub `UpstreamIdentity`, with `fetch` injected | Tests against an in-process fake GitHub: happy path; tampered or expired state; cookie mismatch; redirect URI mismatch; wrong PKCE verifier; expired code; no rule; GitHub error; machine `/token` unchanged |
| GH-d | Standalone wiring; Playwright e2e signing in through the fake GitHub (offline, in the default e2e lane); user docs: "Sign in with GitHub" in `web-ui.mdx` | Gate plus `pnpm e2e` |
| GH-e | Lambda, Cloud Run, Workers and Kubernetes: settings and secret delivery, infra goldens | Gate, `pnpm infra:validate`, the platforms' emulated lanes |
| GH-f | Optional: single-use codes on KV (with D11), the UI button label | Per piece |
| GH-g | Real check with a real GitHub App, on standalone first | Manual, needs the owner's GitHub App; cloud only per the real-run rules |

`ARCHITECTURE.md` ("Token issuer" and "Sign-in") is updated when GH-c lands.

## 7. Decisions (owner, 2026-12-06)

The owner chose the built-in sign-in over an external broker (an ALB with Dex, Keycloak or Auth0 was compared). The
other questions were answered with the recommendations:

- **Q1. D3 reversed, narrowly.** The token issuer gains human sign-in behind an opt-in `tokenIssuer.signin` block with
  its own routes under `/signin`; the machine endpoints and their rules (no CORS, no cookies, no redirects) are
  unchanged. Not a separate role.
- **Q2. GitHub App** first; an OAuth App is a later addition if asked for.
- **Q3. Stateless codes**: PKCE-bound, 60 s, not single-use; single-use on KV is opt-in work in GH-f.
- **Q4. 8 hours** by default for sign-in tokens (`signin.lifetimeSec`), separate from the machine default (D8).
- **Q5. GitHub only**, behind the `UpstreamIdentity` seam.
- **Q5 revisited (2026-12-06).** The owner asked for Google too ("yes, go with Google"). Built as GH-h: `signin.google`
  beside `signin.github`, exactly one per stack (the UI build names one provider and shows one button; a chooser page
  on the issuer is later work if a stack needs both). Rules: `domain` (the ID token's `hd`, Workspace accounts only),
  `email` (verified only, for either provider). Google Groups are out: they need the Cloud Identity or Admin SDK APIs
  with administrator consent. The seam is `Upstream` in `packages/http/src/signin-upstream.ts`.

- **Both providers at once (2026-12-06).** `signin.github` and `signin.google` may be configured together. With two
  providers `/signin/authorize` renders an issuer-hosted chooser whose links re-enter authorize with `provider=...`
  (validated against the configured list; also usable as a hint to skip the page). The provider is sealed into the
  state; a callback naming an unconfigured provider is refused. Rules gain an optional `provider`, required with
  `email` when both are configured.
