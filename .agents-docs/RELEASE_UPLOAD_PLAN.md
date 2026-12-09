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

## Step 2: the optional `release` role (later, separate approval of its shape per platform)

A function role serving only the release surface, with its own host: Lambda function URL, Cloud Run service, Worker
route, Kubernetes Deployment and Service. Reasons: only it needs blob write (the main API keeps blob read), and it can
stay outside a sign-in proxy (Cloudflare Access, IAP) that CI cannot pass (TODO M6h "a split for API-token clients").
Open for step 2: whether sentry-cli accepts a base URL with a path prefix (else a host is required), and the per-platform
Terraform.
