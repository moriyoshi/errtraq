# Plan: the web UI built by the stack pipeline

Status: superseded (2026-12-07) by `UI_BUILD_ERGONOMICS_PLAN.md`, which was implemented instead.

## Problem

Today the web UI is a separate step. The operator runs `errtraq ui build` with `VITE_ERRTRAQ_*` variables, then points
the stack's `ui.directory` (`uiDirectory` on standalone) at the output, and `errtraq build` copies it. The UI's settings
(sign-in mode, OIDC issuer and client, API base, proxy sign-out URL, and the CSP built from them) duplicate what the
stack already says (`proxyAuth`, `issuers`, `tokenIssuer.signin`, `apiCorsOrigins`). The docs keep a pairing table
("Which UI build goes with which stack") and admit that "a mismatched pair fails to sign in, and nothing checks it at
build time". Every deploy page carries an extra UI step.

## Goal

`errtraq build` (and `errtraq dev`) build the UI from the stack: one command, no `VITE_*` variables, and a UI that cannot
disagree with the stack it is deployed with. `errtraq validate` shows the UI settings the stack implies.

## Design

### Stack surface

The platforms' `ui` block (AWS Lambda, Cloud Run, Cloudflare, Kubernetes; standalone gains the same block beside
`uiDirectory`) gets an optional build section, and `directory` becomes optional:

```ts
ui: {
  // Absent: errtraq build builds the UI from the stack (needs @moriyoshi/errtraq-ui installed).
  // Present: a prebuilt UI, copied as today; its settings are not checked against the stack.
  directory?: string,
  // Only what the stack cannot say for itself:
  oidc?: { issuer, clientId, scopes?, token?: "access" | "id", connectSrc?: string[] }, // an external provider
  proxyLogoutUrl?: string,  // proxy mode: where "Sign out" goes
  apiBase?: string,         // a UI on another origin than the API
  base?: string,            // served under a path
  // ...the platform's existing hosting options (cdn, aliases, service, ...) unchanged
}
```

### Derivation (one function, the pairing table as code)

`uiSettings(stack) -> { auth, oidc?, proxyLogoutUrl?, apiBase?, base? } | problems`, in the CLI (it reads platform
configs; core and the platforms stay unaware of Vite):

| Stack | UI setting |
| --- | --- |
| `proxyAuth` present (any preset, ALB included) | `auth: "proxy"`, `proxyLogoutUrl` from `ui.proxyLogoutUrl` |
| `tokenIssuer.signin` present | token mode, OIDC issuer `<tokenIssuer.publicUrl>/signin`, client `signin.clientId` |
| `ui.oidc` present | token mode with that provider; its `issuer` must match an `issuers` entry |
| none of the above | token mode, pasted JWT |
| `errtraq dev` | the development issuer and `errtraq-dev`, as `--write-env` writes today |
| `ui.apiBase` | requires `apiCorsOrigins` to list the UI origin when both are literals |

Conflicts become validation errors instead of a UI that fails at sign-in: `ui.oidc` together with `proxyAuth`,
`proxyLogoutUrl` without `proxyAuth`, two OIDC sources (`tokenIssuer.signin` and `ui.oidc`), an `ui.oidc.issuer` with no
matching `issuers` entry.

### Values only known at apply time

A UI build happens before Terraform, so a setting must be a literal, or an `env()` reference resolved from the build
environment. When a needed value is a `variable()` (for example `tokenIssuer.publicUrl` as a Terraform variable), the
build fails, names the setting, and says to give a literal or `env()` for it. A runtime config file served by the API
would lift this limit; it is out of scope here (the owner chose build-time settings on 2026-12-07), noted as a
follow-up.

### The build

- `@moriyoshi/errtraq-ui` takes the settings as an object instead of the process environment: `vite.config.ts` becomes a
  `uiConfig(settings)` factory used by both the contributor's `vite build` (settings from `VITE_*`, unchanged) and
  `buildUi({ outDir, settings })`, so nothing mutates `process.env` and the CSP and the app read the same values.
- `errtraq build`: when the stack has `ui` without `directory`, it loads the UI package (as `errtraq ui build` does;
  missing, it says to add it), builds into the build output, then runs the existing `buildUiAssets` (precompression,
  manifest, the ALB size check) on it.
- A cache key (UI package version plus the derived settings) is written beside the output, so an unchanged UI is not
  rebuilt on every `errtraq build`.
- `errtraq dev` builds the UI with the development issuer and serves it from the same process, so a user gets the UI
  locally with no Vite dev server and no `.env.local`. `--write-env` stays for contributors running the Vite dev server.
- `errtraq ui build` stays for a UI hosted elsewhere and gains `--stack <file>` to take its settings from a stack; without
  `--stack` it keeps reading `VITE_ERRTRAQ_*`.

### Container images

On standalone, Cloud Run, Kubernetes and Lambda container images the UI already ships inside the image: `errtraq build`
copies it into the build context and the generated `Dockerfile` copies it to `/app/ui` (`${LAMBDA_TASK_ROOT}/ui` on
Lambda); the operator then runs `docker build`. Zip Lambdas and CloudFront put it in S3, Cloudflare in the Worker's
assets. The plan keeps this shape: Vite runs on the host inside `errtraq build`, before `docker build`, and the image
only copies static files. No Node build stage enters the `Dockerfile`. What changes:

- **The image follows the stack's sign-in settings.** Changing `tokenIssuer.signin`, `proxyAuth` or `ui.oidc` now changes
  the image (a new digest to push and pin with `--image-digest`), where today it changed only when the operator rebuilt
  the UI by hand. The deploy docs must say so, and `errtraq build` should print when the UI changed.
- **One image per sign-in setup.** An image built for a stack whose settings differ from another's (staging with the
  built-in sign-in, production with an external provider) cannot be promoted between them; same as today in practice,
  but now automatic and invisible. Stacks that share settings share the UI layer: the cache key keeps the copied files
  byte-identical, so Docker's layer cache holds.
- **Kubernetes ordering.** `infra generate` writes the Helm values from the image digest, so the UI build must finish
  before the image is built and pushed; `errtraq build` then `infra generate --image-digest`, unchanged.
- **Building inside a container.** A CI that runs `errtraq build` inside `docker build` (a multi-stage Dockerfile of its
  own) needs the UI package and its native Vite dependencies (Rolldown, Lightning CSS) installed for the container's
  platform, not mounted from a macOS `node_modules`. Document it; the generated `Dockerfile` itself stays build-free.

## Slices

1. **Settings derivation and validation.** `uiSettings(stack)` with a test per row of the pairing table and per conflict;
   `errtraq validate` prints the derived UI settings. No build changes yet.
2. **Settings as an object in the UI package.** The `uiConfig(settings)` factory and `buildUi({ settings })`; the
   contributor's `vite build` and the UI e2e unchanged; a test that a setting reaches both the bundle and the CSP.
3. **`errtraq build` builds the UI.** All five platforms; the cache key; `ui.directory` still copies a prebuilt UI.
   Tests with a fake builder per platform, one real build; the generated `Dockerfile` copies the stack-built UI and an
   unchanged stack leaves the build context's UI files byte-identical; `verify:packaging` builds the AWS example stack
   with its UI; `pnpm container:check` builds the standalone image with a stack-built UI and fetches `/`.
4. **`errtraq dev` serves a built UI**, and `errtraq ui build --stack`.
5. **Docs and examples.** The build settings page becomes the reference of the stack's `ui` block; the pairing table
   becomes "what the stack implies"; the deploy pages lose the separate UI step; the example stacks drop
   `ui.directory: "../packages/ui/dist"`. The UI e2e lane runs against a stack-built UI.

## Decisions for the owner

1. Build the UI by default whenever a stack has a `ui` block without `directory` (proposed), or only on an explicit
   `ui: { build: true }`?
2. Keep `ui.directory` as the prebuilt escape hatch (proposed), or deprecate it?
3. A setting that is a Terraform `variable()`: fail with a hint (proposed), or allow it and leave the UI without it?
4. Standalone: replace `uiDirectory` with the same `ui` block (one shape everywhere; `uiDirectory` kept as an alias for a
   release), or add the block beside it?

## Out of scope

Runtime UI configuration (one prebuilt UI configured per deployment through a served config file); a UI hosted on a
static site host managed by the stack.
