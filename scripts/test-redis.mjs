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
const created = docker("run", "-d", "--rm", "-p", "127.0.0.1::6379", image);
if (created.status !== 0) {
  console.log(`SKIP: cannot start Valkey: ${created.stderr.trim()}`);
  process.exit(0);
}
const id = created.stdout.trim();
try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const ping = docker("exec", id, "valkey-cli", "ping");
    if (ping.status === 0 && ping.stdout.trim() === "PONG") {
      ready = true;
      break;
    }
    await sleep(500);
  }
  if (!ready) throw new Error("Valkey did not become ready");
  const port = docker("port", id, "6379/tcp")
    .stdout.trim()
    .match(/:(\d+)$/)?.[1];
  if (!port) throw new Error("Valkey loopback port missing");
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "packages/adapters/kv-redis/src/contract.redis.test.ts",
    ],
    {
      stdio: "inherit",
      env: { ...process.env, ERRTRAQ_TEST_REDIS: `redis://127.0.0.1:${port}` },
    },
  );
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  docker("stop", "-t", "2", id);
}
