import { spawnSync } from "node:child_process";
import { Miniflare } from "miniflare";

// The suite is opt-in. Skip only a failed local-runtime preflight; failures after startup fail tests.
const preflight = new Miniflare({
  modules: true,
  script:
    "export default { async fetch(_request, env) { await env.B.put('k', 'v'); return new Response((await (await env.B.get('k')).text())); } }",
  compatibilityDate: "2026-01-01",
  cf: false,
  r2Buckets: { B: "preflight" },
});
try {
  const response = await preflight.dispatchFetch("http://localhost/");
  if (!response.ok || (await response.text()) !== "v")
    throw new Error("R2 preflight failed");
} catch (error) {
  console.log(
    `SKIP: local Miniflare R2 could not start (${error instanceof Error ? error.name : "error"})`,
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
    "packages/adapters/blob-r2-binding/src/contract.r2.test.mjs",
  ],
  { stdio: "inherit", env: { ...process.env, ERRTRAQ_R2: "1" } },
);
process.exitCode = result.status ?? 1;
