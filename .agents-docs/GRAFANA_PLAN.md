# Grafana: issues and events on dashboards (plan)

Status: accepted 2026-12-06 (owner: "yes, go with the recommendations"): Q1 way A, Q2 counts per issue only,
Q3 one project per query. Done: GF-a (9d919bf), GF-b (654a861), GF-c (2cbdc64), GF-d (the Docker lane, docs page
`docs/content/docs/grafana.mdx`); follow-ups in `TODO.md`.

## 1. Goal

Grafana dashboards show Errtraq issues and events: an issue table, an event table, and event counts over time.

## 2. Three ways, and the recommendation

| Way | Work | Gaps |
|---|---|---|
| A. Serve the subset of Sentry's API that Grafana's official Sentry data source (`grafana-sentry-datasource`) calls | Backend only (`packages/http`), no Grafana code of ours | Sentry semantics Errtraq cannot match exactly (section 4) |
| B. Grafana's generic Infinity data source over Errtraq's existing JSON API | Docs only | No time-series counts; every panel is hand-built JSONPath |
| C. Our own Grafana data source plugin (Go backend, TypeScript editor) | A new package in two languages, Grafana's plugin signing to publish it | Most effort, most to maintain |

Recommended: **A**. Users install the official plugin and point it at Errtraq; Errtraq stays one TypeScript code
base. B remains a documented fallback. C is only worth it if A's semantic gaps turn out to matter.

## 3. What the official plugin calls

Read from its source (github.com/grafana/sentry-datasource, `pkg/sentry`, `pkg/plugin`; 2026-12-06). Every call is a
GET with `Authorization: Bearer <token>`; errors are read as `{"detail": ...}`; only the editor's dropdown lists follow
`Link` headers (`rel="next"` with `results="true"`). Times are sent as `2006-01-02T15:04:05` without a zone (UTC), or
RFC 3339 for events-stats.

| Plugin feature | Call | Errtraq today |
|---|---|---|
| Save & test | `GET /organizations/{org}/projects/` | Served |
| Issues query | `GET /organizations/{org}/issues/` with `query`, `start`, `end`, `sort`, `limit` (default 10000), `project` (repeated ids), `environment` (repeated) | Route exists, but: `limit` above 100 is a 400; zone-less `start`/`end` would be read in the server's local zone; `environment` is an unknown parameter (400); exactly one `project` is required |
| Events query | `GET /organizations/{org}/events/` with `field` (repeated columns), `query`, `start`, `end`, `sort`, `per_page`, `project`, `environment`; answer `{"data":[{<field>: value}]}` | Missing (Errtraq has per-project event lists, not Discover) |
| Events Stats | `GET /organizations/{org}/events-stats/` with `yAxis` (e.g. `count()`), `field`, `topEvents`, `interval` (`30s`, `5m`, `3h`), `partial=1`, `excludeOther=1`, RFC 3339 `start`/`end` | Missing |
| Editor dropdowns | `GET /organizations/`, `/organizations/{org}/projects/` (reads each project's `environments`), `/organizations/{org}/teams/`, `/teams/{org}/{team}/projects/`, `/organizations/{org}/tags/` | Organizations and projects served; teams and tags missing |
| Spans, Metrics, Org stats | `events` with `dataset=spans`, `metrics/data/`, `stats_v2/` | Out of scope: Errtraq has no spans, sessions or outcomes |

## 4. Design (way A)

Compatibility routes that answer what Errtraq can answer exactly, and refuse the rest with a `detail` the panel shows,
never a silently different result (CLAUDE.md: no silent degradation).

- **Issues** (GF-a): accept `limit` up to 10000 and serve at most 100 (Sentry caps pages at 100 too; the plugin does
  not page queries). Read zone-less `start`/`end` as UTC. Accept `environment` only when empty, else refuse (issues
  carry no environment). Keep exactly one `project`. Meaning of the range: Errtraq's issue range is "last seen in
  [start, end)"; Sentry's is "had events in the range". Documented, not hidden.
- **Events table** (GF-b): `/organizations/{org}/events/` over the existing project events list for exactly one
  project, the existing `query=` grammar, `start`/`end` or `statsPeriod`, newest first. `field` limited to a fixed set
  (`id`, `title`, `message`, `timestamp`, `level`, `environment`, `release`, `issue`, `project`, `user`, and
  `tags[<key>]` / bare tag keys); an unknown field or an aggregate (`count()`) is refused.
- **Event counts over time** (GF-c): `/organizations/{org}/events-stats/` with `yAxis=count()` grouped by issue only
  (`field=issue`, `topEvents` up to 10), from the per-issue hourly statistics (`IssueStatsRepo.series`, capability
  `issueStats`): the top issues by count among those last seen in the range, one series each, buckets of at least an
  hour (a smaller `interval` is widened, and the answer says which), at most 31 days. A project-wide total without a
  group-by would need every issue's series or an event scan, so it is refused with a message that says to group by
  issue.
- **Dropdowns** (GF-a): `teams/` answers an empty list (Errtraq has no teams); `tags/` lists the facet allow-list keys;
  each project gains `environments: []` (or the environments the store knows, if cheap).
- **Token**: the plugin holds one static Bearer token. A read-only Errtraq JWT (`errtraq token mint --scope
  event:read`, at most 90 days) works today; the docs say to rotate it. No OAuth flow exists in the plugin.
- **Tests**: default lane: API tests that replay the plugin's exact requests (paths, parameters, zone-less times,
  the 10000 limit) against the memory store. Opt-in lane (`pnpm e2e:grafana`, Docker): Grafana with the plugin
  installed, a provisioned data source and dashboard, queried through Grafana's `/api/ds/query`; skipped without
  Docker. The plugin version is pinned in the lane.
- **Docs**: "Grafana" page: install the plugin, mint the token, the data source settings, what each query type does
  on Errtraq and what it refuses, an example dashboard JSON.

## 5. Slices

| Slice | Content |
|---|---|
| GF-a | Issues compatibility, teams and tags dropdowns, `environments` on projects; replay tests |
| GF-b | Events table route |
| GF-c | Events-stats by issue |
| GF-d | Docker lane with Grafana and the plugin, docs, example dashboard |

## 6. Questions for the owner

- **Q1. Way A** (compatibility with the official plugin) over our own plugin? Recommended: A.
- **Q2. Event counts only per issue** (top issues over time), no project-wide total? Recommended: yes for now; a
  project-wide hourly counter in the stores would lift it later, but it is a new store feature on every adapter.
- **Q3. One project per query**, as the issue route already requires? Recommended: yes.
