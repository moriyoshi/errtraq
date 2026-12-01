# @moriyoshi/errtraq-ui

The errtraq web UI: a static SolidJS single-page app (Vite, TanStack Router and Query) that talks
to the Sentry-compatible `/api/0`, signed in with a Bearer token (pasted, or from an OIDC provider
with PKCE) or through an identity-aware proxy. How to build it for a deployment and which sign-in
goes with which stack: [Signing in to the web UI](../../docs/content/docs/auth/web-ui.mdx).
Design: `.agents-docs/WEB_UI_DESIGN.md`.

## Run it

```sh
pnpm --filter @moriyoshi/errtraq-ui dev        # http://localhost:5173, proxies /api/0
pnpm --filter @moriyoshi/errtraq-ui build      # dist/ (strict CSP, no inline script or style)
pnpm --filter @moriyoshi/errtraq-ui preview
```

The dev and preview servers proxy `/api/0` to `http://127.0.0.1:8787`, the default address of
`errtraq dev --stack stacks/local.ts`. Override it with `ERRTRAQ_API_TARGET=http://host:port`.

### Smoke-test data

`pnpm seed:ui -- --dsn <DSN> --token <JWT>` fills a running server with enough to click through
every screen. Pass the `DSN:` and `JWT:` lines `errtraq dev` prints. It sends about 105 events
with the real Sentry SDK, which make 37 issues: more than one page of 25. They cover:

- one hot issue of 40 events and several issues of 8 to 12 events;
- levels from fatal to debug, and message events with no stack;
- a chained exception (`cause`), long and non-ASCII messages, and a payload over the 200 KB inline
  limit (stored as an overflow blob);
- three releases and three environments;
- six users, tags and browser and OS contexts, so the Facets panel has values to show;
- breadcrumbs and request data on the issue page.

With the token it also creates the releases (two with release dates, one in progress), resolves
three issues, ignores two, and makes one regress. Without the token it sends only the events.

Running it again adds more events to the same issues. Use a fresh `ERRTRAQ_DATA_DIR` for a clean
set. Statistics are bucketed by receive time, so sparklines and histograms show the current hour
only.

```sh
ERRTRAQ_DATA_DIR=.agents-workspace/tmp/ui-smoke node packages/cli/dist/bin.js dev --stack stacks/local.ts
pnpm seed:ui -- --dsn '<DSN line>' --token '<JWT line>'
pnpm --filter @moriyoshi/errtraq-ui dev
```

For an API on another origin, build with `VITE_ERRTRAQ_API_BASE=https://api.example.com`. The CSP
`connect-src` then lists that origin, and the API must allow it through CORS (UI-a); the default
is same origin, which needs no CORS.

## Hosting the build

The build is static files; the API serves them on the same origin as `/api/0`, so no CORS is
needed. Build first (`pnpm --filter @moriyoshi/errtraq-ui build`), then point a stack at `dist/`.

**Standalone** (`errtraq dev` and the container). The platform setting `uiDirectory`, or the
environment variable `ERRTRAQ_UI_DIR` (which wins), names the directory; the same HTTP server then
serves it at `/`:

```sh
ERRTRAQ_UI_DIR=packages/ui/dist ERRTRAQ_DATA_DIR=.errtraq node packages/cli/dist/bin.js dev --stack stacks/local.ts
```

Real files are served as they are, and any other `GET` that is not under `/api/` and accepts
`text/html` gets `index.html` (the SPA routes), so deep links and reloads work. `/api/**` never
falls back. `assets/*` is `Cache-Control: public, max-age=31536000, immutable`, `index.html` is
`no-cache`, and HTML carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and
`Content-Security-Policy: frame-ancestors 'none'` (the `<meta>` CSP cannot set `frame-ancestors`).
A path never leaves the directory: dot segments (also encoded), dotfiles, backslashes and
symbolic links that resolve outside it are refused. A directory that is missing or has no
`index.html` fails at startup.

`stacks/local.ts` sets no `uiDirectory`; use the environment variable with it. In a stack of your
own, `uiDirectory: "/abs/path/to/dist"` (a literal path resolves against the working directory at
run time, and against the stack file's directory in `errtraq build`; prefer an absolute path or an
`env()` reference). When `errtraq build` sees a literal `uiDirectory` it copies the directory into
`<build>/ui/site`, adds `COPY ui/site /app/ui` and `ENV ERRTRAQ_UI_DIR=/app/ui` to the generated
Dockerfile, so the container serves the UI with no further setup.

`errtraq build` stores Brotli and gzip variants when they save at least 5% for compressible
files of at least 1 KiB. Standalone, Lambda and Cloud Run negotiate stored variants, use distinct
ETags and send `Vary: Accept-Encoding`; raw directories and older builds without variants serve
identity. CloudFront receives identity assets and compresses at the edge.

A UI served from another origin needs `apiCorsOrigins: ["https://ui.example.com"]` (exact origins)
on the platform, and `VITE_ERRTRAQ_API_BASE` at build time.

Status changes are optimistic. While a single update or a bulk operation is pending, the UI asks
the browser to show its generic leave-page warning; it removes the listener when all writes settle.
[Browsers may suppress the warning](https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event),
especially without user activation or on mobile. In-app navigation does not abort these requests.

Status PUTs opt into [fetch keepalive](https://developer.mozilla.org/en-US/docs/Web/API/RequestInit#keepalive),
which can let a request continue after its page closes but cannot guarantee delivery. The Fetch
standard limits the combined in-flight keepalive request bodies to [64 KiB](https://fetch.spec.whatwg.org/#http-network-or-cache-fetch) and
[rejects streaming bodies](https://fetch.spec.whatwg.org/#concept-bodyinit-extract); status bodies
are tiny JSON, not streams. A request rejected by the quota reports an error; failures roll back the optimistic
status while the page is open. Bulk updates send batches sequentially, so leaving may prevent
later batches from being started even if the current request survives.

Keepalive preserves the explicit Bearer `Authorization` header. A cross-origin PUT and its JSON
and Authorization headers require a [CORS preflight](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS);
configure `apiCorsOrigins` and allow the required headers. MDN's [browser compatibility data](https://github.com/mdn/browser-compat-data/blob/main/api/Request.json)
lists basic keepalive support in Chrome 66, Firefox 133 and Safari 13; those versions are not a
separate guarantee of keepalive with preflight. For example, [Chrome 70 rejected that combination](https://github.com/mdn/browser-compat-data/issues/16414),
and the issue does not establish the first fixed release. Test the browsers used by a cross-origin
deployment. A browser that ignores keepalive can still cancel a request on unload; one that rejects
the request reports a network failure rather than silently retrying a potentially completed write.

**AWS Lambda.** `ui: { directory: "../packages/ui/dist" }` serves the UI from the API function URL. The build packages the files in the ZIP or DuckDB image. Set `cdn: true` to use the private S3 bucket and CloudFront instead; `aliases`, `certificateArn`, `wafAclArn` or `priceClass` also select CloudFront. This provides custom domains, TLS, WAF, edge caching and HTTP/3. Parallel cold asset requests can start separate Lambda environments. Ingest must have a separate function URL. `errtraq build` copies the files and manifest to `<build>/ui`; `errtraq infra generate` verifies the manifest.

An API Gateway front door remains an open option: verify its 30 s integration timeout against artifact assembly and archive queries, its JWT authorizer algorithm list, and the one-issuer-per-authorizer limit.

**Cloud Run.** The platform setting `ui: { directory: "../packages/ui/dist" }` makes `errtraq build`
copy the build into `<build>/ui` and the image carry it at `/app/ui`; the API service serves it
(`ERRTRAQ_UI_DIR`), with the same rules as standalone, on the same origin as `/api/0`. Nothing runs
while idle (no load balancer). The API must be a service without ingest (the default `split`): the
platform rejects `ui`, `iap`, `proxyAuth`, `oidc` and `apiCorsOrigins` when they share one. Sign in
with a JWT (`issuers`), or Identity-Aware Proxy enabled directly on the service
(`iap: { members }` with `proxyAuth: { kind: "signed", preset: "google-iap", grants }`; the audience
is filled in). Example: `stacks/gcp-firestore-ui.ts`.

## Getting a JWT

The API takes JWTs only; there are no opaque API tokens. Paste one on the login page, or use
single sign-on (below). For a local server:

1. Start it: `ERRTRAQ_DATA_DIR=.errtraq node packages/cli/dist/bin.js dev --stack stacks/local.ts`
   (after `pnpm build`). It prints `JWT: ...` on startup, an errtraq-signed token for the default
   organization (valid 12 hours), and the sign-in URL.
2. Or sign in with single sign-on against the built-in development issuer: with
   `errtraq dev` running, `pnpm --filter @moriyoshi/errtraq-ui dev` serves the UI at
   `http://localhost:5173` and `.env.development` already points it at
   `http://127.0.0.1:8787/_dev/oidc`, so the "Sign in with single sign-on" button works with no
   identity provider and no password (it signs in as the fixed local user "Local developer").
   This issuer exists on loopback standalone servers only.
   `pnpm e2e:ui` also exercises this flow against a loopback Vite dev server and `errtraq dev`.
3. A deployed stack: see `docs/content/docs/auth/web-ui.mdx`.

The token lives in `sessionStorage` (this tab only). Any 401 clears it and returns to the login
page. Write actions (resolve, ignore) are hidden without the `event:write` scope, and free-text
search is hidden unless the API reports `errtraq.capabilities.textSearch`.

## Using it (UI-f)

- **Issues**: status tabs, sort, search (when the store supports it), per-row sparkline. With the
  `event:write` scope each row has a checkbox, a "select all loaded" box and a bar with Resolve /
  Ignore / Unresolve. A selection is sent in batches of at most 100 ids
  (`PUT /projects/{org}/{project}/issues/?id=...`); the rows leave the list at once and come back
  if their batch fails, and a partial failure names how many landed. Failed issues stay selected.
- **Releases** tab: the project's releases (version, created, released, deploys; "new issues" is
  always 0 because errtraq does not attribute issues to releases) and a release page with its
  deploys and artifact bundles (read-only, from `GET .../artifact-bundles/?query=<version>`).
- **Settings** tab (read-only): DSN keys with a Copy button (Clipboard API, hidden-textarea
  fallback), SDK snippets for browser JavaScript, Node and Python, `sentry-cli` environment
  variables (never a token) and retention and rate limits. A key without a `dsn` means the server
  has no public ingest URL: set `publicUrl` (standalone) or `publicIngestUrl` (AWS Lambda).
- **Theme**: System / Light / Dark in the header. System follows `prefers-color-scheme`; the
  other two set `data-theme` on `<html>`. The choice is kept in `localStorage` (best effort: a
  private window falls back to System). Colours are tokens in `src/styles.css`;
  `src/lib/contrast.test.ts` checks WCAG AA for text and 3:1 for focus rings and chart marks in
  both themes.
- **Raw JSON**: the event page's "Download JSON" saves the event through a `Blob` URL (revoked
  right after the click); the build's CSP allows it.

### Keyboard shortcuts

Ignored while focus is in an input, textarea, select or contenteditable element, and with Ctrl,
Alt or Cmd held. `?` lists them in a dialog.

| Keys | Where | Action |
|---|---|---|
| `j` / `k` | issue list | focus the next / previous row (clamped, first row when none) |
| `Enter` / `o` | issue list | open the focused issue (`Enter` is left to a focused link or button) |
| `x` | issue list | select / deselect the focused row |
| `r` / `i` / `u` | issue list | resolve / ignore / unresolve the selection, or the focused row when nothing is selected |
| `r` / `i` / `u` | issue page | the same for the open issue (only the transitions its buttons offer) |
| `/` | issue list | focus the search box (when there is one) |
| `[` / `]` | issue page | older / newer event |
| `?` | everywhere | keyboard shortcut help |

ARIA: the list stays a plain list, real DOM focus follows `j` / `k` (rows have `tabindex="-1"`),
and the focused row carries `aria-current="true"` plus a bar on its edge (not colour alone).
Selection is the row's native checkbox, so it is announced as checked. The bulk bar is a
`fieldset` with `aria-busy` while a request runs; keys are ignored until it finishes. A listbox
or grid role was not used because rows hold links and checkboxes, which those roles forbid.

## Layout

- `src/api/`: typed client (`client.ts`, errors, `Link` cursor parsing), zod schemas, TanStack
  Query hooks. Every request goes through `createApiClient`.
- `src/auth/`: token session, OIDC and proxy sign-in; `src/components/Identity.tsx`: the header
  identity and sign-out.
- `src/routes/`: code-based TanStack routes (no route generator).
- `src/components/`, `src/lib/`: stack trace, event view, frame collapsing, time formatting.

The package must not import `@moriyoshi/errtraq-core` or `-http` (`scripts/layering.mjs` checks
it): response schemas are self-contained and lenient, so the same UI works against Sentry and
GlitchTip. Event payload fields are untrusted and are only ever rendered as text.

## Tests

- Unit tests (`*.test.ts`, JSX-free) run in the root `pnpm test`.
- Browser test, opt-in: `pnpm e2e:ui`. It builds the repo and the UI, starts
  `errtraq dev --stack stacks/local.ts` on a temporary `ERRTRAQ_DATA_DIR`, seeds it with the real
  `@sentry/node` SDK, serves the build with `vite preview` and drives it with Playwright. It skips
  with a message when Chromium is missing; install it with
  `pnpm --filter @moriyoshi/errtraq-ui exec playwright install chromium`.

## Sign-in (UI-e)

Sign-in is fixed at build time by the `VITE_ERRTRAQ_*` variables (read in `src/auth/config.ts`; the CSP origins in
`src/auth/csp.ts`; the token store in `src/auth/session.ts`; the 401 handling in `src/auth/app.ts` and `proxy.ts`). The
variable table, the token and proxy modes, which UI build pairs with which stack setting, and the provider recipes
(Cognito, Entra ID, Auth0, Keycloak, Google) are in the user docs: `docs/content/docs/auth/web-ui.mdx`
(`/docs/auth/web-ui` on the docs site).

Developer notes: the identity element is `src/components/Identity.tsx` (it reads `whoami`: `user.name`, else
`user.email`, else `user.id`; rendered as text only). `pnpm e2e:keycloak` proves the Keycloak recipe against Keycloak 26.2
(`stacks/local-keycloak.ts`, realm generated by `e2e/keycloak/realm.ts`).

## Emulate locally

`pnpm emulate:aws-ui` runs a generated Lambda UI stack against winterbaume and executes five UI browser tests. Add `--cdn` to exercise the CloudFront rewrite stand-in or `--serve` to keep it running and print a JWT and DSN. It skips if the pinned winterbaume binary is absent; install it with `pnpm aws-emulator:install`. See `.agents-docs/WINTERBAUME_GAPS.md` for emulation limits. `pnpm emulate:gcp-ui` runs the generated Cloud Run services against pinned local Firestore, Pub/Sub and GCS containers; add `--iap` for a locally signed IAP stand-in or `--serve` to keep it running. It skips if Docker or a pinned emulator image is unavailable. See `.agents-docs/GCP_EMULATOR_GAPS.md` for the browser subset and limitations.
