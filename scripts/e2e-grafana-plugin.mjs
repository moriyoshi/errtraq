// Opt-in acceptance lane (`pnpm e2e:grafana-plugin`, GRAFANA_PLUGIN_PLAN.md GP-c and GP-d):
// Errtraq's own Grafana data source, built from packages/grafana-datasource and loaded unsigned
// into a pinned Grafana, against `errtraq dev`. GP-c, with an API token: Grafana loads the backend
// and the editors, the health message, the three query types, a server-side expression over event
// counts (what alert rules evaluate) and a refused query's detail. GP-d, forwarding: Grafana signs
// users in through a fake OpenID provider that Errtraq also trusts; a signed-in user queries as
// themselves, a request without a user falls back to the API token, and a data source forwarding a
// token Errtraq does not accept fails rather than falling back. Skips, exit 0, without Docker or Go.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startFakeOidc } from "./fake-oidc.mjs";
import {
  check,
  cleanup,
  docker,
  freePort,
  preflight,
  root,
  scratch,
  startErrtraq,
  startGrafana,
  until,
} from "./grafana-lane.mjs";

const image = process.env.ERRTRAQ_GRAFANA_IMAGE ?? "grafana/grafana:11.6.0";
const ID = "moriyoshi-errtraq-datasource";
preflight("e2e:grafana-plugin", image);
if (spawnSync("go", ["version"]).status !== 0) {
  console.log("SKIP e2e:grafana-plugin: Go is not installed");
  process.exit(0);
}
// The container's architecture decides which backend binary Grafana runs.
const arch =
  { aarch64: "arm64", arm64: "arm64", x86_64: "amd64", amd64: "amd64" }[
    docker("info", "--format", "{{.Architecture}}").stdout.trim()
  ] ?? "amd64";
const plugin = join(root, "packages/grafana-datasource");
const build = spawnSync(
  process.execPath,
  [join(plugin, "scripts/build.mjs"), `--target=linux/${arch}`],
  { cwd: plugin, stdio: "inherit" },
);
if (build.status !== 0) process.exit(build.status ?? 1);

const run = { dir: await scratch("e2e-grafana-plugin-") };
let status = 0;
try {
  // The identity provider Grafana signs users in with, trusted by Errtraq (stacks/local-oidc.ts
  // grants the `errtraq-admins` group read and write on the default organization).
  const idpPort = await freePort();
  run.idp = await startFakeOidc(idpPort, {
    user: {
      sub: "grafana-user",
      login: "grafana-user",
      email: "grafana-user@example.test",
      name: "Grafana User",
      groups: ["errtraq-admins"],
    },
    audience: "errtraq",
    clientId: "grafana",
  });
  run.errtraq = await startErrtraq(run.dir, {
    stack: "stacks/local-oidc.ts",
    env: { ERRTRAQ_OIDC_ISSUER: run.idp.issuer },
  });
  const { port, token, projectId } = run.errtraq;
  const grafanaPort = await freePort();
  const idpFromGrafana = `http://host.docker.internal:${idpPort}`;
  const source = (uid, jsonData, apiToken) => `  - name: ${uid}
    uid: ${uid}
    type: ${ID}
    access: proxy
    jsonData:
      url: http://host.docker.internal:${port}
      orgSlug: default
${Object.entries(jsonData)
  .map(([k, v]) => `      ${k}: ${v}\n`)
  .join(
    "",
  )}${apiToken ? `    secureJsonData:\n      apiToken: ${apiToken}\n` : ""}`;
  run.grafana = await startGrafana({
    image,
    dir: run.dir,
    port: grafanaPort,
    uid: "errtraq",
    env: {
      GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS: ID,
      GF_SERVER_ROOT_URL: `http://127.0.0.1:${grafanaPort}/`,
      GF_AUTH_GENERIC_OAUTH_ENABLED: "true",
      GF_AUTH_GENERIC_OAUTH_NAME: "FakeIdP",
      GF_AUTH_GENERIC_OAUTH_CLIENT_ID: "grafana",
      GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET: "grafana-secret",
      GF_AUTH_GENERIC_OAUTH_SCOPES: "openid email profile",
      GF_AUTH_GENERIC_OAUTH_USE_PKCE: "true",
      // The browser goes to the provider on the host; Grafana's server reaches it from the container.
      GF_AUTH_GENERIC_OAUTH_AUTH_URL: `${run.idp.issuer}/authorize`,
      GF_AUTH_GENERIC_OAUTH_TOKEN_URL: `${idpFromGrafana}/token`,
      GF_AUTH_GENERIC_OAUTH_API_URL: `${idpFromGrafana}/userinfo`,
      GF_AUTH_GENERIC_OAUTH_ALLOW_SIGN_UP: "true",
      GF_AUTH_GENERIC_OAUTH_ROLE_ATTRIBUTE_PATH: "'Admin'",
    },
    mounts: { [join(plugin, "dist")]: `/var/lib/grafana/plugins/${ID}` },
    datasourceYaml: `apiVersion: 1
datasources:
${source("errtraq", {}, token)}${source("errtraq-user", { oauthPassThru: true }, token)}${source(
  "errtraq-idtoken",
  { oauthPassThru: true, forwardedToken: "id" },
)}`,
  });
  const { call, url, password } = run.grafana;
  console.log(
    `Grafana ${image} with ${ID} (linux/${arch}), errtraq dev on ${port}`,
  );

  const loaded = await call(`/api/plugins/${ID}/settings`);
  check(
    loaded.status === 200 && loaded.body.type === "datasource",
    "Grafana loaded the unsigned plugin",
  );
  // Grafana provisions the three data sources into its SQLite database at startup; until it is
  // done ("database is locked" in its log) a health check can answer "Unable to load datasource
  // metadata" (seen on CI). Wait until every source loads, and retry only that transient answer.
  for (const uid of ["errtraq", "errtraq-user", "errtraq-idtoken"])
    await until(
      `data source ${uid}`,
      async () => (await call(`/api/datasources/uid/${uid}`)).status === 200,
      60_000,
    );
  const settledHealth = (uid) =>
    until(
      `health of ${uid}`,
      async () => {
        const answer = await call(`/api/datasources/uid/${uid}/health`);
        return /Unable to load datasource metadata/.test(
          answer.body?.message ?? "",
        )
          ? undefined
          : answer;
      },
      60_000,
    );
  // No OAuth user behind an admin's API request: the forwarding data source uses its API token.
  const fallback = await settledHealth("errtraq-user");
  check(
    /\(errtraq\)/.test(fallback.body.message ?? ""),
    `without a user, the API token: ${fallback.body.message}`,
  );
  const health = await settledHealth("errtraq");
  check(
    health.status === 200 &&
      /Connected to Errtraq as .* in default/.test(health.body.message),
    `health: ${health.body.message}`,
  );

  const query = (queries) =>
    call("/api/ds/query", {
      method: "POST",
      body: JSON.stringify({
        from: String(Date.now() - 6 * 3600_000),
        to: String(Date.now() + 60_000),
        queries: queries.map((q) =>
          q.datasource
            ? q
            : {
                datasource: { type: ID, uid: "errtraq" },
                projectId,
                intervalMs: 3_600_000,
                maxDataPoints: 500,
                ...q,
              },
        ),
      }),
    });
  const rows = (result) => result?.frames?.[0]?.data?.values?.[0]?.length ?? 0;
  const { status: queryStatus, body } = await query([
    { refId: "A", queryType: "issues", query: "is:unresolved" },
    {
      refId: "B",
      queryType: "events",
      fields: ["timestamp", "title", "level"],
    },
    { refId: "C", queryType: "eventCounts", groupBy: "title", top: 5 },
  ]);
  for (const [refId, result] of Object.entries(body.results ?? {}))
    if (result.error) console.log(`  ${refId}: ${result.error}`);
  check(queryStatus === 200, `query API answered ${queryStatus}`);
  check(rows(body.results.A) === 2, `Issues: ${rows(body.results.A)} rows`);
  check(rows(body.results.B) === 4, `Events: ${rows(body.results.B)} rows`);
  const counts = body.results.C?.frames?.[0];
  const series = (counts?.schema?.fields ?? [])
    .slice(1)
    .map((f) => f.config?.displayNameFromDS ?? f.labels?.issue);
  check(
    JSON.stringify(series.sort()) ===
      JSON.stringify(["cache miss", "db timeout"]),
    `Event counts: series ${JSON.stringify(series)}`,
  );
  // A server-side expression over the counts, as an alert rule evaluates it. Grafana runs every
  // query of a request with an expression through its expression engine, so this one is alone.
  const reduced = await query([
    { refId: "C", queryType: "eventCounts", groupBy: "title", top: 5 },
    {
      refId: "D",
      datasource: { type: "__expr__", uid: "__expr__" },
      type: "reduce",
      expression: "C",
      reducer: "sum",
    },
  ]);
  const sums = (reduced.body.results?.D?.frames ?? [])
    .map((frame) => frame.data?.values?.[0]?.[0])
    .sort();
  check(
    reduced.status === 200 && JSON.stringify(sums) === "[1,3]",
    `reduce(sum) over the counts: ${JSON.stringify(sums)}`,
  );

  const refused = await query([
    { refId: "A", queryType: "eventCounts", query: "level:error" },
  ]);
  check(
    /issue:<id>/.test(refused.body.results?.A?.error ?? ""),
    `a refused query shows Errtraq's reason: ${refused.body.results?.A?.error}`,
  );

  // The editors: Grafana's browser loads module.js and renders the settings page.
  const require = createRequire(join(root, "packages/ui/package.json"));
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const problems = [];
    page.on("console", (m) => {
      if (m.type() === "error") problems.push(m.text());
    });
    page.on("pageerror", (e) => problems.push(String(e)));
    try {
      await page.goto(`${url}/login`);
      await page.getByTestId("data-testid Username input field").fill("admin");
      await page.getByTestId("data-testid Password input field").fill(password);
      await page.getByTestId("data-testid Login button").click();
      await page.waitForURL((u) => !u.pathname.startsWith("/login"));
      await page.goto(`${url}/connections/datasources/edit/errtraq`);
      await page.getByText("Errtraq URL").waitFor({ timeout: 30_000 });
      check(true, "the settings editor renders in Grafana");

      // GP-d: a user signed in through the identity provider queries Errtraq as themselves.
      const user = await browser.newPage();
      await user.goto(`${url}/login`);
      await user.getByText("Sign in with FakeIdP").click();
      await user.waitForURL((u) => !u.pathname.startsWith("/login"), {
        timeout: 30_000,
      });
      const asUser = (path, body) =>
        user.evaluate(
          async ([p, b]) => {
            const response = await fetch(p, {
              method: b ? "POST" : "GET",
              headers: { "content-type": "application/json" },
              ...(b ? { body: JSON.stringify(b) } : {}),
            });
            return { status: response.status, body: await response.json() };
          },
          [path, body],
        );
      const userHealth = await asUser(
        "/api/datasources/uid/errtraq-user/health",
      );
      check(
        /as Grafana User \(oidc\)/.test(userHealth.body.message ?? ""),
        `forwarded: ${userHealth.body.message}`,
      );
      const userQuery = await asUser("/api/ds/query", {
        from: String(Date.now() - 6 * 3600_000),
        to: String(Date.now() + 60_000),
        queries: [
          {
            refId: "A",
            datasource: { type: ID, uid: "errtraq-user" },
            projectId,
            queryType: "issues",
            query: "is:unresolved",
          },
        ],
      });
      check(
        rows(userQuery.body.results?.A) === 2,
        `the user's own query: ${rows(userQuery.body.results?.A)} issues`,
      );
      // A token Errtraq does not accept (the ID token's audience is Grafana's client): refused,
      // never answered with the API token instead.
      const idHealth = await asUser(
        "/api/datasources/uid/errtraq-idtoken/health",
      );
      check(
        /401/.test(idHealth.body.message ?? ""),
        `an unaccepted forwarded token is refused: ${idHealth.body.message}`,
      );
    } catch (error) {
      await page.screenshot({
        path: join(root, ".agents-workspace/tmp/e2e-grafana-plugin-editor.png"),
      });
      console.error(`browser errors: ${problems.join(" | ")}`);
      throw error;
    }
  } finally {
    await browser.close();
  }
  console.log("e2e:grafana-plugin passed");
} catch (error) {
  status = 1;
  console.error(error);
  const logs = run.grafana?.logs();
  if (logs) console.error(`--- grafana logs:\n${logs.stdout}${logs.stderr}`);
} finally {
  await cleanup(run);
}
process.exit(status);
