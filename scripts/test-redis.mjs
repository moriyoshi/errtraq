import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Opt-in lane (`pnpm test:redis`): the KV contract over TCP against a local Valkey container.
// Skips, exit 0, when Docker is unavailable or the image is not present and cannot be pulled.
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
if (docker("info").status !== 0) {
  console.log(
    "SKIP: Docker is unavailable; Redis (Valkey) integration tests not run",
  );
  process.exit(0);
}
const image =
  "valkey/valkey:8.1-alpine@sha256:9971099af41c36e887aabdfe22b80c0fe45df949163dfc9cb434febc57cfc3fc";
if (docker("image", "inspect", image).status !== 0) {
  const pull = docker("pull", image);
  if (pull.status !== 0) {
    console.log(
      `SKIP: the Valkey image is absent and cannot be pulled: ${pull.stderr.trim()}`,
    );
    process.exit(0);
  }
}

import { createServer } from "node:net";

// Opt-in lane (`pnpm test:redis`) also covers the credentials-provider path: a standalone server and
// a single-node cluster-mode server whose only usable user is an ACL user (`default` is off).
const aclUser = "errtraq";
const aclPassword = "provider-secret";
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
const started = [];
async function start(extra, publish) {
  const created = docker("run", "-d", "--rm", "-p", publish, image, ...extra);
  if (created.status !== 0)
    throw new Error(`cannot start Valkey: ${created.stderr.trim()}`);
  const id = created.stdout.trim();
  started.push(id);
  for (let attempt = 0; attempt < 60; attempt++) {
    const ping = docker("exec", id, "valkey-cli", "ping");
    if (ping.status === 0 && ping.stdout.trim() === "PONG") return id;
    await sleep(500);
  }
  throw new Error("Valkey did not become ready");
}
const hostPort = (id) =>
  docker("port", id, "6379/tcp")
    .stdout.trim()
    .match(/:(\d+)$/)?.[1];
const cli = (id, ...args) => {
  const result = docker("exec", id, "valkey-cli", ...args);
  if (result.status !== 0)
    throw new Error(`valkey-cli ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
};
const setAcl = (id) => {
  cli(
    id,
    "ACL",
    "SETUSER",
    aclUser,
    "on",
    `>${aclPassword}`,
    "~*",
    "&*",
    "+@all",
  );
  cli(id, "ACL", "SETUSER", "default", "off");
};
try {
  const env = { ...process.env };
  const plain = await start([], "127.0.0.1::6379");
  const port = hostPort(plain);
  if (!port) throw new Error("Valkey loopback port missing");
  env.ERRTRAQ_TEST_REDIS = `redis://127.0.0.1:${port}`;

  // Provider path, standalone: the ACL user sits next to the open `default` user of the first server.
  const acl = await start([], "127.0.0.1::6379");
  setAcl(acl);
  env.ERRTRAQ_TEST_REDIS_ACL = `127.0.0.1:${hostPort(acl)}:${aclUser}:${aclPassword}`;

  // Provider path, cluster client: the node announces the published address so discovery reaches it.
  try {
    const clusterPort = await freePort();
    const cluster = await start(
      [
        "valkey-server",
        "--cluster-enabled",
        "yes",
        "--cluster-announce-ip",
        "127.0.0.1",
        "--cluster-announce-port",
        String(clusterPort),
        "--cluster-config-file",
        "/tmp/nodes.conf",
      ],
      `127.0.0.1:${clusterPort}:6379`,
    );
    cli(cluster, "CLUSTER", "ADDSLOTSRANGE", "0", "16383");
    for (let attempt = 0; attempt < 40; attempt++) {
      if (cli(cluster, "CLUSTER", "INFO").includes("cluster_state:ok")) break;
      await sleep(250);
    }
    setAcl(cluster);
    env.ERRTRAQ_TEST_REDIS_CLUSTER = `127.0.0.1:${clusterPort}:${aclUser}:${aclPassword}`;
  } catch (error) {
    console.log(`SKIP: the cluster-mode lane is not run: ${error.message}`);
  }
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "packages/adapters/kv-redis/src/contract.redis.test.ts",
      // The managed-KV probe against users with the modules' access strings.
      "scripts/kv-verify/probe.redis.test.mjs",
    ],
    { stdio: "inherit", env },
  );
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} catch (error) {
  console.log(`SKIP: ${error.message}`);
} finally {
  for (const id of started) docker("stop", "-t", "2", id);
}
