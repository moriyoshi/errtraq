# Release uploads: a release scope, bundle delete, and a separate upload endpoint (plan, 2026-12-09)

TODO item "M5: consider a bundle delete/replace API for debug-ID overlap, and a dedicated release scope". Owner
direction (2026-12-09): a separate API endpoint for bundle management together with the source map upload;
`event:write` keeps covering uploads.

## Owner decisions

1. **`event:write` keeps covering uploads.** A new `release:write` scope is implied by `event:write`, so every existing
   CI token keeps working; a new CI token may carry `release:write` alone and then reaches the release surface only.
2. **A separate upload endpoint, opt-in.** The release surface stays on the main API (standalone and single-host
   stacks are unchanged); a stack may also serve it from its own host (step 2).

## The release surface

What sentry-cli calls during `releases new|finalize|deploys` and `sourcemaps upload`, plus bundle management. sentry-cli
uses one base URL for all of it (`chunk-upload` may point chunk POSTs elsewhere, `assemble` and the release calls
cannot), so a separate endpoint serves the same `/api/0/...` paths on its own host.

- `/api/0/organizations/:org/releases[/...]` and `/api/0/projects/:org/:project/releases[/...]` (create, update,
  deploys; the reads too)
- `/api/0/organizations/:org/chunk-upload` (GET options, POST chunks)
- `/api/0/organizations/:org/artifactbundle/assemble`
- `/api/0/projects/:org/:project/artifact-bundles` (Errtraq's read listing) and
  `/api/0/projects/:org/:project/files/artifact-bundles` (Sentry's path; DELETE)
- `/api/0/` (whoami), which sentry-cli calls to check a token

Scopes on it: a write needs `release:write` (held directly or through `event:write`); a read needs `event:read` or
`release:write`. `whoami` also accepts `release:write`. Every other route is unchanged, so a `release:write`-only
token reaches nothing else.

## Step 1: scope and delete on the existing API

- `release:write` in `API_SCOPES`; `SCOPE_IMPLICATIONS["event:write"] = ["release:write"]`.
- `DELETE /api/0/projects/:org/:project/files/artifact-bundles/?bundleId=<id>`, Sentry's shape
  (`ArtifactBundlesEndpoint`): 204 when deleted or when no such bundle exists, 404 for a missing or malformed
  `bundleId`. Errtraq adds 409 for a bundle still being uploaded (pending bundles go through the cleanup protocol).
  Sentry needs `project:admin` or `project:releases` for it; here `release:write`.
- `ArtifactBundleService.deleteBundle`: `ReleaseRepo.deleteBundle` (already in the port, contract-tested in every
  store, removes the debug-ID markers and the row), then the bundle and manifest blobs. Row first, so symbolication
  stops using it before its files go; a failed blob delete leaves orphan files (reported as an error, logged).
- Replace is delete, then upload: no atomic swap. Between the two, events whose debug IDs the old bundle held are not
  symbolicated. The assemble conflict on overlapping debug IDs names the delete route.
- Grants: the SQL per-role matrix gives `api` DELETE on `bundles` and `bundle_debug_ids`. DynamoDB (`metadata-delete`
  on `BUNDLE|*`, `DEBUG|*`), Firestore and the blob `delete` capability already cover the API role.

## Step 2: the optional `release` role (approved 2026-12-09; done 2026-12-09)

A function role serving only the release surface, with its own host: Lambda function URL, Cloud Run service, Worker
route, Kubernetes Deployment and Service. Reasons: only it needs blob write (the main API keeps blob read), and it can
stay outside a sign-in proxy (Cloudflare Access, IAP) that CI cannot pass (TODO M6h "a split for API-token clients").

**A host is required.** sentry-cli refuses a base URL with a path: `Config::get_base_url` (`src/config.rs`) fails with
"bad sentry url: not on URL root" unless the URL has exactly two slashes, and `get_api_endpoint` appends `/api/0/<path>`
to it. So the release surface is served at the root of its own origin, never under a prefix of the main one.

### Shape

- **Role.** `release` in `FUNCTION_ROLES` and `ALWAYS_SPLIT_ROLES` (grouping it with `api` would undo the point of it:
  one host, one grant set). Optional on every function platform; when deployed it must be in `http` (its own origin,
  like `issuer`). Standalone and single-process stacks have no such role and are unchanged. A platform opts in through a
  manifest flag (`supportsRelease`), the way `supportsIssuer` works.
- **App.** `createReleaseApp` in `packages/http`: the API app restricted to the release surface and whoami (every other
  path 404), same auth settings (`ERRTRAQ_AUTH_CONFIG`), no UI, no CORS. sentry-cli points `SENTRY_URL` at it.
- **The main API when the role is deployed.** Release-surface reads stay (the UI lists releases and bundles); writes
  (POST, PUT, DELETE on the surface, including chunk-upload and assemble) answer 403 (404 until 2026-12-10, which sentry-cli hides) with a detail naming the release
  origin (`releaseUrl` setting, delivered to the API like `publicApiUrl`). whoami is unchanged.
- **Grants.** Requirement rows for `release`: store `read`, `write`, `metadata-delete`; blob `read`, `write`, `delete`.
  The API's blob `write` and `delete` rows (M3, bundles only) get a condition that holds only without the role, so with it
  the API keeps blob `read` and nothing more. SQL per-role users: a `release` user (projects, organizations and keys as
  the auth path needs, plus `releases`, `deploys`, `bundles`, `bundle_debug_ids` and whatever assemble and delete touch),
  and `StackShape.release` narrows the `api` user to SELECT on those tables. DynamoDB and Firestore follow the generic
  rows.
- **Per platform: mirror the issuer's exposure.** Lambda: its own function and function URL (urlAuth NONE; CI
  authenticates with the Bearer token). Cloud Run: its own service, public ingress like the issuer's, outside IAP.
  Cloudflare: its own Worker script and route or custom domain, outside Access. Kubernetes: its own Deployment, Service
  and optional Ingress host, values like the issuer's. Each platform's Terraform module outputs the release URL.

### Slices

- **R2a** core, http, store-sql: role, rows and condition, validation, manifest flag, `createReleaseApp`, the API's
  write refusal, the SQL users. No platform opts in yet.
- **R2b** platforms, one per slice (Lambda, Cloud Run, Cloudflare, Kubernetes): handler wiring, stack validation and
  module inputs, the CLI build artifact, the Terraform module and root scripts, Helm for Kubernetes.
- **R2c** user docs (sourcemaps, each platform's deploy page, scopes) and ARCHITECTURE.

### Outcome (step 2 done)

R2a to R2c are done. Deviations from the plan above:

- **The release URL is operator-supplied on Lambda and Cloud Run** (`releaseUrl`, a custom domain or the `release_url`
  output pasted after the first apply): a function URL or a service in the same `for_each` block would make Terraform
  reference itself. It is derived on Cloudflare (from `exposure.release`) and Kubernetes (`exposure.releaseHost`, optional
  `releaseUrl`). The API refuses release writes from `plan.release` even when the URL is unknown.
- **The API's M3 blob rows were never live** (a milestone-only row fails `featureEnabled`), so the planned condition on them
  became their removal (owner decision): the API holds blob read only, and on Lambda and Cloud Run sourcemap uploads require
  the role.
- **The grant split is real only on Lambda and Cloud Run.** Cloudflare's R2 binding is whole-resource and Kubernetes shares one
  S3 key pair, so there the split is the host, the store grants and the SQL user. nginx needs `proxy-body-size: 4m` for
  chunk uploads.
- Docs: `getting-started/sourcemaps`, `stack-config/platforms`, `auth/scopes-and-grants`, `auth/ci`, and ARCHITECTURE
  "Release role (R2)".
