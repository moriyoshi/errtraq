# @moriyoshi/errtraq-ui

The Errtraq web UI: a static SolidJS single-page app (Vite, TanStack Router and Query) that talks
to the Sentry-compatible `/api/0`, signed in with a Bearer token (pasted, or from an OIDC provider
with PKCE) or through an identity-aware proxy. It is published prebuilt (the package holds only
`dist/`) and is configured from the stack, not built per deployment. Which sign-in the stack gives
it: [Signing in to the web UI](../../docs/content/docs/web-ui/signing-in.mdx).
Design: [WEB_UI_DESIGN](../../.agents-docs/LTM/web-ui.md#historical-sources).

## Run it

```sh
pnpm --filter @moriyoshi/errtraq-ui dev        # http://localhost:5173, proxies /api/0
pnpm --filter @moriyoshi/errtraq-ui build      # dist/ (strict CSP, no inline script or style; the settings stay placeholders)
pnpm --filter @moriyoshi/errtraq-ui preview
```

The dev and preview servers proxy `/api/0` to `http://127.0.0.1:8787`, the default address of
`errtraq dev --stack stacks/local.ts`. Override it with `ERRTRAQ_API_TARGET=http://host:port`.

`pnpm dev:local` (after `pnpm build`) runs that server with `--write-env .env.local`: it writes the
DSN, the JWT, the API target and the development issuer to the repository-root `.env.local` (mode
0600, git-ignored, replaced on every run). `pnpm --filter @moriyoshi/errtraq-ui dev` and
`pnpm seed:ui` then pick them up, so a non-default `ERRTRAQ_PORT` needs no other change. Variables
set in the shell still win. Only `vite dev` and `vite preview` read that file, never `vite build`.
For another local stack, pass the same flag:
`node packages/cli/dist/bin.js dev --stack stacks/local-oidc.ts --write-env .env.local`.

### Smoke-test data

`pnpm seed:ui` fills a running server with enough to click through every screen. It reads the DSN
and JWT from the env file above, or pass the `DSN:` and `JWT:` lines `errtraq dev` prints:
`pnpm seed:ui -- --dsn <DSN> --token <JWT>`. It sends about 105 events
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
ERRTRAQ_DATA_DIR=.agents-workspace/tmp/ui-smoke pnpm dev:local
pnpm seed:ui
pnpm --filter @moriyoshi/errtraq-ui dev
```

## Hosting the build

The build is static files that the API serves on the same origin as `/api/0`. The build leaves
two placeholders in `dist/index.html`: the JSON data block
`<script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>` and the CSP's
`connect-src 'self' __ERRTRAQ_CONNECT_SRC__`. Whatever deploys the UI renders them once from the
stack (`renderUiShell` in `packages/core/src/ui-settings.ts`, Terraform's `ui-shell.tf`, the Helm
values `errtraq infra generate` writes, or the standalone process at start), and the servers send
that shell as it is. The rendered settings are the stack's `ui` block and what it implies; see
[UI settings](../../docs/content/docs/web-ui/build-settings.mdx). Which setting each platform
takes, the serving rules (SPA fallback, cache and security headers, path checks) and compression
are in the user docs: [Hosting the web UI](../../docs/content/docs/web-ui/hosting.mdx)
(`/docs/web-ui/hosting` on the docs site). The sign-in modes are in
[Signing in to the web UI](../../docs/content/docs/web-ui/signing-in.mdx).

Developer notes:

- The dev server renders the data block itself from the `VITE_ERRTRAQ_*` variables (and
  `.env.development`, or the `.env.local` that `errtraq dev --write-env` writes), and drops the CSP
  tag, because HMR needs inline scripts. These variables exist for the dev and preview servers
  only; a user never sets them. `pnpm preview` serves `dist/` with the shell rendered from the same
  settings by `renderUiShell`, production CSP included, so single sign-on against `errtraq dev`
  works there too (the development issuer accepts both `:5173` and `:4173`). A `dist/` whose shell
  is already rendered is served as it is.

- `pnpm dev` serves the sources and `pnpm preview` serves `dist/`, both through Vite and not
  through the Errtraq handler, so the SPA fallback comes from Vite and the cache and security
  headers of the docs page do not apply. To see the real rules, point `errtraq dev` at the build:

  ```sh
  ERRTRAQ_UI_DIR=packages/ui/dist ERRTRAQ_DATA_DIR=.errtraq node packages/cli/dist/bin.js dev --stack stacks/local.ts
  ```

- The handler is `createUiHandler` in `packages/http/src/static-ui.ts`; each platform supplies a
  file reader (`packages/platforms/*/src/ui-files.ts`, shared cases in `uiFileReaderContract` of
  `packages/testing`). `errtraq build` copies and compresses the files in
  `packages/cli/src/ui-build.ts`. Change the SPA fallback `Accept` rule together with the
  CloudFront Function `infra/modules/aws/static-site/spa-rewrite.js`.
- A stack example per platform: `stacks/aws-dynamodb-ui.ts`, `stacks/aws-dynamodb-alb-ui.ts`,
  `stacks/gcp-firestore-ui.ts`, `stacks/cloudflare-ui.ts`.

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
3. A deployed stack: see `docs/content/docs/web-ui/signing-in.mdx`.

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
  always 0 because Errtraq does not attribute issues to releases) and a release page with its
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
- **Status changes are optimistic.** The row or the issue page shows the new status at once and
  restores it if the server refuses. While a single update or a bulk operation is pending, the UI
  asks the browser to show its generic leave-page warning (`beforeunload`) and removes the
  listener when all writes settle. [Browsers may suppress the warning](https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event),
  especially without user activation or on mobile. In-app navigation does not abort these
  requests.
- **Keepalive.** Status PUTs opt into [fetch keepalive](https://developer.mozilla.org/en-US/docs/Web/API/RequestInit#keepalive),
  which can let a request continue after its page closes but cannot guarantee delivery. The Fetch
  standard limits the combined in-flight keepalive request bodies to [64 KiB](https://fetch.spec.whatwg.org/#http-network-or-cache-fetch) and
  [rejects streaming bodies](https://fetch.spec.whatwg.org/#concept-bodyinit-extract); status
  bodies are tiny JSON, not streams. A request rejected by the quota reports an error, and failures
  roll back the optimistic status while the page is open. Bulk updates send batches sequentially,
  so leaving may prevent later batches from being started even if the current request survives.
- **Keepalive and CORS.** Keepalive preserves the explicit Bearer `Authorization` header. A
  cross-origin PUT with its JSON and Authorization headers requires a [CORS preflight](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS),
  so configure `apiCorsOrigins` (the standalone server allows `Authorization`, `Content-Type` and
  `If-Match`). MDN's [browser compatibility data](https://github.com/mdn/browser-compat-data/blob/main/api/Request.json)
  lists basic keepalive support in Chrome 66, Firefox 133 and Safari 13; those versions are not a
  separate guarantee of keepalive with preflight. For example, [Chrome 70 rejected that combination](https://github.com/mdn/browser-compat-data/issues/16414),
  and the issue does not establish the first fixed release. Test the browsers used by a
  cross-origin deployment. A browser that ignores keepalive can still cancel a request on unload;
  one that rejects the request reports a network failure rather than silently retrying a
  potentially completed write.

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

Sign-in comes from the settings document in the page's `errtraq-config` data block (read in `src/auth/config.ts`; the
token store in `src/auth/session.ts`; the 401 handling in `src/auth/app.ts` and `proxy.ts`). The deployment renders it from
the stack; the dev server renders it from the `VITE_ERRTRAQ_*` variables. The `ui` block, the token and proxy modes and what
each stack setting implies are in the user docs:
`docs/content/docs/web-ui/signing-in.mdx` (`/docs/web-ui/signing-in` on the docs site). The provider recipes are in
`openid-providers.mdx` (Cognito, Entra ID, Auth0, Keycloak), `github-sign-in.mdx` and `google-sign-in.mdx` beside it, and
the proxy mode in `behind-a-proxy.mdx`.

Developer notes: the identity element is `src/components/Identity.tsx` (it reads `whoami`: `user.name`, else
`user.email`, else `user.id`; rendered as text only). `pnpm e2e:keycloak` proves the Keycloak recipe against Keycloak 26.2
(`stacks/local-keycloak.ts`, realm generated by `e2e/keycloak/realm.ts`).

## Emulate locally

`pnpm emulate:aws-ui` runs a generated Lambda UI stack against winterbaume and executes five UI browser tests. Add `--cdn` to exercise the CloudFront rewrite stand-in or `--serve` to keep it running and print a JWT and DSN. It skips if the pinned winterbaume binary is absent; install it with `pnpm aws-emulator:install`. See `.agents-docs/LTM/WINTERBAUME_GAPS.md` for emulation limits. `pnpm emulate:gcp-ui` runs the generated Cloud Run services against pinned local Firestore, Pub/Sub and GCS containers; add `--iap` for a locally signed IAP stand-in or `--serve` to keep it running. It skips if Docker or a pinned emulator image is unavailable. See `.agents-docs/LTM/GCP_EMULATOR_GAPS.md` for the browser subset and limitations.
