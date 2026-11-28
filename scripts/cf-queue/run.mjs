import { spawnSync } from "node:child_process";
import { Miniflare } from "miniflare";

// The suite is opt-in. Skip only a failed local-runtime preflight; failures after startup fail tests.
const preflight = new Miniflare({
  modules: true,
  script:
    "export default { async fetch(_request, env) { await env.Q.send('x'); return new Response('ok'); }, async queue(batch) { batch.ackAll(); } }",
  compatibilityDate: "2026-01-01",
  cf: false,
  queueProducers: { Q: "preflight" },
  queueConsumers: { preflight: { maxBatchTimeout: 0 } },
});
try {
  const response = await preflight.dispatchFetch("http://localhost/");
  if (!response.ok) throw new Error("Queues preflight failed");
} catch (error) {
  console.log(
    `SKIP: local Miniflare Queues could not start (${error instanceof Error ? error.name : "error"})`,
  );
  await preflight.dispose();
  process.exit(0);
}
await preflight.dispose();
const result = spawnSync(
  "pnpm",
  [
    "exec",
    "vitest",
    "run",
    "packages/adapters/queue-cf/src/contract.cf-queue.test.mjs",
  ],
  { stdio: "inherit", env: { ...process.env, ERRTRAQ_CF_QUEUE: "1" } },
);
process.exitCode = result.status ?? 1;
