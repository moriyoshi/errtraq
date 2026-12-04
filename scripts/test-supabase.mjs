import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Opt-in lane (`pnpm test:supabase`): errtraq against a local Supabase stack.
//   - the blob store contract on Supabase Storage's S3 endpoint (`blob-s3`, path style), and
//   - the Postgres store (the active store contract, concurrent migration and grouped writes)
//     through Supavisor in transaction mode, the pooler behind port 6543 on a hosted project.
// The stack is `supabase start` (CLI pinned below, run through npx, from a project directory under
// .agents-workspace/tmp with `[db.pooler] enabled = true`); only the services the lane needs run.
// It is stopped afterwards unless it was already running. Set ERRTRAQ_TEST_SUPABASE_S3_URL (with
// _S3_KEY_ID and _S3_SECRET, optionally _S3_REGION) and ERRTRAQ_TEST_SUPABASE_DB_URL with
// ERRTRAQ_TEST_SUPABASE_POOLER_URL to use a stack you already run; nothing is then started. The two
// Postgres URLs wipe schema public, so they must be loopback. Skips, exit 0, without Docker.
const CLI = `supabase@${process.env.ERRTRAQ_SUPABASE_CLI_VERSION ?? "2.122.1"}`;
const EXCLUDE =
  "gotrue,realtime,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector";
const FILES = [
  "packages/adapters/blob-s3/src/contract.supabase.test.ts",
  "packages/adapters/store-sql/src/postgres-supabase.integration.test.ts",
];
const vitest = (env) =>
  spawnSync("pnpm", ["exec", "vitest", "run", ...FILES], {
    stdio: "inherit",
    env: { ...process.env, ...env },
  }).status ?? 1;

if (process.env.ERRTRAQ_TEST_SUPABASE_S3_URL) {
  process.exitCode = vitest({});
  process.exit();
}
const docker = spawnSync("docker", ["info"], { encoding: "utf8" });
if (docker.status !== 0) {
  console.log("SKIP: Docker is unavailable; Supabase lane not run");
  process.exit(0);
}
const directory = resolve(".agents-workspace/tmp/supabase-lane");
const supabase = (...args) =>
  spawnSync("npx", ["--yes", CLI, ...args], {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
mkdirSync(directory, { recursive: true });
const config = resolve(directory, "supabase/config.toml");
const init = supabase("init", "--force");
if (init.status !== 0) {
  console.log(`SKIP: cannot run the Supabase CLI: ${init.stderr.trim()}`);
  process.exit(0);
}
writeFileSync(
  config,
  readFileSync(config, "utf8")
    .replace(/^project_id = .*$/m, 'project_id = "errtraq-test"')
    .replace("[db.pooler]\nenabled = false", "[db.pooler]\nenabled = true"),
);
const statusOf = () => {
  const result = supabase("status", "-o", "json");
  if (result.status !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
};
let status = statusOf();
const started = !status;
try {
  if (started) {
    const start = supabase("start", "-x", EXCLUDE);
    if (start.status !== 0) {
      console.log(
        `SKIP: supabase start failed: ${(start.stderr || start.stdout).trim().slice(-600)}`,
      );
      process.exit(0);
    }
    status = statusOf();
  }
  if (!status) throw new Error("supabase status gave nothing");
  console.log(`Supabase local stack (${CLI}) at ${status.API_URL}`);
  process.exitCode = vitest({
    ERRTRAQ_TEST_SUPABASE_S3_URL: status.STORAGE_S3_URL,
    ERRTRAQ_TEST_SUPABASE_S3_KEY_ID: status.S3_PROTOCOL_ACCESS_KEY_ID,
    ERRTRAQ_TEST_SUPABASE_S3_SECRET: status.S3_PROTOCOL_ACCESS_KEY_SECRET,
    ERRTRAQ_TEST_SUPABASE_S3_REGION: status.S3_PROTOCOL_REGION,
    ERRTRAQ_TEST_SUPABASE_DB_URL: status.DB_URL,
    // Supavisor's tenant for the local stack is `pooler-dev`; the pooler port is [db.pooler] port.
    ERRTRAQ_TEST_SUPABASE_POOLER_URL: new URL(status.DB_URL)
      .toString()
      .replace("postgres:postgres@", "postgres.pooler-dev:postgres@")
      .replace(":54322/", ":54329/"),
  });
} finally {
  if (started) supabase("stop", "--no-backup");
}
