# Plan: web UI ergonomics, a prebuilt UI configured by the stack

Status: adopted and implemented 2026-12-07 as section 4b describes (render once, by the tool that holds the values),
not as the request-time rendering of slices 2, 3 and 5. Supersedes `UI_BUILD_PIPELINE_PLAN.md`. Differences from the
text below: Kubernetes gets the rendered shell in the API workload's Helm values from `infra generate` (no ConfigMap and
no Helm templating of its own); Lambda always takes it as `ERRTRAQ_UI_SHELL` (no layer); CloudFront is rendered by
Terraform too (no `errtraq build` rendering, no literal-only rule); `base` and `apiBase` are not stack settings (no
`errtraq ui export`: the UI is always served by its stack's origin; the demo keeps both through its own Vite build); no
harness around Terraform.

Scope: how the web UI gets its settings and reaches a deployment, from a project that installed the npm packages and
has no checkout. Everything below was checked against the code on 2026-12-07 (`packages/ui`, `packages/cli/src/{ui-command,ui-build,build,dev-env-file}.ts`,
`packages/http/src/static-ui.ts`, the five platform `stack.ts` files, `infra/modules/aws/static-site`, the docs under
`docs/content/docs/web-ui` and the platform pages).

## 1. The user journey today

### What is compiled into the UI

`packages/ui/src/auth/config.ts` reads `import.meta.env.VITE_ERRTRAQ_AUTH`, `..._OIDC_ISSUER`, `..._OIDC_CLIENT_ID`,
`..._OIDC_SCOPES`, `..._OIDC_TOKEN`, `..._PROXY_LOGOUT_URL` once at module load into the top-level constants `authMode`,
`oidcConfig`, `proxyLogoutUrl`; `src/api/instance.ts` reads `VITE_ERRTRAQ_API_BASE`; `src/lib/base.ts` reads Vite's
`BASE_URL`. `vite.config.ts` (`csp()` plugin) fills the `connect-src` of the `<meta http-equiv="Content-Security-Policy">`
in `index.html` from the API base, the issuer origin and `VITE_ERRTRAQ_OIDC_CONNECT_SRC` through `connectSources()` in
`src/auth/csp.ts`. Nine consumers of these constants (`main.tsx`, `session.ts`, `app.ts`, `Identity.tsx`,
`HeaderTools.tsx`, `instance.ts`, `login.tsx`, `callback.tsx`, `settings.tsx`) all read them synchronously.

The published `@moriyoshi/errtraq-ui` is the source plus Vite 8 (`files`: `src`, `index.html`, `vite.config.ts`,
`build.mjs`); `errtraq ui build` (`packages/cli/src/ui-command.ts`, `loadUiBuilder`) imports its `./build` export and
runs Vite in the user's project. Vite brings native binaries (Rolldown about 17 MB and Lightning CSS about 9 MB per
platform) and must be installed at exactly the CLI's version. The built output is about 0.9 MB of static files.

The servers add only `Content-Security-Policy: frame-ancestors 'none'`, `Referrer-Policy: no-referrer` and
`X-Content-Type-Options: nosniff` (`HTML_HEADERS` in `static-ui.ts`, `UI_ASSET_HEADERS` on Cloudflare, the
`aws_cloudfront_response_headers_policy` in `infra/modules/aws/static-site/main.tf`). The page's whole policy (no inline
script or style) is the `<meta>` tag the build wrote.

### Steps, from an installed-package project

The common prefix on every cloud platform:

1. `pnpm add -D @moriyoshi/errtraq-ui` at the CLI's version (plus Vite's native dependencies).
2. Decide the sign-in style and set the matching `VITE_ERRTRAQ_*` variables, in the shell or a `.env` file, from the
   pairing table in `web-ui/signing-in.mdx` (8 rows).
3. `errtraq ui build` (writes `dist/ui`).
4. Point `ui.directory` (`uiDirectory` on standalone) at `dist/ui`. The path resolves against the stack file in
   `errtraq build` and against the working directory at run time on standalone (the docs say so and tell the user to
   prefer an absolute path or `env()`).
5. `errtraq build`, then the platform's deploy steps (`docker build` and push, `infra generate --image-digest`,
   `terraform apply`; the Lambda ZIP or the S3 upload; the Worker assets).

Per sign-in style, the values that must agree between the UI build and the stack, with nothing checking them:

| Sign-in | UI build must say | Stack must say | Also agree with |
| --- | --- | --- | --- |
| Pasted JWT | nothing | `issuers` with the `errtraq` preset | |
| Built-in GitHub/Google | `OIDC_ISSUER=<tokenIssuer.publicUrl>/signin`, `OIDC_CLIENT_ID=<signin.clientId>` | `tokenIssuer.signin`, the `errtraq` issuer | `signin.uiOrigins` must list the UI's real origin |
| External OIDC | `OIDC_ISSUER`, `OIDC_CLIENT_ID`, often `OIDC_CONNECT_SRC` (Cognito), `OIDC_TOKEN` (Entra), `OIDC_SCOPES` | an `issuers` entry with the same `issuer`, the `audience` the client id maps to, `grants` | the provider's redirect URI `<origin>/auth/callback` |
| Identity-aware proxy | `AUTH=proxy`, `PROXY_LOGOUT_URL` | `proxyAuth` (preset per proxy), `iap` or `alb` or Access | the proxy's own sign-out URL |
| UI on another origin | `API_BASE` | `apiCorsOrigins` listing the UI origin | |
| `errtraq dev` | the dev issuer and `errtraq-dev` | nothing (implied) | written by `--write-env` |

Per platform, on top:

| Platform | Where the build goes | Extra |
| --- | --- | --- |
| Standalone, local | `uiDirectory` or `ERRTRAQ_UI_DIR` | `errtraq dev` prints a sign-in URL on port 5173 that only exists with a Vite dev server; to use the UI you build it with `.env.local` and point `uiDirectory` at it |
| Standalone container | copied into the image, `ERRTRAQ_UI_DIR=/app/ui` | image per settings |
| AWS Lambda, direct | inside the API function ZIP or DuckDB image | 4 MB per file |
| AWS Lambda, ALB | same | about 737 KB per file |
| AWS CloudFront | `<build>/ui` uploaded by Terraform | `infra generate` verifies the manifest |
| Cloud Run (API or web front) | image at `/app/ui` | image per settings, digest re-pinned |
| Cloudflare | Worker static assets from `<build>/ui/workers` | assets per settings |
| Kubernetes | image at `/app/ui`, Helm values from the digest | image per settings, digest re-pinned |

Counting the simplest cloud case (Cloud Run with the built-in Google sign-in): 2 extra commands, 1 extra package with
native binaries, 4 values typed twice (`publicUrl`, `clientId`, origin, mode), 1 relative path with two resolution
rules, and 0 checks.

### The pain points

- **Duplicated settings with no check.** `web-ui/signing-in.mdx` ends with "a mismatched pair fails to sign in, and
  nothing checks it at build time". The failure is a 401 on every call or a sign-in page that should not exist.
- **A dev footgun the docs recommend.** `errtraq dev --write-env .env.local` writes `VITE_ERRTRAQ_OIDC_ISSUER=http://127.0.0.1:8787/_dev/oidc`,
  and `buildUi` loads `.env.local` for the production mode too (Vite loads `.env.local` in every mode, and `build.mjs`
  copies the loaded values into `process.env`). `web-ui/local-development.mdx` says a later `errtraq ui build` "picks the
  two UI variables up" as a feature. The same directory then bakes the loopback issuer into a production UI, silently.
- **Values only known at apply time cannot reach the UI at all.** `tokenIssuer.publicUrl` and `proxyAuth` fields may be
  `variable()` references; the issuer URL must then be typed as a literal for the UI anyway.
- **A heavy toolchain in the user's project**, for a 0.9 MB static output: Vite 8 with native Rolldown and Lightning CSS,
  pinned to the CLI's version, running on the user's machine and CI (and inside any Dockerized `errtraq build`, where the
  binaries must match the container's platform). The build takes seconds to tens of seconds, every time.
- **One image per sign-in setup**, so a staging image cannot be promoted to production when they sign in differently, and
  every settings change is a UI rebuild, an image rebuild, a push, a new digest to pin, and an apply.
- **Local UI is not one command.** `errtraq dev` serves the API, prints a URL for a Vite dev server that only a contributor
  runs, and the user must build the UI separately and set `uiDirectory` or `ERRTRAQ_UI_DIR`.
- **The docs carry the burden**: an 8-row pairing table, a UI step on every platform page (Cloudflare, Cloud Run, ALB,
  oauth2-proxy, IAP), a `VITE_*` table, and "the build and the stack must be a pair" repeated five times.
- **Maintenance inside the repository**: the e2e `global-setup.ts` sets and deletes `process.env.VITE_*` four times to
  build four UI variants; `scripts/gcp-emulated/ui`, `scripts/cloudflare-emulated/ui` and `scripts/dev-signin` each do
  their own; `verify-packaging.mjs` runs Vite from a packed tarball.

## 2. The options compared

Criteria used for each: user experience, apply-time values, CSP and security, caching and CDN behaviour, image reuse
across environments, size of the change, migration from today.

### A. Keep the separate build, add checks

`errtraq build` compares the settings baked into `ui.directory` (recorded by `errtraq ui build` in a sidecar JSON) with
the stack and fails on a mismatch; `errtraq ui build --stack` fills the variables from the stack.

- UX: removes the silent mismatch; keeps two commands, Vite in the project, the path, the rebuilds.
- Apply-time values: still impossible.
- CSP: unchanged. CDN: unchanged. Image reuse: none.
- Change: small (a sidecar and a comparison). Migration: trivial.
- Verdict: a patch on the symptom. The rest of the pain stays.

### B. The existing plan, the UI built from the stack inside `errtraq build` (`UI_BUILD_PIPELINE_PLAN.md`)

- Fixes: the duplication and the mismatch (one derivation, `uiSettings(stack)`), one command, the dev footgun
  (no `.env` files read), the docs' pairing table becomes "what the stack implies".
- Leaves painful: Vite and its native binaries in every user project and CI, at the CLI's version; a build on every
  `errtraq build` (the plan adds a cache key to soften it); `errtraq dev` must run Vite before it can serve the UI;
  a `variable()` in a UI-visible setting fails the build with a hint, so the issuer URL still has to be a literal.
- Makes worse: the image now changes whenever a sign-in setting changes, "automatic and invisible" in the plan's own
  words, and the plan has to add warnings for it; `errtraq build` acquires a dependency on Vite and its platform
  binaries, which also breaks the "build inside `docker build`" case the plan has to document around; the published
  package keeps shipping source plus toolchain; the repository keeps every emulation lane building UI variants.
- CSP: unchanged (compiled in). CDN: unchanged. Image reuse: none, and now a settings change silently changes the digest.
- Change: medium to large (five slices across the UI package, the CLI, every platform's build, dev, docs).
- Verdict: the right derivation, attached to the wrong delivery mechanism. The root cause, settings compiled into the
  bundle, is kept, and the cost of that choice (a toolchain in the deploy path) is spread onto every user.

### C. One prebuilt, published UI, configured at deploy time by the stack (recommended)

`@moriyoshi/errtraq-ui` publishes `dist/` (static files, no Vite). The settings are a small JSON document derived from
the stack (the same `uiSettings` derivation as plan B). The document reaches the browser inside `index.html` as a
`<script type="application/json" id="errtraq-config">` data block, and the same rendering step fills the CSP
`connect-src` of the existing `<meta>` tag. The rendering is one pure function, `renderUiShell(html, settings)`, called
where the shell is served (standalone, Lambda, Cloud Run, Kubernetes, the Cloudflare Worker) or, where nothing of
Errtraq's runs in front of the file (S3 behind CloudFront), by `errtraq build` when it copies the UI.

Why a data block and not a fetched `config.json`: a JSON data block is not a script (the HTML "prepare the script
element" algorithm returns before the CSP inline check for a non-JavaScript type), so the policy stays `script-src 'self'`
with no inline script and no nonce; the settings arrive with the page, so the nine consumers stay synchronous constants
(the UI refactor is `config.ts` only, not an async boot); there is no second request, no race with the router, no
caching question of its own (the shell is already `Cache-Control: no-cache` with an `ETag`), and nothing new for a proxy
or a CDN to route. A fetched document would also need an unauthenticated endpoint under `/api/0/` (the only path every
front forwards) or a new CloudFront behaviour, and a `<meta name="errtraq-config" content="...">` would need attribute
escaping for the same result.

- UX: `pnpm add -D @moriyoshi/errtraq-ui` (static files only) and `ui: {}` on the platform; `errtraq build` does the
  rest. No second command, no variables, no path, no toolchain. Changing a sign-in setting is a stack change and an
  apply, as for `issuers` today; the image does not change.
- Apply-time values: handled wherever a server renders the shell. The document travels like `ERRTRAQ_AUTH_CONFIG`
  does (a module input with `variable()` references, `jsonencode`d by Terraform into `ERRTRAQ_UI_CONFIG`), so
  `tokenIssuer.publicUrl` as a variable just works. The one exception is CloudFront, where `errtraq build` renders the
  file and UI-visible settings must be literals or build-phase `env()` (same limit as plan B, on one platform instead
  of five; a later follow-up can let the `static-site` module render `index.html` with `templatefile`).
- CSP and security: identical policy to today, the `<meta>` tag keeps `script-src 'self'` and no inline script or
  style; `connect-src` is rendered from the same document the app reads, so they cannot diverge (today they can:
  `buildUi` had to copy `.env` values into `process.env` for exactly this reason). The data block is served by the
  same origin and server as the JavaScript, so it adds no trust boundary. `frame-ancestors 'none'` stays a header.
- Caching and CDN: the shell is already revalidated on every navigation (`no-cache`, `ETag`), the hashed `assets/*`
  are untouched and stay immutable; a rendered shell gets an `ETag` that covers the settings. On Cloudflare the shell
  (`/` and `/index.html`) moves into `run_worker_first`; one Worker invocation per page load, the assets stay on the
  edge. On CloudFront nothing changes at serve time.
- Image reuse: a container image is settings-free; the same digest serves staging and production, Helm values or Cloud
  Run environment carry the document.
- Change: medium. The UI change is small (one module, one Vite plugin, a renderer); the CLI loses `errtraq ui build`'s
  Vite dependency and gains a copy step; every platform gains one environment value and one module input, in the shape
  `auth_config` already has; the e2e and emulation lanes get simpler (one build, variants by document).
- Migration: `ui.directory` keeps working for a prebuilt directory (a UI built from a fork), and an old `VITE_*` build
  copied through the new `errtraq build` is left as it is with a printed note (the renderer finds no placeholder). The
  `VITE_ERRTRAQ_*` variables remain the contributor's input to the Vite dev server only.

Honest costs of C: a UI that reads its settings from the page cannot have the proxy or OIDC branch tree-shaken away
(a few KB, not measurable against 0.9 MB); a prebuilt UI can be served under a path (`--base`) only if the renderer
rewrites the two root-relative asset URLs in `index.html` and the document carries `base` (the bundles contain no
root-relative URLs, checked against `packages/ui/dist/assets/*.js`); the release workflow must build the UI once before
`pnpm -r publish`; a fork that changes UI source has to build it itself (`pnpm --filter @moriyoshi/errtraq-ui build`)
and use `ui.directory`.

### D. Hybrid: C by default, plan B's in-pipeline Vite build as an opt-in

`ui: { build: true }` runs Vite inside `errtraq build` from a source package. This keeps a toolchain path alive in the
CLI for the rare fork, at the cost of two packages (`-ui` and `-ui-src`) or one heavy one, and two code paths to test
in every lane. Not recommended: the fork case is served by `ui.directory` with a directory the fork built itself.

### Summary

| | A. checks only | B. stack-built in `errtraq build` | C. prebuilt, rendered by the stack | D. hybrid |
| --- | --- | --- | --- | --- |
| Commands for the user | 2 | 1 | 1 | 1 |
| Vite in the user's project | yes | yes | no | optional |
| Mismatch possible | detected | no | no | no |
| `variable()` in UI settings | no | no (fails with hint) | yes, except CloudFront | as B or C |
| Image reuse across environments | no | no | yes | as C |
| Settings change | UI build, image, push, pin, apply | image, push, pin, apply | apply | |
| `errtraq dev` serves the UI | no | after a Vite build | yes, instantly | |
| CSP | compiled | compiled | rendered, same policy | |
| Change size | small | medium to large | medium | large |

## 3. Recommendation and why

Adopt C. The owner's 2026-12-07 decision ("the UI built in the user's project by an `errtraq` subcommand rather than
published prebuilt, since its `VITE_ERRTRAQ_*` settings (and the CSP built from them) are compiled in", JOURNAL
"Release setup") took the compiled-in settings as a given and chose the delivery that fits them. This plan says the
compiled-in settings are the root of the ergonomics problem, and that the CSP argument does not hold: the policy is a
string in `index.html`, and filling its `connect-src` when the file is copied or served is the same operation Vite
performs today, with the same result and no inline script. Everything the build-time approach bought (a static
directory that works on any host, no runtime fetch, a strict CSP) is kept by rendering the shell; what it cost (a
toolchain in every project, an image per environment, no apply-time values, duplicated settings, the `.env.local`
footgun) goes away. Plan B's genuinely good idea, deriving the UI settings from the stack in one function, is kept as
slice 1 unchanged in substance.

Weighing it honestly against plan B: B is a smaller conceptual change for the owner (the UI stays "built with its
settings") and needs no server or Terraform change, which matters if the platforms are considered frozen for the
release. But B puts Vite into `errtraq build` for every user forever, and the first release is the one chance to publish
the UI package in its final shape; publishing source plus Vite now and `dist/` later is a breaking change for every
project that installed it. If the owner wants the smallest step before the release, slice 1 and slice 2 below are
independent of the decision and improve both plans; the decision is slice 3.

## 4. Slices

Each slice passes `pnpm typecheck`, `pnpm lint`, `pnpm test`, and the lanes named in it, and is committed on its own.

### Slice 1. The settings document and its derivation (`uiSettings`)

- Define the document in `packages/http/src/ui-settings.ts` (Web-standard code, imported by the servers and the CLI):

  ```ts
  interface UiSettings {
    auth: "token" | "proxy";
    oidc?: { issuer: string; clientId: string; scopes?: string; token?: "access" | "id" };
    /** The built-in sign-in: the server appends `/signin`, so `publicUrl` may be a Terraform variable. */
    signin?: { publicUrl: string; clientId: string };
    proxyLogoutUrl?: string;
    apiBase?: string;        // a UI on another origin
    connectSrc?: string[];   // extra CSP origins (Cognito's token host)
    base?: string;           // served under a path; "/" by default
  }
  ```

  with `parseUiSettings(json)` (zod-free, like `alert-rules.ts`, so the API bundles stay small) and
  `uiConnectSources(settings)` (moved from `packages/ui/src/auth/csp.ts`, which then imports it or duplicates the
  six lines; the UI must not depend on `http`, so duplicate and pin with a shared test fixture).
- `uiSettingsFromStack(stack)` in `packages/cli/src/ui-settings.ts`: the pairing table as code, exactly plan B's
  derivation. `proxyAuth` present gives `auth: "proxy"` plus `ui.proxyLogoutUrl`; `tokenIssuer.signin` gives
  `signin: { publicUrl, clientId }` (references passed through, never concatenated); `ui.oidc` gives `oidc`; none gives
  token mode with a pasted JWT; `ui.apiBase` requires `apiCorsOrigins` to list the UI origin when both are literals.
  Conflicts are validation errors: `ui.oidc` with `proxyAuth`, `proxyLogoutUrl` without `proxyAuth`, both
  `tokenIssuer.signin` and `ui.oidc`, an `ui.oidc.issuer` without a matching `issuers` entry.
- Stack surface: the platforms' `ui` block gains `oidc?`, `proxyLogoutUrl?`, `apiBase?`, `base?`; `directory`
  becomes optional (slice 3 gives the empty block a meaning). Standalone gains `ui` beside `uiDirectory`
  (`uiDirectory` kept as an alias for one release).
- `errtraq validate` prints the derived document (references shown as `variable(NAME)`).
- Tests: one per table row and per conflict in `packages/cli/src/ui-settings.test.ts`; schema tests per platform.

### Slice 2. The UI reads a rendered shell; the renderer

- `packages/ui/index.html`: add `<script type="application/json" id="errtraq-config">__ERRTRAQ_CONFIG__</script>` beside
  the existing `__ERRTRAQ_CONNECT_SRC__` placeholder.
- `packages/ui/src/auth/config.ts`: `readUiSettings(document)` parses the data block (missing or `__ERRTRAQ_CONFIG__`
  means the defaults: token mode, same origin); `authMode`, `oidcConfig`, `proxyLogoutUrl` and `apiBase`
  (`src/api/instance.ts`) and `appBase` (`src/lib/base.ts`, from `settings.base`, falling back to `BASE_URL`) come from
  it. The nine consumers do not change. `readOidcConfig` and `readAuthMode` keep their validation and their tests,
  now over the document.
- `packages/ui/vite.config.ts`: the `csp()` plugin becomes `shell()`: under `serve`, it injects the document built from
  the `VITE_ERRTRAQ_*` environment (so the contributor's dev server and `.env.development` work as today) and drops the
  CSP tag as today; under `build`, it leaves both placeholders in place. `build.mjs` and `build.d.mts` are removed
  from the package (slice 3 removes the export).
- `packages/http/src/ui-shell.ts`: `renderUiShell(html, settings): string` substitutes the JSON (with `<` escaped as
  `<` so `</script>` cannot occur) and the `connect-src` list, rewrites the two root-relative asset URLs when
  `base` is not `/`, and leaves a shell without placeholders unchanged (returns a flag so callers can log "prebuilt UI
  with compiled settings; the stack's UI settings were not applied").
- `createUiHandler(reader, { settings? })` in `static-ui.ts`: with settings, `index.html` is read once at creation,
  rendered, and served from memory with an `ETag` over the rendered bytes (no `.br` / `.gz` variant for the shell; it
  is about 1 KB). Every other file is served as today.
- Tests: `ui-shell.test.ts` (placeholders, escaping, base rewrite, no-placeholder passthrough); `static-ui.test.ts`
  (rendered shell, `ETag` changes with the settings, `If-None-Match`); UI unit tests for `readUiSettings`; the UI
  e2e `global-setup.ts` builds the UI once and renders four shells with `renderUiShell` instead of four Vite builds
  (this is where the data block is proven under the production CSP in a real browser: `pnpm e2e:ui`).

### Slice 3. Publish the prebuilt UI; `errtraq build` copies and renders it

- `packages/ui/package.json`: `files: ["dist"]`, no `./build` export, Vite and the Solid plugin move to
  `devDependencies`; `pnpm build` (`scripts/build.mjs`) or `prepack` builds the UI once; `verify-packaging.mjs` checks
  the tarball holds `dist/index.html` with both placeholders and no `src/`. `.github/workflows/release.yml` builds
  before publishing (it already runs `pnpm build`).
- `packages/cli/src/ui-command.ts`: `loadUiBuilder` becomes `locateUiDist(cwd)` (resolve `@moriyoshi/errtraq-ui/package.json`
  from the project, then from the CLI, take its `dist/`; missing, say `pnpm add -D @moriyoshi/errtraq-ui`). The CLI's
  optional peer stays.
- `packages/cli/src/build.ts`: the UI source is `ui.directory` when given, else the located `dist/` when the platform
  has a `ui` block (standalone: `ui` or `uiDirectory`). `buildUiAssets(source, output, { render? })`: on AWS with
  `uiServedByCdn`, render `index.html` with the literal document before hashing (a `variable()` or runtime `env()` in
  a UI-visible setting fails here with the setting's name and "CloudFront serves the file as it is; give a literal or
  build-phase env() for it, or serve the UI from the function"); on every other platform copy the shell as it is
  (the server renders). The manifest gains `ui.settingsRendered: boolean`.
- Standalone (`packages/platforms/standalone/src/index.ts`): `createUiHandler(directory, { settings: uiSettingsOf(cfg) })`
  with a platform-local derivation over its own config (the same rules as slice 1; `packages/testing` gets a
  `uiSettingsContract` both implementations run, since platforms cannot import the CLI). The container image is now
  settings-free: `ERRTRAQ_UI_DIR=/app/ui` and the settings come from the stack baked into `index.mjs`.
- `pnpm container:check` builds the standalone image with the located `dist/` and fetches `/`, asserting the data block
  holds the stack's settings.
- Tests: `build.test.ts` per platform with a fake `dist/` (placeholder shell), the CloudFront literal rule, the
  `ui.directory` passthrough and the "compiled settings" note; `verify:packaging` (opt-in, needs `pnpm pack`).

### Slice 4. `errtraq dev` serves the UI out of the box

- `errtraq dev` without `uiDirectory` or `ERRTRAQ_UI_DIR` locates `@moriyoshi/errtraq-ui/dist` and serves it with the
  development issuer document (`oidc: { issuer: "<origin>/_dev/oidc", clientId: "errtraq-dev" }`). The printed
  `Sign-in:` line becomes `http://127.0.0.1:8787/login`; when the package is absent it says how to add it.
- `--write-env` stays for contributors running the Vite dev server (its `VITE_*` lines feed the slice 2 `shell()`
  plugin). `web-ui/local-development.mdx` stops recommending `.env.local` as input to a production build; with Vite
  gone from the package the footgun cannot recur.
- Tests: `bin.ts` dev path with a fake package location; the dev-issuer Playwright case runs against `errtraq dev`'s
  own served UI.

### Slice 5. The document reaches the function platforms

One sub-slice per platform, each with its module tests (Terraform plan goldens, Helm goldens, `infra:validate`):

- A shared constant `UI_CONFIG_ENV = "ERRTRAQ_UI_CONFIG"` per platform (as `AUTH_CONFIG_ENV` is), parsed by
  `parseUiSettings` in each platform's `env.ts`; the server appends `/signin` to `signin.publicUrl` to form the OIDC
  issuer at render time.
- AWS Lambda: a `ui_config` module input (`any`, variable references allowed; `assertVariableReferencesOnly` as for
  `issuers`) `jsonencode`d into `ERRTRAQ_UI_CONFIG` on the API function when it serves the UI; `assertEnvironmentFits`
  counts it (about 150 to 400 bytes against the 4096 total; the error message names the UI settings). With `cdn` the
  input is not delivered (slice 3 rendered the file). `createDirectoryUiHandler(root, settings)` in `ui-files.ts`.
- Cloud Run: the input on the API service, or on the web front with `ui.service: "web"` (`web-front.ts` takes the
  settings; the API service then serves no UI). Kubernetes: a Helm value, literals only (consistent with `issuers`
  there). Cloudflare: a `vars` entry on the API Worker; `UI_WORKER_FIRST_ROUTES` gains `/` and `/index.html`;
  `uiShell()` in `ui-assets.ts` renders the fetched shell with `renderUiShell` and sets an `ETag` over the rendered
  bytes (the asset's `ETag` no longer applies to the shell).
- `pnpm test:gcp-emulated`, `pnpm test:cloudflare-emulated` and `pnpm emulate:*-ui` build the UI once and vary the
  document; `scripts/gcp-emulated/ui/run.mjs`, `scripts/cloudflare-emulated/ui/run.mjs` and `scripts/dev-signin/run.mjs`
  drop their `VITE_*` handling.

### Slice 6. `errtraq ui build` becomes `errtraq ui export`; docs and examples

- `errtraq ui export --stack <file> [--out <dir>]` copies the located `dist/` and renders the shell from the stack's
  document, for a UI hosted on another origin (a static site host); it requires `ui.apiBase` and checks
  `apiCorsOrigins`. `errtraq ui build` prints the migration note for one release, then goes.
- Docs: `web-ui/build-settings.mdx` becomes the reference of the `ui` block and the document ("what the stack
  implies"); `signing-in.mdx` loses "fixed at build time" and the pairing table; `hosting.mdx`, the platform pages
  (`cloudflare/ui`, `gcp/build-and-push`, `gcp/web-ui-sign-in`, `aws/alb`, `kubernetes/oauth2-proxy`,
  `auth/identity-aware-proxies`, `cloudflare/access`) lose the `VITE_ERRTRAQ_AUTH=proxy pnpm exec errtraq ui build`
  step; `cli/ui.mdx` documents `export`; `getting-started/installing.mdx` and `local.mdx` say "install the UI package,
  `errtraq dev` serves it". The example stacks drop `ui: { directory: "../packages/ui/dist" }` for `ui: {}` (the
  repository's own lanes locate the workspace package). `ARCHITECTURE.md` "Web UI hosting" and "Sign-in" gain a
  paragraph on the rendered shell; `packages/ui/README.md` "Hosting the build" is rewritten.

Order and dependencies: 1 and 2 are independent of each other and of the decision; 3 needs both; 4 needs 3; 5 needs 2
and 3 (its sub-slices are independent); 6 needs 5. Slices 1 to 4 give a complete standalone and CloudFront story on
their own.

## 4b. Owner decisions (2026-12-07) and the interpolation design they call for

Answers to section 5: (1) adopt before the first version tag; (2) and (8) no compatibility to keep (`uiDirectory` and
the `VITE_ERRTRAQ_*` variables go without aliases); (3) CloudFront: possibly a harness around Terraform; (4) the data
block in `index.html`, no separate files; (5) keep `base` while it has a good use; (6) `errtraq ui build` goes away;
(7) **Lambda never interpolates on demand**. The owner's adoption depends on how the parameters are interpolated, so
this section replaces the request-time rendering of slices 2, 3 and 5 for review.

Principle: the shell (`index.html` with the data block and the CSP `connect-src`) is rendered once, by the tool that
holds the values, before the deployable is served. A server sends the bytes it is given; no server parses settings into
HTML.

When a UI value is known:

- Literal, or `env()` read at build: known to `errtraq build`.
- `variable()`: a root Terraform variable, known at plan time (never a resource attribute: `publicUrl` and the other
  UI-visible settings are inputs; a value first known after an apply, such as a generated function URL, is set as a
  variable on the next apply, as `ingest_public_url` already is).
- `env()` read at run (standalone, Kubernetes): known when the process starts.

Where it is rendered (two renderers with one contract: `renderUiShell` in TypeScript and the same substitution in HCL;
Terraform's `jsonencode` already escapes `<`, `>` and `&` as `<`, `>`, `&`, checked; a shared test feeds both
the same documents and compares the bytes):

| Platform | Literals only | With `variable()` | Served from |
| --- | --- | --- | --- |
| AWS, S3 behind CloudFront | `errtraq build` renders into the copied files | Terraform renders (`templatefile` in `static-site`) into the `aws_s3_object` for `index.html` | S3, as a file |
| AWS Lambda (ZIP or image) | Terraform renders the shell from the stack's literals | Terraform renders it from the variables | An environment value holding the whole rendered shell (about 1.1 KB), sent verbatim |
| Cloud Run | as Lambda | as Lambda | The service's environment value, sent verbatim |
| Cloudflare | as Lambda | as Lambda | A Worker variable holding the shell, sent verbatim for `/` (`run_worker_first`) |
| Kubernetes | Helm renders it into a ConfigMap mounted over `/app/ui/index.html` | (no Terraform variables; Helm values) | The pod's file system |
| Standalone | `errtraq build` (or `dev`) renders at build | (none) | The file; with a runtime `env()`, rendered once at process start (not Lambda) |

The image (standalone, Cloud Run, Kubernetes, Lambda image) stays settings-free: the shell travels beside it.

Costs and open points:

- **The Lambda 4 KB environment budget.** The rendered shell takes about a quarter of it (792 bytes today before the
  data block; the comment in `index.html` can go). `assertEnvironmentFits` must count it. If a stack does not fit,
  a ZIP function can take the shell from a layer Terraform builds with `archive_file` (content known at plan); an image
  function cannot use layers. Alternative to decide: always the layer for ZIP, the environment only for images.
- **Two renderers.** HCL templating duplicates the TypeScript one; the byte-comparison test keeps them identical.
- **The harness around Terraform (decision 3)** becomes unnecessary under this design: Terraform renders the CloudFront
  file itself. It would be needed only if a UI value had to come from a resource attribute in the same apply, which the
  design rules out by keeping such values variables.

## 5. Decisions for the owner

1. **Reverse the 2026-12-07 delivery decision**: publish `@moriyoshi/errtraq-ui` as `dist/` and configure it from the
   stack (this plan), or keep building it in the user's project (plan B). This is the one that matters; it should be
   made before the first `v<version>` tag, because the package's shape is public from then on.
2. **The `ui` block's meaning**: `ui: {}` serves the located prebuilt UI (proposed; an empty block is a clear "yes"),
   or `ui: true` with an object for options, or `ui: { enabled: true }`. And standalone: replace `uiDirectory` with
   `ui` (alias kept one release, proposed) or add the block beside it.
3. **CloudFront and apply-time values**: fail at `errtraq build` with a hint (proposed, slice 3), or extend the
   `static-site` module to render `index.html` with `templatefile` from a `ui_config` variable (a follow-up slice; it
   makes CloudFront equal to the others and keeps the manifest check honest only if the module computes the hash).
4. **The config carrier**: a JSON data block in the shell (proposed), or a fetched `config.json` served by the API and
   every front (an async boot in the UI, a new unauthenticated route, a CloudFront behaviour).
5. **`--base` (a UI under a path)**: keep it through the render-time rewrite and `settings.base` (proposed; the demo
   is unaffected since it builds from source with its own config), or drop it and serve at the root only.
6. **`errtraq ui build`**: replace by `errtraq ui export --stack` for the other-origin case (proposed), or keep a
   source build for forks by also publishing the source (the package then needs Vite as an optional peer again).
7. **Lambda environment budget**: deliver the document in `ERRTRAQ_UI_CONFIG` and count it (proposed), or render the
   shell into the ZIP at build time when every UI-visible setting is literal and use the environment only otherwise
   (saves bytes, two rendering points on one platform).
8. **Deprecation of `VITE_ERRTRAQ_*` for users**: one release with a printed note on `errtraq ui build` (proposed) or
   an immediate removal, given that nothing is published yet.

## 6. Risks

- **Data block under CSP.** The claim that `<script type="application/json">` is exempt from `script-src` follows
  the HTML specification (the type check returns before the CSP inline check) and is common practice, but it must be
  proven in the Playwright lanes under the production `<meta>` policy before slice 3 ships (slice 2's e2e does this).
  Fallback at no design cost: a `<meta name="errtraq-config" content="...">` with attribute escaping.
- **The Lambda 4 KB environment.** Stacks near the `ERRTRAQ_AUTH_CONFIG` limit (3072 bytes) may not fit another
  variable; `assertEnvironmentFits` will say so at validation, and decision 7 offers the escape. Measure the document
  for the largest realistic case (Cognito with `connectSrc`, `scopes`, `token`) early in slice 5.
- **Cloudflare shell through the Worker.** Moving `/` and `/index.html` into `run_worker_first` costs one Worker
  request per page load and changes the shell's `ETag` semantics; assets are untouched. `pnpm test:cloudflare-emulated`
  and the owner's next real run must confirm the 304 path and `html_handling` interplay (`/index.html` redirects to `/`
  under `auto-trailing-slash`; `uiShell` already fetches `/`).
- **Two derivations.** The CLI's `uiSettingsFromStack` and the standalone platform's in-process derivation must agree;
  the `packages/testing` contract suite pins them to one fixture table. Alternatively the standalone platform could
  receive the rendered document from `errtraq build` through its plan, but `errtraq dev` runs without a build.
- **Settings-free images change the operator's mental model.** A sign-in change no longer changes the digest, which is
  the point, but a Kubernetes operator who treated the image as the whole deployment now has a Helm value to roll.
  The docs for Kubernetes and Cloud Run must show the value and the rollout.
- **Release ordering.** `dist/` must exist in the published tarball; the release workflow already runs `pnpm build`,
  but `verify:packaging` must fail loudly if `dist/index.html` lacks a placeholder (a stale local build with compiled
  settings would otherwise be published).
- **Scope creep toward "runtime everything".** `base`, `connectSrc` and `apiBase` are the only settings that are not
  derivable; keep the `ui` block to those plus `oidc` and `proxyLogoutUrl`, and refuse anything the stack already says.
