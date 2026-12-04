import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Shared by the libSQL lanes (`pnpm test:libsql`, `pnpm test:libsql-workers`): hand `run` the URL of
// a libSQL server. ERRTRAQ_TEST_LIBSQL_URL names one you already run (for example `turso dev`, at
// http://127.0.0.1:8080), and nothing is started or stopped. Otherwise a throwaway sqld container
// starts on a random loopback port and is stopped afterwards. Returns undefined, with a SKIP line
// printed, when neither a URL nor Docker with the image is available.
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
// Pinned by digest (the multi-arch index); the tag is only a label for the reader.
const image =
  "ghcr.io/tursodatabase/libsql-server:latest@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67";

export async function withLibsqlServer(run) {
  if (process.env.ERRTRAQ_TEST_LIBSQL_URL)
    return run(process.env.ERRTRAQ_TEST_LIBSQL_URL);
  if (docker("info").status !== 0) {
    console.log("SKIP: no libSQL server (Docker is unavailable, no URL given)");
    return undefined;
  }
  if (docker("image", "inspect", image).status !== 0) {
    const pull = docker("pull", image);
    if (pull.status !== 0) {
      console.log(
        `SKIP: the libSQL server image is absent and cannot be pulled: ${pull.stderr.trim()}`,
      );
      return undefined;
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
    return undefined;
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
    return await run(url);
  } finally {
    docker("stop", "-t", "2", id);
  }
}

/** Run vitest on `files` with the server URL in ERRTRAQ_TEST_LIBSQL_URL; the exit status. */
export function vitestOn(url, files, env = {}) {
  return (
    spawnSync("pnpm", ["exec", "vitest", "run", ...files], {
      stdio: "inherit",
      env: { ...process.env, ERRTRAQ_TEST_LIBSQL_URL: url, ...env },
    }).status ?? 1
  );
}
