# In-browser Errtraq demo: UI, sample app and a bash terminal on an in-memory backend

## Context

The owner wants a completely self-contained Errtraq demo that runs in the browser with no servers: everything in memory
(no IndexedDB, no service worker state that the browser may discard), a bash-compatible shell that can run the `errtraq`
CLI and `curl` against the emulated API, and an instrumented demo page whose errors flow through the real ingest path
via the Sentry browser SDK. Layout: split view (Errtraq UI on the left; sample app and terminal on the right). Published
at `errtraq.dev/demo/` beside the docs.

Exploration showed this is mostly composition: core and http are Web-standard by rule (they already bundle for Workers);
`createApiApp` (`packages/http/src/api.ts:187`), `createIngestApp` (`packages/http/src/ingest.ts:207`) and
`composeRoleWorkers` (`packages/http/src/role-workers.ts:107`, "Workers-safe") can run in a page and be called with
`app.fetch(new Request(...))`. Every port has an in-memory implementation, but the store and blob ones exist only as test
classes in the private `@moriyoshi/errtraq-testing` package (which pulls in vitest). The UI already routes every API call
through one client (`packages/ui/src/api/client.ts:109`) and keeps the token in `sessionStorage["errtraq.token"]`. The
CLI cannot run in a browser as-is (`packages/cli/src/bin.ts` imports esbuild, pg, cloud SDKs, fs at top level), but the
crypto it uses is WebCrypto in core (`generateErrtraqKeyPair`, `publicJwksOf`, `mintErrtraqJwt` in
`packages/core/src/errtraq-jwt.ts`; `generateClientSecret` in `core/src/client-secret.ts`). No shell or terminal exists in
the workspace; `just-bash` (Apache-2.0, a TypeScript bash with an in-memory filesystem and TypeScript custom commands,
browser build) and `@xterm/xterm` (MIT) fit.

## Architecture

One document owns the backend; everything else talks to it in the same tab.

```
/demo/  (shell page: backend + split layout)
 ├─ left:  <iframe src="/demo/app/">   Errtraq UI, unmodified code, fetch shim -> parent backend
 └─ right: tabs
     ├─ Sample app  <iframe src="/demo/shop/">  @sentry/browser -> DSN on the demo origin -> shim -> ingest
     └─ Terminal    xterm.js + just-bash (errtraq, curl custom commands) -> backend.fetch
```

- **Backend in the shell page's main thread**: `createBrowserBackend()` from a new `platform-browser` package. Same-origin
  iframes reach it as `window.parent.__errtraqDemo`. Nothing in a service worker (its in-memory state could be dropped).
- **Fetch shim** (a same-origin module loaded first in each iframe document): requests to `<origin>/demo/api/0/*` and
  `<origin>/demo/api/<projectId>/envelope|store/` go to `backend.fetch(request)`; everything else to the real `fetch`.
  Allowed by the UI's CSP (same-origin script, no network). The UI's `VITE_ERRTRAQ_API_BASE` is `/demo` for this build.
- **Everything resets on reload** (by design: in memory only), with a "Reset demo" button that rebuilds the backend.

## Slices

### B1. Memory store and blob adapters (new packages)
- `packages/adapters/store-memory` (`@moriyoshi/errtraq-store-memory`) from `packages/testing/src/memory-active.ts`
  (`MemoryActiveStore`, plus the `shared.ts` helpers it needs) and `packages/adapters/blob-memory` from
  `memory-other.ts` (`MemoryBlobStore`). Each exports the triple `manifest` / `create(config, bindings)` / `infra`
  (infra: none), depends on core only, `runtimes: ["node", "browser"]`, `requires: ["long-lived-process",
  "shared-process-state"]` like `kv-memory`. Copy `packages/adapters/kv-memory`'s `package.json` exports /
  publishConfig / tsconfig paths pattern (`scripts/check-exports.mjs`).
- Add a simple `textSearch` capability to the memory store (case-insensitive substring over title, culprit, message) so
  the UI's free-text search works in the demo; extend the ActiveStore contract suite's text-search cases to run against it.
- `packages/testing` re-exports the moved classes (keeps every existing test import working); the contract suites keep
  running against them. Real `Clock` passed everywhere in the demo (the testing defaults use a frozen `FakeClock`).
- Add `"browser"` to `kv-memory` and `queue-memory` manifests' runtimes. Use `queue-memory`'s `MemoryQueue` (has `idle()`,
  wakes on send) for the pipeline.

### B2. `packages/platforms/browser` (`@moriyoshi/errtraq-platform-browser`)
- `createBrowserBackend({ baseUrl, clock?, seed? })` returns `{ fetch(request), dsn, apiUrl, token, publicJwks,
  privateJwk, store, reset(), stop() }`:
  - adapters: store-memory, blob-memory, kv-memory (KV + durable KV), queue-memory; no archive, no subject index.
  - `createIngestApp` + `createApiApp` mounted on one Hono app under `/demo` (`ingestUrl`/`publicApiUrl` set so key lists
    show a DSN; `rateLimit: null`; alert channels: one in-memory "log" channel whose deliveries appear in the terminal).
  - pipeline via `composeRoleWorkers({ roles: ["api", "consumer", "cron"] })`: the queue pull loop with an
    `AbortController`; cron through `setInterval` + `cronMatches` (move `cronMatches` from
    `packages/platforms/standalone` to core or http, since platforms cannot import each other).
  - auth: generate an ES256 key pair in memory, configure the `errtraq` issuer with inline JWKS (no JWKS fetch), mint a
    token for org `default` with `event:*` and `alerts:*` scopes (same shape as `setUpDev()` in
    `packages/platforms/standalone/src/index.ts:203-257`, without its disk-backed key).
  - bootstrap org/project `default` (`bootstrapProject`), then seed: port `scripts/seed-ui-smoke.mjs`'s scenario
    (hot issue, warm issues, fingerprinted, chained cause, unicode, fatal, message events, overflow payload, releases,
    resolved/ignored statuses, one regression) as envelopes built in code and posted through the ingest app, with
    `receivedAt` spread over the last days by a clock offset.
- `"errtraqWorkersRuntime": "./src/index.ts"` in its package.json so `scripts/check-layering.mjs` enforces Web-standard
  code. Imports only core, http and the memory adapters.

### B3. `packages/demo` (private app, Vite)
- Shell page `index.html` + `src/shell.ts`: starts the backend, renders the split view (resizable divider; stacks
  vertically under ~900px), the right-hand tabs, a top bar (Reset demo, links to docs), and exposes
  `window.__errtraqDemo = { fetch, dsn, token }`.
- `app/` entry: the UI built from `packages/ui` with base `/demo/app/`, `VITE_ERRTRAQ_API_BASE=/demo`, the fetch shim
  module first, and the minted token placed in `sessionStorage` by the shim, so the UI opens signed in.
- `shop/` entry: the sample app, a small instrumented storefront using `@sentry/browser` (new dependency, pinned to
  11.15.0 to share `@sentry/core` with the existing `@sentry/node`), `release` and `environment` set, user context,
  breadcrumbs. Buttons cause real failures: a TypeError in checkout, an unhandled promise rejection, a failed `fetch` to a
  missing endpoint, a handled `captureMessage` warning, a burst (frequency alert), and a "fix and redeploy" toggle that
  bumps the release to show resolve-then-regress.
- Own CSPs per document (`style-src` must allow xterm's injected styles on the shell page only).
- UI changes needed in `packages/ui` (generic, also useful outside the demo): honour Vite `base` in the router
  (`createRouter({ basepath })`, `packages/ui/src/router.tsx:34`), and build `/login` and `/auth/callback` URLs from the
  base (`packages/ui/src/auth/oidc.ts:109,283`). No dependency on errtraq packages (layering forbids it).

### B4. Terminal
- `@xterm/xterm` + `@xterm/addon-fit` for the terminal, `just-bash` 3.6.1 (pinned; the 3.6.2 release is under two weeks
  old) for the shell, network disabled.
- Session wrapper: each line runs through `bash.exec(line, { env, cwd })`; env and cwd are captured after each line so
  `export` and `cd` persist like an interactive shell. Line editing and history (up/down), Ctrl+C, `clear`.
- Preset environment: `ERRTRAQ_URL` (the demo origin + `/demo`), `ERRTRAQ_DSN`, `ERRTRAQ_TOKEN`; files: `~/README`,
  `~/.errtraq/keys/errtraq-private.jwk` and `errtraq-public.jwks.json` (the demo issuer's keys), `~/stack.ts` (the demo
  stack, read-only, for `errtraq validate`).
- Custom `curl` (just-bash has no `curl` without network config): `-X`, `-H`, `-d`/`--data`/`--data-binary @file`,
  `-s`, `-i`, `-o`, `-w '%{http_code}'`, `-f`, `--compressed` ignored; only URLs under `$ERRTRAQ_URL` are served (anything
  else answers "this demo has no network"). Routes to `backend.fetch`.
- Custom `errtraq`: a browser dispatcher with the CLI's usage text and output formats, reusing core functions:
  `keys generate|public --key`, `token mint` (key from the virtual FS), `token secret generate`, `validate` (the demo
  stack), `project rate-limits` (on the in-memory store), `bootstrap` (prints the DSN); other commands print "not
  available in the browser demo" with a docs link. A parity test runs the same commands through the real CLI functions in
  Node and compares outputs.
- `help` and a welcome banner with a guided tour: mint a token, `curl` the issue list, send an event with `curl` to the
  envelope endpoint, watch it appear in the UI.

### B5. Publish and document
- `.github/workflows/docs.yml`: build `packages/demo` with base `/demo/` and copy it into `docs/out/demo/` before the
  Pages upload; widen its `paths:` trigger to the demo's inputs. `404.html` fallbacks for the iframe SPAs.
- Docs: a "Try it in the browser" page and a link from the docs home and README.

## Critical files
- New: `packages/adapters/store-memory/*`, `packages/adapters/blob-memory/*`, `packages/platforms/browser/*`,
  `packages/demo/*`.
- Moved/re-exported: `packages/testing/src/memory-active.ts`, `memory-other.ts` (`MemoryBlobStore`), `shared.ts`.
- Changed: `packages/ui/src/router.tsx`, `packages/ui/src/auth/oidc.ts`, `packages/adapters/kv-memory/src/stack.ts`,
  `packages/adapters/queue-memory/src/stack.ts`, `cronMatches` (standalone -> core or http), `.github/workflows/docs.yml`,
  `pnpm-workspace.yaml`/root `package.json` (new deps: `just-bash`, `@xterm/xterm`, `@xterm/addon-fit`,
  `@sentry/browser`), `scripts/layering.mjs` if the demo app needs a rule.

## Verification
- Unit: store-memory and blob-memory pass the existing contract suites (`packages/testing`); platform-browser tests drive
  `backend.fetch` in vitest: ingest an envelope, see it recorded and listed, alert rule fires to the log channel, cron
  runs; terminal tests run the session wrapper, `curl` and `errtraq` commands against a backend (env/cwd persistence,
  pipes, `-w '%{http_code}'`, token mint output equals the Node CLI's for the same key).
- Gate: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `node scripts/check-layering.mjs`, `node scripts/check-exports.mjs`.
- E2E (Playwright, new `pnpm e2e:demo` lane in CI): load `/demo/`; the UI pane shows the seeded issues signed in; click
  "TypeError in checkout" in the sample app and see the issue appear in the UI; in the terminal run
  `curl -s -H "authorization: Bearer $ERRTRAQ_TOKEN" $ERRTRAQ_URL/api/0/projects/default/default/issues/ | head -c 200`
  and `errtraq token mint --key ~/.errtraq/keys/errtraq-private.jwk --stack ~/stack.ts --org default`; "Reset demo"
  clears state; reload starts fresh; no network requests leave the page except static assets (asserted via request log).
- Manual: open the built demo from `docs/out/demo/` with a static server, light and dark themes, phone width (stacked),
  and check the docs deploy serves it at `/demo/`.

## Backend interface (the contract between B2 and B3/B4)

`@moriyoshi/errtraq-platform-browser` exports:

```ts
export interface DemoAlert { at: string; channel: string; title: string; body: unknown }

export interface DemoBackend {
  /** Answers API and ingest requests under `baseUrl` (anything else: 404). */
  fetch(request: Request): Promise<Response>;
  /** e.g. `https://errtraq.dev/demo`; the API is `${baseUrl}/api/0/`, ingest `${baseUrl}/api/<projectId>/envelope/`. */
  readonly baseUrl: string;
  readonly dsn: string;                 // public key as username, `${baseUrl}/<projectId>` shape per api-mappers
  readonly token: string;               // a minted errtraq JWT for org `default` (event:*, alerts:*)
  readonly issuer: string;              // "errtraq:demo"
  readonly privateJwk: JsonWebKey;      // the demo issuer's private key (the terminal's ~/.errtraq/keys)
  readonly publicJwks: { keys: JsonWebKey[] };
  readonly store: ActiveStore;          // for `errtraq project rate-limits` in the terminal
  /** Deliveries of the in-memory "log" alert channel. */
  onAlert(listener: (alert: DemoAlert) => void): () => void;
  /** Stops the pipeline and timers. */
  stop(): void;
}

export function createBrowserBackend(options: {
  baseUrl: string;
  clock?: Clock;          // default: the real clock
  seed?: boolean;         // default true: the seed scenario
}): Promise<DemoBackend>;
```

Reset = `stop()` the old backend and create a new one.
