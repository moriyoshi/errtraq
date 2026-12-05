// Opt-in acceptance lane (`pnpm e2e:grafana`, GRAFANA_PLAN.md GF-d): a real Grafana with the
// official Sentry data source (grafana-sentry-datasource), provisioned against `errtraq dev`,
// answers "Save & test" and the Issues, Events and Events Stats queries through Grafana's own
// query API. Skips, exit 0, when Docker is unavailable or the image cannot be pulled.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const image = process.env.ERRTRAQ_GRAFANA_IMAGE ?? "grafana/grafana:11.6.0";
const plugin =
  process.env.ERRTRAQ_GRAFANA_PLUGIN ?? "grafana-sentry-datasource 2.2.12";
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });

if (docker("info").status !== 0) {
  console.log("SKIP e2e:grafana: Docker is unavailable");
  process.exit(0);
}
const bin = join(root, "packages/cli/dist/bin.js");
if (!existsSync(bin)) {
  console.error("The CLI is not built. Run: pnpm build");
  process.exit(1);
}
if (docker("image", "inspect", image).status !== 0) {
  const pull = docker("pull", image);
  if (pull.status !== 0) {
    console.log(
      `SKIP e2e:grafana: the image ${image} is absent and cannot be pulled: ${pull.stderr.trim()}`,
    );
    process.exit(0);
  }
}

async function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}
async function until(label, fn, ms = 120_000) {
  const deadline = Date.now() + ms;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(`timed out: ${label}${last ? ` (${last.message})` : ""}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
function check(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`  ok: ${message}`);
}

const scratch = resolve(root, ".agents-workspace/tmp");
await mkdir(scratch, { recursive: true });
const dir = await mkdtemp(join(scratch, "e2e-grafana-"));
const container = `errtraq-grafana-${randomBytes(4).toString("hex")}`;
let server;
let status = 0;
try {
  // Errtraq, reachable from the container: bound on every interface for this run only.
  const port = await freePort();
  server = spawn(
    process.execPath,
    [bin, "dev", "--stack", join(root, "stacks/local.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        ERRTRAQ_DATA_DIR: join(dir, "data"),
        ERRTRAQ_HOST: "0.0.0.0",
        ERRTRAQ_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [server.stdout, server.stderr])
    stream.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
  const { dsn, token } = await until("errtraq dev", async () => {
    const dsn = output.match(/^DSN: (.+)$/m)?.[1];
    const token = output.match(/^JWT: (.+)$/m)?.[1];
    return dsn && token && output.includes("Listening:") && { dsn, token };
  });
  const key = new URL(dsn);
  const projectId = key.pathname.replace(/^\//, "");
  const api = `http://127.0.0.1:${port}`;
  // Two issues: three events of one, one of the other.
  let n = 0;
  for (const message of [
    "db timeout",
    "db timeout",
    "db timeout",
    "cache miss",
  ]) {
    n++;
    const eventId = randomBytes(16).toString("hex");
    const response = await fetch(
      `${api}/api/${projectId}/envelope/?sentry_key=${key.username}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-sentry-envelope" },
        body: `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(
          {
            event_id: eventId,
            message,
            level: n === 4 ? "warning" : "error",
            environment: "production",
            timestamp: Date.now() / 1000,
          },
        )}\n`,
      },
    );
    if (response.status !== 200)
      throw new Error(`ingest answered ${response.status}`);
  }
  await until("ingested", async () => {
    const response = await fetch(
      `${api}/api/0/projects/default/default/issues/`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const issues = await response.json();
    return Array.isArray(issues) && issues.length === 2;
  });

  // Grafana, with the plugin and a provisioned data source pointing at the host.
  const provisioning = join(dir, "datasources");
  await mkdir(provisioning);
  await writeFile(
    join(provisioning, "errtraq.yaml"),
    `apiVersion: 1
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
  );
  const grafanaPort = await freePort();
  const password = randomBytes(12).toString("hex");
  const run = docker(
    "run",
    "-d",
    "--rm",
    "--name",
    container,
    "--add-host",
    "host.docker.internal:host-gateway",
    "-p",
    `127.0.0.1:${grafanaPort}:3000`,
    "-e",
    `GF_SECURITY_ADMIN_PASSWORD=${password}`,
    "-e",
    `GF_INSTALL_PLUGINS=${plugin}`,
    "-v",
    `${provisioning}:/etc/grafana/provisioning/datasources:ro`,
    image,
  );
  if (run.status !== 0) throw new Error(`docker run: ${run.stderr}`);
  const grafana = `http://127.0.0.1:${grafanaPort}`;
  const auth = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  const call = async (path, init = {}) => {
    const response = await fetch(`${grafana}${path}`, {
      ...init,
      headers: {
        authorization: auth,
        "content-type": "application/json",
        ...init.headers,
      },
    });
    return { status: response.status, body: await response.json() };
  };
  await until(
    "Grafana with the data source",
    async () => (await call("/api/datasources/uid/errtraq")).status === 200,
    180_000,
  );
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
  const logs = docker("logs", "--tail", "40", container);
  if (logs.stdout || logs.stderr)
    console.error(`--- grafana logs:\n${logs.stdout}${logs.stderr}`);
} finally {
  docker("rm", "-f", container);
  server?.kill("SIGTERM");
  await rm(dir, { recursive: true, force: true });
}
process.exit(status);
