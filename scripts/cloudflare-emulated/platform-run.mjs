import { spawnSync } from "node:child_process";
import { Miniflare } from "miniflare";

// The suite is opt-in. Skip only a failed local-runtime preflight; failures after startup fail tests.
const preflight = new Miniflare({
  modules: true,
  script:
    "export default { async fetch(_request, env) { await env.Q.send('x'); await env.DB.prepare('select 1').all(); await env.BUCKET.put('k', 'v'); return new Response('ok'); }, async queue(batch) { batch.ackAll(); } }",
  compatibilityDate: "2026-01-01",
  cf: false,
  queueProducers: { Q: "preflight" },
  queueConsumers: { preflight: { maxBatchTimeout: 0 } },
  d1Databases: { DB: "preflight" },
  r2Buckets: { BUCKET: "preflight" },
});
try {
  const response = await preflight.dispatchFetch("http://localhost/");
  if (!response.ok) throw new Error("Workers preflight failed");
} catch (error) {
  console.log(
    `SKIP: local Miniflare could not start (${error instanceof Error ? error.name : "error"})`,
  );
  await preflight.dispose();
  process.exit(0);
}
await preflight.dispose();
// The archive run (M6k5) needs the local Lakekeeper stand-in for R2 Data Catalog; without it the
// platform run still happens and the archive run says why it is skipped.
const lakekeeper = process.env.ERRTRAQ_LAKEKEEPER_URL;
let archive = false;
if (!lakekeeper)
  console.log(
    "SKIP archive run: set ERRTRAQ_LAKEKEEPER_URL to the local Lakekeeper (docker/archive with compose.ports.yaml, then `node bootstrap.mjs` in the runner)",
  );
else
  try {
    const response = await fetch(
      `${lakekeeper}/v1/config?warehouse=${encodeURIComponent(process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq")}`,
      { signal: AbortSignal.timeout(5000) },
    );
    archive = response.ok;
    if (!archive)
      console.log(
        `SKIP archive run: Lakekeeper answered ${response.status} (is the warehouse bootstrapped?)`,
      );
  } catch (error) {
    console.log(
      `SKIP archive run: Lakekeeper at ${lakekeeper} is unreachable (${error instanceof Error ? error.name : "error"})`,
    );
  }
// The Python half of the real-SDK run needs an interpreter with sentry-sdk (ERRTRAQ_PYTHON or python3).
const python = process.env.ERRTRAQ_PYTHON ?? "python3";
if (
  spawnSync(python, ["-c", "import sentry_sdk"], { stdio: "ignore" }).status !==
  0
)
  console.log(
    `SKIP python sentry-sdk half: ${python} with the sentry-sdk package is not available (set ERRTRAQ_PYTHON to an interpreter that has it)`,
  );
const result = spawnSync(
  "pnpm",
  [
    "exec",
    "vitest",
    "run",
    "scripts/cloudflare-emulated/e2e.test.mjs",
    "scripts/cloudflare-emulated/sdk.test.mjs",
    "scripts/cloudflare-emulated/ui.test.mjs",
    "scripts/cloudflare-emulated/alerts.test.mjs",
    ...(archive ? ["scripts/cloudflare-emulated/archive.test.mjs"] : []),
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      ERRTRAQ_CF_E2E: "1",
      ...(archive ? { ERRTRAQ_CF_ARCHIVE_E2E: "1" } : {}),
    },
  },
);
process.exitCode = result.status ?? 1;
