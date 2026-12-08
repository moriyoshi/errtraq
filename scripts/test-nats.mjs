import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Opt-in lane (`pnpm test:nats`): the queue contract over TCP against a local JetStream server, and
// the standalone platform (two OS processes) running grouped recording on it. `--bench` adds the
// grouped-delivery benchmark.
// Skips, exit 0, when Docker is unavailable or the image is not present and cannot be pulled.
// 2.12 is the first release with message scheduling (`Nats-Schedule: @at`), which producer delay uses.
const bench = process.argv.includes("--bench");
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
if (docker("info").status !== 0) {
  console.log("SKIP: Docker is unavailable; NATS JetStream tests not run");
  process.exit(0);
}
const image =
  "nats:2.12.15-alpine@sha256:b270f5e2428354c0335612694d7dd2fb588148e567a5757fdff325ef9c9332e6";
if (docker("image", "inspect", image).status !== 0) {
  const pull = docker("pull", image);
  if (pull.status !== 0) {
    console.log(
      `SKIP: the NATS image is absent and cannot be pulled: ${pull.stderr.trim()}`,
    );
    process.exit(0);
  }
}
const created = docker(
  "run",
  "-d",
  "--rm",
  "-p",
  "127.0.0.1::4222",
  "-p",
  "127.0.0.1::8222",
  image,
  "-js",
  "-m",
  "8222",
);
if (created.status !== 0) {
  console.log(`SKIP: cannot start NATS: ${created.stderr.trim()}`);
  process.exit(0);
}
const id = created.stdout.trim();
try {
  const hostPort = (container) =>
    docker("port", id, `${container}/tcp`)
      .stdout.trim()
      .match(/127\.0\.0\.1:(\d+)/)?.[1];
  const monitor = hostPort(8222);
  if (!monitor) throw new Error("NATS monitoring port missing");
  let ready = false;
  for (let attempt = 0; attempt < 60 && !ready; attempt++) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${monitor}/healthz?js-enabled-only=true`,
      );
      ready = response.ok;
    } catch {}
    if (!ready) await sleep(500);
  }
  if (!ready) throw new Error("NATS did not become ready");
  const port = hostPort(4222);
  if (!port) throw new Error("NATS loopback port missing");
  // The end-to-end test runs the built CLI.
  const build = spawnSync("pnpm", ["build"], { stdio: "inherit" });
  if (build.status !== 0) throw new Error("pnpm build failed");
  // `errtraq dev` serves the prebuilt web UI from the UI package's dist/.
  const ui = spawnSync("pnpm", ["--filter", "@moriyoshi/errtraq-ui", "build"], {
    stdio: "inherit",
  });
  if (ui.status !== 0) throw new Error("the web UI build failed");
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "packages/adapters/queue-nats/src/contract.nats.test.ts",
      "packages/cli/src/standalone-nats.e2e.test.ts",
      // `--bench` also runs the grouped-delivery benchmark (it prints a table, asserts nothing).
      ...(bench ? ["packages/adapters/queue-nats/src/bench.nats.test.ts"] : []),
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        ERRTRAQ_TEST_NATS: `nats://127.0.0.1:${port}`,
        ...(bench ? { ERRTRAQ_BENCH_NATS: "1" } : {}),
      },
    },
  );
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  docker("stop", "-t", "2", id);
}
