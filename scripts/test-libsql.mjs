import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Opt-in lane (`pnpm test:libsql`): the libSQL store against a local libSQL server (sqld) over the
// fetch-based client, in a throwaway container on a random loopback port. Set
// ERRTRAQ_TEST_LIBSQL_URL to use a server you already run (for example `turso dev`, at
// http://127.0.0.1:8080); the lane then starts and stops nothing. Skips, exit 0, when neither a URL
// nor Docker with the image is available.
const test = (url) =>
  spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "packages/adapters/store-sql/src/libsql.integration.test.ts",
    ],
    { stdio: "inherit", env: { ...process.env, ERRTRAQ_TEST_LIBSQL_URL: url } },
  );
if (process.env.ERRTRAQ_TEST_LIBSQL_URL) {
  process.exitCode = test(process.env.ERRTRAQ_TEST_LIBSQL_URL).status ?? 1;
  process.exit();
}
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
if (docker("info").status !== 0) {
  console.log("SKIP: no libSQL server (Docker is unavailable, no URL given)");
  process.exit(0);
}
// Pinned by digest (the multi-arch index); the tag is only a label for the reader.
const image =
  "ghcr.io/tursodatabase/libsql-server:latest@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67";
if (docker("image", "inspect", image).status !== 0) {
  const pull = docker("pull", image);
  if (pull.status !== 0) {
    console.log(
      `SKIP: the libSQL server image is absent and cannot be pulled: ${pull.stderr.trim()}`,
    );
    process.exit(0);
  }
}
const created = docker(
  "run",
  "-d",
  "--rm",
  "-p",
  "127.0.0.1::8080",
  "--tmpfs",
  "/var/lib/sqld",
  image,
);
if (created.status !== 0) {
  console.log(`SKIP: cannot start libSQL server: ${created.stderr.trim()}`);
  process.exit(0);
}
const id = created.stdout.trim();
try {
  const port = docker("port", id, "8080/tcp")
    .stdout.trim()
    .match(/:(\d+)$/)?.[1];
  if (!port) throw new Error("libSQL loopback port missing");
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 60 && !ready; attempt++) {
    try {
      ready = (await fetch(`${url}/health`)).ok;
    } catch {
      /* not listening yet */
    }
    if (!ready) await sleep(500);
  }
  if (!ready) throw new Error("libSQL server did not become ready");
  console.log(`libSQL server (${image}) at ${url}`);
  process.exitCode = test(url).status ?? 1;
} finally {
  docker("stop", "-t", "2", id);
}
