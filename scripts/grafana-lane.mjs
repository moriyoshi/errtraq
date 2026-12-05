// Shared by the Grafana lanes (`e2e:grafana`, `e2e:grafana-plugin`): `errtraq dev` with a few
// events, reachable from a container, and a pinned Grafana in Docker queried through its API.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");
export const docker = (...args) =>
  spawnSync("docker", args, { encoding: "utf8" });

/** Exit 0 with a SKIP line unless Docker works, the CLI is built and the image is present. */
export function preflight(lane, image) {
  if (docker("info").status !== 0) {
    console.log(`SKIP ${lane}: Docker is unavailable`);
    process.exit(0);
  }
  if (!existsSync(join(root, "packages/cli/dist/bin.js"))) {
    console.error("The CLI is not built. Run: pnpm build");
    process.exit(1);
  }
  if (docker("image", "inspect", image).status !== 0) {
    const pull = docker("pull", image);
    if (pull.status !== 0) {
      console.log(
        `SKIP ${lane}: the image ${image} is absent and cannot be pulled: ${pull.stderr.trim()}`,
      );
      process.exit(0);
    }
  }
}

export async function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

export async function until(label, fn, ms = 120_000) {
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

export function check(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`  ok: ${message}`);
}

/** A scratch directory under .agents-workspace/tmp, removed by `cleanup`. */
export async function scratch(prefix) {
  const base = resolve(root, ".agents-workspace/tmp");
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

/**
 * `errtraq dev` bound to every interface for the run (so a container reaches it), with two issues:
 * three error events of "db timeout" and one warning of "cache miss", all in production.
 */
export async function startErrtraq(
  dir,
  { stack = "stacks/local.ts", env: extraEnv = {} } = {},
) {
  const port = await freePort();
  const server = spawn(
    process.execPath,
    [
      join(root, "packages/cli/dist/bin.js"),
      "dev",
      "--stack",
      join(root, stack),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        ERRTRAQ_DATA_DIR: join(dir, "data"),
        ERRTRAQ_HOST: "0.0.0.0",
        ERRTRAQ_PORT: String(port),
        ...extraEnv,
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
      {
        headers: { authorization: `Bearer ${token}` },
      },
    );
    const issues = await response.json();
    return Array.isArray(issues) && issues.length === 2;
  });
  return { server, port, api, token, projectId, output: () => output };
}

/**
 * A Grafana container provisioned with `datasourceYaml`, with `env` and `mounts` (host path to
 * container path, read only); waits until the data source `uid` exists. `call` speaks to its API
 * as the admin.
 */
export async function startGrafana({
  port: fixedPort,
  image,
  dir,
  datasourceYaml,
  uid,
  env = {},
  mounts = {},
}) {
  const provisioning = join(dir, "datasources");
  await mkdir(provisioning, { recursive: true });
  await writeFile(join(provisioning, "errtraq.yaml"), datasourceYaml);
  const name = `errtraq-grafana-${randomBytes(4).toString("hex")}`;
  const port = fixedPort ?? (await freePort());
  const password = randomBytes(12).toString("hex");
  const args = [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "--add-host",
    "host.docker.internal:host-gateway",
    "-p",
    `127.0.0.1:${port}:3000`,
    "-e",
    `GF_SECURITY_ADMIN_PASSWORD=${password}`,
    "-v",
    `${provisioning}:/etc/grafana/provisioning/datasources:ro`,
  ];
  for (const [key, value] of Object.entries(env))
    args.push("-e", `${key}=${value}`);
  for (const [from, to] of Object.entries(mounts))
    args.push("-v", `${from}:${to}:ro`);
  const run = docker(...args, image);
  if (run.status !== 0) throw new Error(`docker run: ${run.stderr}`);
  const url = `http://127.0.0.1:${port}`;
  const auth = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  const call = async (path, init = {}) => {
    const response = await fetch(`${url}${path}`, {
      ...init,
      headers: {
        authorization: auth,
        "content-type": "application/json",
        ...init.headers,
      },
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  };
  await until(
    "Grafana with the data source",
    async () => (await call(`/api/datasources/uid/${uid}`)).status === 200,
    180_000,
  );
  return {
    name,
    url,
    password,
    call,
    logs: () => docker("logs", "--tail", "60", name),
  };
}

/** Stop what a lane started, whatever state it is in. */
export async function cleanup({ grafana, errtraq, idp, dir }) {
  if (grafana) docker("rm", "-f", grafana.name);
  errtraq?.server.kill("SIGTERM");
  await idp?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
}
