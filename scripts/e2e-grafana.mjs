// Opt-in acceptance lane (`pnpm e2e:grafana`, GRAFANA_PLAN.md GF-d): a real Grafana with the
// official Sentry data source (grafana-sentry-datasource), provisioned against `errtraq dev`,
// answers "Save & test" and the Issues, Events and Events Stats queries through Grafana's own
// query API. Skips, exit 0, when Docker is unavailable or the image cannot be pulled.
import {
  check,
  cleanup,
  preflight,
  scratch,
  startErrtraq,
  startGrafana,
} from "./grafana-lane.mjs";

const image = process.env.ERRTRAQ_GRAFANA_IMAGE ?? "grafana/grafana:11.6.0";
const plugin =
  process.env.ERRTRAQ_GRAFANA_PLUGIN ?? "grafana-sentry-datasource 2.2.12";
preflight("e2e:grafana", image);

const run = { dir: await scratch("e2e-grafana-") };
let status = 0;
try {
  run.errtraq = await startErrtraq(run.dir);
  const { port, token, projectId } = run.errtraq;
  run.grafana = await startGrafana({
    image,
    dir: run.dir,
    uid: "errtraq",
    env: { GF_INSTALL_PLUGINS: plugin },
    datasourceYaml: `apiVersion: 1
datasources:
  - name: Errtraq
    uid: errtraq
    type: grafana-sentry-datasource
    access: proxy
    jsonData:
      url: http://host.docker.internal:${port}
      orgSlug: default
    secureJsonData:
      authToken: ${token}
`,
  });
  const { call } = run.grafana;
  console.log(`Grafana ${image}, ${plugin}, against errtraq dev on ${port}`);

  const health = await call("/api/datasources/uid/errtraq/health");
  check(
    health.status === 200 && /1 projects found/.test(health.body.message),
    `Save & test: ${health.body.message}`,
  );

  const query = (queries) =>
    call("/api/ds/query", {
      method: "POST",
      body: JSON.stringify({
        from: String(Date.now() - 6 * 3600_000),
        to: String(Date.now() + 60_000),
        queries: queries.map((q, i) => ({
          refId: String.fromCharCode(65 + i),
          datasource: { type: "grafana-sentry-datasource", uid: "errtraq" },
          projectIds: [projectId],
          intervalMs: 3_600_000,
          maxDataPoints: 500,
          ...q,
        })),
      }),
    });
  const rows = (result) => result?.frames?.[0]?.data?.values?.[0]?.length ?? 0;
  const { status: queryStatus, body } = await query([
    { queryType: "issues", issuesQuery: "is:unresolved", issuesSort: "date" },
    {
      queryType: "events",
      eventsFields: ["id", "title", "timestamp", "level", "environment"],
      eventsSort: "timestamp",
      eventsSortDirection: "desc",
      eventsLimit: 50,
    },
    {
      queryType: "eventsStats",
      eventsStatsYAxis: ["count()"],
      eventsStatsGroups: ["issue"],
      eventsStatsLimit: 5,
    },
  ]);
  for (const [refId, result] of Object.entries(body.results ?? {}))
    if (result.error) console.log(`  ${refId}: ${result.error}`);
  check(queryStatus === 200, `query API answered ${queryStatus}`);
  check(rows(body.results.A) === 2, `Issues: ${rows(body.results.A)} rows`);
  check(rows(body.results.B) === 4, `Events: ${rows(body.results.B)} rows`);
  const stats = body.results.C?.frames?.[0];
  const fields = stats?.schema?.fields?.length ?? 0;
  const counts = (stats?.data?.values ?? [])
    .slice(1)
    .map((column) => column.reduce((sum, v) => sum + (v ?? 0), 0))
    .sort();
  check(
    fields === 3 && JSON.stringify(counts) === "[1,3]",
    `Events Stats: ${fields - 1} series, counts ${JSON.stringify(counts)}`,
  );

  // What Errtraq refuses reaches the panel as its detail.
  const refused = await query([
    { queryType: "eventsStats", eventsStatsYAxis: ["count()"] },
  ]);
  check(
    /group by issue/.test(refused.body.results?.A?.error ?? ""),
    `a project-wide count is refused: ${refused.body.results?.A?.error}`,
  );
  console.log("e2e:grafana passed");
} catch (error) {
  status = 1;
  console.error(error);
  const logs = run.grafana?.logs();
  if (logs) console.error(`--- grafana logs:\n${logs.stdout}${logs.stderr}`);
} finally {
  await cleanup(run);
}
process.exit(status);
