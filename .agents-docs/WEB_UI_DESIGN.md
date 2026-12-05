# Web UI design (issues and events dashboard)

Status: proposal (2026-11-26), not yet scheduled. `ARCHITECTURE.md` places the web UI under
M7+; this document fixes its shape so the backend slices it needs can be planned. Slice names
below (`UI-a` and so on) are placeholders until the owner assigns a milestone.

## Goals and constraints

- Feature parity with the issue and event views of GlitchTip and Bugsink, which are a subset of
  Sentry's. Performance, replays, profiles and sessions stay out, because ingest drops them.
- Serverless deployment with no cost while idle: no always-on server, no BFF.
- The browser calls the existing Sentry-compatible `/api/0` directly with a Bearer token.
- SolidJS and/or TanStack.
- No exception to the repository rules: `core` and `http` stay Workers-compatible, store limits
  are reported through `capabilities` (never a table scan), and new port behaviour starts with
  the contract suite.

## Decisions

### Framework: Vite + SolidJS + TanStack Router + TanStack Query

SolidJS and TanStack are complementary, not alternatives:

- **SolidJS** for rendering: small runtime, fine-grained reactivity, good for long event lists
  and large stack traces.
- **TanStack Router for Solid** for typed routes and search params (filters live in the URL,
  so views are shareable).
- **`@tanstack/solid-query`** for caching, refetch-on-focus, optimistic status updates and
  infinite cursor paging driven by the Sentry `Link` response header.
- **zod** schemas for response shapes, shared with `http` where a type already exists there.
- Charts (count sparkline, event histogram) as hand-written SVG; no charting dependency.

Not chosen: **TanStack Start** and **SolidStart**. Both assume a server runtime for SSR or
server functions, which reintroduces the BFF this design avoids. The UI is a pure static SPA.

### Hosting: static assets provisioned from the stack config

The UI is a build artifact plus a static-hosting component. Implemented in UI-c as a **platform
setting** (`awsLambda({ ui: { directory } })`, standalone `uiDirectory`), not as a `ui` selection:
the model has no port kind for it and a child's inputs cannot receive a build manifest (see
`INFRA_MODEL.md`). Hand-written HCL lives under `infra/modules/aws/static-site`, called by
`lambda-app`. `errtraq build` copies the UI into `<build>/ui` with a manifest; `errtraq infra
generate` verifies it. Open question 4 stays open for the owner: Cloudflare and GCP can choose
differently, and a `ui` selection would need a new port kind plus a build-input reference.

| Provider | Hosting | API routing |
|---|---|---|
| AWS | API Lambda serves the UI by default; S3 and CloudFront are opt-in | Same function URL, or CloudFront routes `/api/0/*` to it |
| Cloudflare (M6) | Workers static assets | Same Worker or a route to the API Worker |
| GCP (G-ui) | Served by the Cloud Run API service from its image (`ui: { directory }`) | Same service, one origin |
| Standalone | Served by the standalone Node server from the built directory | Same process |

**Same origin by default.** The Lambda function serves the UI and API on one origin; CDN mode routes `/api/0/*` to the API, also keeping them
on one origin, so Bearer requests need no CORS preflight. A preflight is a billed function
invocation per request on every serverless platform, so this matters for cost, not only latency.

**CORS as the fallback** when the UI and API cannot share an origin: the API app gets an exact
origin allow-list from the stack config (never `*`), allows the `Authorization` header and sets a
long `Access-Control-Max-Age`. Ingest CORS is unrelated and unchanged.

**Lambda tradeoff.** Each parallel asset request can start a separate execution environment, especially expensive with the DuckDB image. Opt into CloudFront for edge caching, custom domains and TLS, WAF or HTTP/3; function URLs cannot use custom domains. Lambda serves compressible UI content with gzip and limits each file to 4 MB to fit buffered responses after base64 encoding.

An API Gateway front door remains an open option: verify its 30 s integration timeout against artifact assembly and archive queries, its JWT authorizer algorithm list, and the one-issuer-per-authorizer limit.

**GCP options considered (G-ui).**

- *External HTTPS load balancer, Cloud CDN, serverless NEG:* rejected. The forwarding rule has a
  fixed monthly cost, which breaks "no cost while idle".
- *Firebase Hosting with uploaded files:* rejected. Terraform cannot upload Hosting files; the
  Firebase CLI would be a deploy step outside the generated root.
- *Firebase Hosting as a rewrite-only caching layer in front of Cloud Run:* not added. Firebase
  documents that "only the specially-named `__session` cookie is permitted to pass through to the
  execution of your app" (https://firebase.google.com/docs/hosting/manage-cache), so proxy cookie
  sessions would break behind it, and it adds `Cookie` and `Authorization` to `Vary` (so they become
  part of the cache key). Its documentation does not state whether `Authorization` is forwarded to
  Cloud Run, and rewrites are subject to a 60-second request timeout
  (https://firebase.google.com/docs/hosting/cloud-run). Without a verified answer on
  `Authorization` the layer is left as a TODO.
- *IAP directly on Cloud Run (chosen as the optional sign-in front door):* Cloud Run documents
  enabling IAP on a service with no load balancer, securing all ingress paths including the default
  run.app URL (https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run).
  Terraform: `iap_enabled = true` on `google_cloud_run_v2_service` (a GA argument at google 8.0.0, no
  `google-beta`), `roles/run.invoker` for `service-<project number>@gcp-sa-iap.iam.gserviceaccount.com`,
  and `roles/iap.httpsResourceAccessor` per member through `google_iap_web_cloud_run_service_iam_member`.
  The documented example uses `ingress = INGRESS_TRAFFIC_ALL` and a service that requires
  authentication (`--no-allow-unauthenticated`), so the module turns `invoker_iam_disabled` off for
  the API service. The signed header carries audience
  `/projects/<project number>/locations/<region>/services/<service>`
  (https://docs.cloud.google.com/iap/docs/signed-headers-howto), which the module computes. The page
  warns that "Cloud Run enforces IAP policies before performing IAM checks", so Pub/Sub and Scheduler
  callers and Bearer-JWT clients would be refused: IAP belongs on a service of its own.

**Ingest is not a browser surface.** Ingest authenticates DSN public keys from any origin, needs
public CORS and a public invoker, and cannot take part in IAP or OIDC. IAP, the invoker setting and
ingress are per Cloud Run service, not per path, so the Cloud Run platform rejects `ui`, `iap`,
`proxyAuth`, `oidc` and `apiCorsOrigins` when `ingest` and `api` share a service. The API/UI service
never holds `ingest`; the ingest service keeps its public invoker.

The production build sets a strict Content-Security-Policy (`default-src 'self'`,
`connect-src` limited to the API origin and the IdP, no inline script), because the Bearer token
is reachable from page JavaScript.

### Authentication: Bearer passthrough in two phases

**Phase 1, pasted JWT.** (AUTH-a: opaque API tokens no longer exist.) The user pastes a JWT, for
example one minted with `errtraq token mint`, the same kind `sentry-cli` uses. The SPA keeps it in
`sessionStorage` and sends `Authorization: Bearer <token>`. It also lets the same UI point at a server that takes bearer tokens. Scope checks remain in `api.ts`; the UI
reads the token's scopes from the `whoami` route to hide actions it cannot perform.

**Phase 2, OIDC.** The SPA performs Authorization Code + PKCE against any OIDC provider
(Cognito, Google, Entra ID, Auth0, Keycloak) and sends the access token as the Bearer token.
The API verifies a JWT in `http` with
Web-standard APIs only: JWKS fetched with `fetch` and cached, signature checked with
WebCrypto, `iss` / `aud` / `exp` / `nbf` validated. (Implemented in UI-e with the JWKS cached in
per-instance memory rather than KV, so the API role needs no new KV grant; see ARCHITECTURE.md,
"Sign-in (UI-e)".)

Authorization maps claims to the existing token model, so there is no user table:

```ts
// stack config, illustrative (`oidc` is the deprecated one-issuer form of `issuers: [...]`)
issuers: [{
  issuer: "https://accounts.example.com",
  audience: "errtraq-ui",
  grants: [
    { claim: "groups", value: "errtraq-acme-admins", org: "acme", scopes: ["event:read", "event:write"] },
    { claim: "groups", value: "errtraq-acme-viewers", org: "acme", scopes: ["event:read"] },
  ],
}]
```

The verified JWT becomes the same `{ orgId, scopes }` principal the handlers already receive,
so the route code does not change. A real user and membership model is deferred until a feature
needs per-user state (assignment, bookmarks, "seen by").

**How identity reaches the page (UI-g).** Behind an identity-aware proxy or with a Bearer JWT the
static page never sees the assertion: the SPA calls `GET /api/0/` (`whoami`), the API verifies
the credential and returns a filtered view. `user` is `{ id, email?, name? }` (the subject of an errtraq-signed JWT included); `name` is the first string among the `name`, `preferred_username` and
`nickname` claims (trimmed, control characters removed, at most 256 characters). The
organization comes back as `errtraq.principal.organization: { id, slug }` (omitted when the
lookup finds nothing). No other claim, no group and no raw assertion is ever returned. Every
`/api/0/*` response carries `Cache-Control: private, no-store` (set in the auth middleware, so
401, 403 and 404 included), independently of the CDN behavior. The header shows the label (name,
else email, else subject, else "Signed in"), a kind badge and the organization slug, with the
sign-out control inside the same element.

Two alternatives were considered and rejected. Rewriting the HTML at the edge to inline the
identity needs per-request compute in front of a static site (breaking the "static hosting, no
server" model, and making the page uncacheable and a CSP/XSS surface). Calling a proxy vendor's
own identity endpoint (oauth2-proxy `/oauth2/userinfo`, IAP, Access) ties the UI to one vendor
and bypasses the grant mapping, so the page could show an identity the API would not accept.

## API gaps

The current API (`packages/http/src/api.ts`, `release-routes.ts`) serves issue list (per project
and per organization), issue get / update, event list / latest / get, releases and `whoami`.
The UI also needs the following. All responses use Sentry's shapes, so a UI that only speaks
Sentry's `/api/0` doubles as a compatibility check against Sentry and GlitchTip. Bugsink has no
comparable public API, so parity with it is on features only.

| Gap | Used for | Notes |
|---|---|---|
| `GET /api/0/organizations/`, `/organizations/:org/projects/`, `/projects/:org/:project/` | Navigation, project switcher | Organization list is the token's single organization |
| Capabilities endpoint (or an extension on the `whoami` route) | Disabling search and filters the store cannot serve | Exposes `ActiveStore.capabilities` (`textSearch`, `lastSeenRangeOnOtherSort`, ...); the UI must not learn a limit from a 400 |
| Issue time-bucket counts (`statsPeriod`, `GET /issues/:id/stats` or the `stats` field on list items) | List sparklines, detail histogram | Already a `TODO.md` item (M5 / UI). See "Statistics" below |
| Tag facets (`GET /issues/:id/tags/`, `/tags/:key/values/`) | Detail tags panel | See "Statistics" below |
| Event neighbours (`/events/oldest/`, next / previous ids) | Event navigation | Keyset cursors already exist; this exposes the adjacent keys |
| Bulk `PUT /api/0/projects/:org/:project/issues/?id=...` | Bulk resolve / ignore | One CAS update per issue; partial failure reported per id |
| DSN key list `GET /projects/:org/:project/keys/` | Setup page | Read-only |
| API CORS (cross-origin deployments only) | See "Hosting" | Exact origins from the stack config |

Archived events (M4) need no UI-specific endpoint: `listByIssue` and event get are already
federated. The UI may badge events served from the archive, if the API marks them.

### Statistics

Bucketed counts and tag facets cannot be computed by scanning events on DynamoDB or Firestore,
and the no-table-scan rule forbids it, so they are maintained on the record path. Decided and
implemented in UI-d:

- **Counters are written inside the atomic `recordEvent` / `recordEvents` operation.** A
  duplicate event changes no counter; the numbers have the meaning of `Issue.count` (accepted
  insertions ever recorded, never decremented by retention, archival or erasure).
- **Time basis is `receivedAt`**, UTC; the API says so (`timeBasis: "receivedAt"` on the issue
  detail). Hourly buckets only, kept 31 days (removed by the `retention` cron on explicit-delete
  stores, by item TTL on DynamoDB). Daily series are summed from hourly buckets at read time.
- **Tag facets use a fixed allow-list**: `level`, `environment`, `release`, `server_name`,
  `browser.name`, `os.name`, `runtime.name`. The first three come from the stored event; the
  last four only from an explicit event tag of that name (the normalizer does not derive
  them from contexts). Never a `user.*` key, URL or IP, because facets are not reached by
  subject erasure. Values are cut to 200 characters; one never-decremented, non-expiring
  counter per `(issue, key, value)`; no cap on distinct values, the top-N read is index-served.
- **Port**: `ActiveStore.stats` (`IssueStatsRepo`: `series`, `tagFacets`, `tagValues`,
  `deleteBefore`), gated by `capabilities.issueStats` / `tagFacets`, both optional on the type
  so an adapter that has not implemented them (Firestore) keeps compiling and counts as `false`.
  A separate repo rather than `IssueRepo` methods because it is optional and has its own
  retention operation.
- **API**: issue list `statsPeriod=24h|14d` (zero-filled `[unixSeconds, count]` points from one
  batched call per page; other values 400; a store without the capability 400), issue detail
  `stats` (`24h`, `30d`) and `timeBasis`, `GET /issues/:id/tags/`, `/tags/:key/`,
  `/tags/:key/values/` (Link-paged). `totalValues` counts events as in Sentry; `uniqueValues`
  is the distinct-value count.
- **UI**: inline-SVG sparkline per list row (shown only when `issueStats`), histogram with a
  24h / 30d toggle and a tags panel with proportion bars on the issue page, and a paged
  values list per key. The text alternative and printed totals carry the numbers.

## Features

**Issue list**
- Status tabs: unresolved, resolved, ignored.
- Sort by last seen, first seen, count (the `IssueQuery` sorts).
- Environment and time range filters; free-text search only when `textSearch` is supported.
- Count sparkline per row; bulk selection and actions; infinite scroll on cursors.

**Issue detail**
- Header: title, culprit, level, first / last seen, count, status actions (resolve, resolve in
  next release, ignore, unresolve).
- Event histogram and tag facets (when supported).
- Latest event rendered in full:
  - exception chain with symbolicated frames, context lines, in-app filter and raw / minified toggle
  - breadcrumbs
  - request, user, contexts (OS, browser, runtime, device), SDK, tags
  - raw JSON view and download

**Issue events (above the event, no tabs)**
- One "Events" panel (owner request 2026-11-30) holds the trend chart, the filters and the list,
  with Facets beside it; the selected event opens in a modal. The chart follows the list's period (hourly
  for 1h / 24h, the last 7, 14 or 30 days otherwise; "all" shows the 30 days the counters keep);
  the separate 24h / 30d toggle is gone. The filter bar sits above the chart and drives both. With
  filters the chart reads `GET /issues/:id/event-counts/` (Errtraq extension), which counts the
  matching events per bucket by a bounded walk of the issue's events (5000 rows / 50 requests); the
  per-hour statistics have no per-tag breakdown. `complete: false` is shown as "only the latest N
  events counted". The Events panel stretches to the Facets panel's height and the list takes the
  spare height (never below 16rem).
- The issue page has no Details / Events tabs (owner request 2026-11-30). The issue's events are a
  paged list that scrolls on its own (bounded height, sticky header).
- **Event modal** (owner request 2026-11-30): event details show only in a large native `<dialog
  class="event-modal">` (`showModal()`: focus containment, inert page, Esc), about `min(1200px,
  92vw)` by `90vh` with its own scrolling body and a short CSS slide-up and fade-in (off under
  `prefers-reduced-motion`). With no `?event=` the page shows no details (no default to the latest
  event). `?event=` is the single source of truth: choosing a row (or its event id link) sets it
  and opens the modal, a deep link or reload opens it directly, and Back closes it. The sticky
  header row holds the event id, Oldest / Older / Newer / Latest and a "Close" button. Paging and
  `[` / `]` only change `?event=` (keeping `range` and `q`); the dialog stays open without
  animating again and the list's row of the shown event is `aria-current`. Esc (`cancel`), Close
  and a backdrop click navigate to the issue without `event` (`resetScroll: false`, filters kept)
  and focus returns to that event's row, or the list when it is not rendered. The page's own
  scrolling is locked while it is open (`html:has(dialog.event-modal[open])`). The tag values page
  (`/tags/$key`) stays an in-page section below the overview.
- The former `/issues/$id/events` URL redirects to the page's `#events`.
- **Filters** (above the list): a period select (`EVENT_RANGES`, as the project Events tab) and
  `key:value` filters shown as removable chips with a "Clear". Keys are the event fields
  `environment`, `release` and `level` plus the issue's tag keys (`useTags`); values are suggested
  from the tag's top values and any value can be typed. Adding a key that is already filtered
  replaces its chip. In the Facets panel (formerly the tags panel), clicking a value adds it as a filter and clicking a tag name adds `key:*` (present with any value); active ones are pressed and toggle off, and the panel header links to the list. `*` is accepted only as a bare, unquoted whole value. URL state:
  `?range=` and `?q=` beside `?event=` (validated in `validateIssueEventsSearch`; an invalid `q`
  is dropped, not sent). Opening an event keeps the filters in the URL, and so does paging between events (row,
  Older / Newer, `[` / `]`) and closing the modal.
- **API**: `GET /api/0/issues/{id}/events/` takes `statsPeriod` or `start` / `end` (same parsing,
  limits and errors as the project route, one shared helper) and `query=`: up to 10 space-separated
  `key:value` terms, ANDed, a value optionally in double quotes. Free text, `!` negation, `*`
  wildcards, `[a,b]` lists and empty keys or values are 400. `level`, `environment` and `release`
  match those fields, any other key `tags[key]`, exactly and case-sensitively. A filtered request
  walks the issue's own index through `EventQueryService.listByIssueFiltered`, asking for exactly
  the matches still needed, so `nextCursor` is an exact resume point. The walk is bounded (1000
  rows, 20 requests), so a page can be short or empty with a cursor; the `Link` header says
  `results="true"` whenever the cursor continues, and the UI keeps following it.
- **Virtualized list**: no library; `lib/virtual.ts` computes the window. Rows are one line of a
  fixed 36px (ellipsis, the full message in `title`); only the visible rows plus overscan are in
  the DOM, with spacer rows above and below inside the same table so the sticky header and column
  widths stay. `aria-rowcount` is -1 while more pages exist, `aria-rowindex` is the absolute row.
  The next page loads when the window nears the loaded end. Short filtered pages chain
  automatically (at most 10 requests until the user scrolls), then "Keep searching" continues.
  "No matching events." shows only once the cursor is exhausted.

**Project Events tab**
- `/$org/$project/events`: the project's events across issues, newest received first (time, level,
  issue link, event deep link, environment, release), cursor-paged, with a time-range selector
  (`1h`, `24h`, `7d`, `14d`, `30d`, `all`) kept in the URL as `?range=`. Backed by
  `GET /api/0/projects/{org}/{project}/events/` (`start` / `end` or `statsPeriod`, which are
  mutually exclusive; `full` and `sample` are rejected), which reads through
  `EventQueryService.listByIssue` without `issueId`, so archived events are included. `message`
  comes from the payload; overflow payload blobs of the page are fetched (4 at a time), and a
  missing or unreadable blob leaves `message` empty with a logged warning.

**Releases**
- List and detail, deploys, artifact bundles (read-only).

**Project settings**
- DSN keys and an SDK setup snippet; retention and rate limits read-only.

**Out of scope:** performance / transactions, replays, profiles, custom dashboards, discover
queries, alert rules (a separate milestone), user management (until the user model exists).

## Package layout

```
packages/ui/                 @moriyoshi/errtraq-ui, Vite + Solid SPA, builds to dist/
  src/api/                   typed /api/0 client, zod schemas, Link-header cursor parsing
  src/auth/                  token login (phase 1), OIDC PKCE (phase 2)
  src/routes/                issue list, issue detail, event, releases, settings
  src/components/            stack trace, breadcrumbs, context tables, charts
(no ui-static adapter: hosting is a platform setting, see "Hosting")
infra/modules/aws/static-site/   S3 + CloudFront + OAC + /api/0 behavior
```

`packages/ui` depends on nothing from `core` at runtime except shared types; it must not pull
`core` services into the browser bundle.

## Slices

| Slice | Scope | Done when |
|---|---|---|
| **UI-a** | API surface: organization / project read routes, capabilities endpoint, event neighbours, bulk update, DSN key list, optional CORS | Route tests in `http`; contract suite extended where a repo method is new |
| **UI-b** | `packages/ui` skeleton: router, query client, token login, issue list and detail on the existing API | Playwright tests against `errtraq dev --stack stacks/local.ts`, seeded by the real `@sentry/node` SDK as in `pnpm e2e`; opt-in (skip without a browser) |
| **UI-c** (done) | Platform-owned hosting: `aws/static-site` module with same-origin routing, standalone server serves the build, `ingestUrl` and API CORS from the stack config | Infra-gen snapshot tests, `terraform validate` on the generated root |
| **UI-d** (done, Firestore pending) | Statistics: contract suite first, then memory, SQL and DynamoDB; sparkline, histogram and tag facets in the UI. Firestore declares both capabilities false until its own slice (`TODO(G-ui)`) | Contract suites pass on every store adapter that declares the capabilities |
| **UI-e** (done) | OIDC: JWT verification and claim-to-scope mapping in `http`, PKCE in the SPA | Unit tests with a locally generated JWKS; no network in the default test path |
| **UI-f** (done except public API URL and custom domain) | Bulk actions, keyboard navigation, releases pages, read-only settings, dark mode, raw event download; Sentry entry shapes, Accept-based SPA fallback on both hosts, project ID 0 rejected. Deferred behind UI-e: configured public API base URL, static-site custom domain (`TODO.md`, "UI-f follow-ups") | Unit tests, route tests, `pnpm e2e:ui`, CloudFront Function test, `pnpm infra:validate` |

Cloudflare and GCP hosting modules follow the platforms (M6, G-series), not this list.

## Open questions

1. Scheduling: start now with its own milestone letter, or after M3 / M4 / M6 settle.
2. ~~Statistics counters: inside the atomic record operation, or best-effort beside it.~~ Decided in UI-d: inside the atomic record operation.
3. First IdP to support and test: Cognito for AWS, Google for Cloud Run, or a generic OIDC
   provider only.
4. Whether `ui-static` is an adapter (one per provider) or a platform-owned component, given that
   the CDN routing is tied to the platform's API exposure.
