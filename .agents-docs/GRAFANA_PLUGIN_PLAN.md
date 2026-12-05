# Errtraq's own Grafana data source plugin (plan)

Status: accepted 2026-12-06; GP-a (the Go backend), GP-b (the editors and the build) and GP-c (`pnpm
e2e:grafana-plugin`) done. Supersedes nothing: the Sentry-compatibility routes of `GRAFANA_PLAN.md` (GF-a to GF-d)
stay for users of Grafana's official Sentry plugin.

## 1. Why

The owner wants Grafana to query Errtraq **as the signed-in Grafana user** ("Forward OAuth Identity"). The official
Sentry plugin always sends its one stored token (its 2.2.12 source: `pkg/sentry/client.go` adds
`Authorization: Bearer <authToken>`, and it never enables the SDK's header forwarding), so the owner chose our own
plugin over patching theirs ("We'd rather do 2", 2026-12-06).

## 2. Decisions (owner, 2026-12-06)

- **Go backend**, not frontend-only: Grafana alerting, recorded queries and server-side expressions need a backend
  data source, and the backend reads the forwarded identity per request.
- **Unsigned at first**, released as a zip; operators allow it with `allow_loading_unsigned_plugins`. Community signing
  for Grafana's catalog later (needs the owner's Grafana account).
- **In this repository** (`packages/grafana-datasource`), beside the API it calls; the Sentry-compatibility routes stay.

## 3. Shape

Plugin id `moriyoshi-errtraq-datasource` (Grafana requires `<org>-<name>-datasource`).

- **Backend** (Go, `grafana-plugin-sdk-go`), executable `gpx_errtraq_<os>_<arch>`:
  - Settings: `url` (the Errtraq API origin), `orgSlug`, optional secure `apiToken`, `oauthPassThru` (Grafana's own
    key: it makes Grafana hand the plugin the user's `Authorization` and `X-ID-Token`), `forwardedToken`
    (`access` or `id`: which forwarded token Errtraq trusts; the stack lists the provider in `issuers` with that
    token's audience).
  - The Bearer for each call: the forwarded token when there is one, else `apiToken` (alerting, reports and public
    dashboards run without a user), else an error that says so. The two are never sent together; the response cache
    key includes which identity asked.
  - Health: `GET /api/0/` reports who Errtraq thinks the caller is (principal kind, organization, scopes).
  - Queries, on Errtraq's own semantics, each answered as Grafana data frames:
    - **Issues**: the project's issues (`query` with `is:` and free text, sort, last-seen range from the panel),
      paged through `Link` cursors up to a limit (at most 1000).
    - **Events**: the organization events table route (one project, columns, the events filter grammar,
      `issue:<id>`), up to 100 rows.
    - **Event counts**: per issue over time from `events-stats` (top N issues or one issue), as a wide time-series
      frame so alert rules and thresholds work.
  - Resources for the editor: projects of the organization.
- **Frontend** (TypeScript, React, `@grafana/data`, `@grafana/ui`, `@grafana/runtime`): config editor (URL,
  organization, token, the forwarding switch and token choice) and query editor (project, query type and its fields).
  Built to `dist/module.js` as an AMD module with Grafana's packages external, beside `plugin.json`.

## 4. Verification

- Go unit tests against an `httptest` fake of the Errtraq API: settings, the Bearer choice (forwarded, fallback,
  none), each query's frames, paging, errors carrying Errtraq's `detail`.
- Frontend: typecheck and build in the workspace gate.
- Docker lane (`pnpm e2e:grafana-plugin`): Grafana with the built plugin loaded unsigned, provisioned against
  `errtraq dev`; health and the three queries through `/api/ds/query`; an alert rule on event counts evaluates.
- Forwarding lane: Grafana signing users in through a fake OpenID provider that Errtraq also trusts; a browser sign-in,
  then a panel query whose API request carries that user's token (the API sees the user's `sub`), and a fallback to
  `apiToken` when no user is present.

## 5. Slices

| Slice | Content |
|---|---|
| GP-a | Package scaffold, Go backend (settings, Bearer choice, health, the three queries, projects resource), Go tests |
| GP-b | Frontend editors and the plugin build (`dist/` with `plugin.json`, `module.js`, binaries) |
| GP-c | Docker lane with the built plugin (static token): health, queries, an alert rule |
| GP-d | Forwarding lane: Grafana OAuth against a fake OpenID provider, per-user queries, fallback |
| GP-e | Release zip for linux and darwin (amd64, arm64), CI jobs (Go test and build), user docs |
