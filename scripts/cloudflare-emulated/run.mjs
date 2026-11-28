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
const result = spawnSync(
  "pnpm",
  ["exec", "vitest", "run", "scripts/cloudflare-emulated/e2e.test.mjs"],
  { stdio: "inherit", env: { ...process.env, ERRTRAQ_CF_E2E: "1" } },
);
process.exitCode = result.status ?? 1;
