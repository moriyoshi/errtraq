import { spawnSync } from "node:child_process";
import { Miniflare } from "miniflare";

// The proof is opt-in. Skip only a failed local-runtime preflight; failures after startup fail tests.
const preflight = new Miniflare({
  modules: true,
  script:
    "export default { async fetch(_request, env) { return Response.json(await env.DB.prepare('SELECT 1 AS n').first()); } }",
  compatibilityDate: "2026-01-01",
  cf: false,
  d1Databases: { DB: "12345678-1234-1234-1234-123456789012" },
});
try {
  const response = await preflight.dispatchFetch("http://localhost/");
  if (!response.ok || (await response.json()).n !== 1)
    throw new Error("D1 preflight failed");
} catch (error) {
  console.log(
    `SKIP: local Miniflare D1 could not start (${error instanceof Error ? error.name : "error"})`,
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
    "scripts/d1-proof/d1-proxy.test.mjs",
    "scripts/d1-proof/workers.test.mjs",
    "packages/adapters/store-sql/src/d1/dialect.test.mjs",
    "packages/adapters/store-sql/src/d1/contract.test.mjs",
    "packages/adapters/kv-d1/src/contract.d1.test.mjs",
  ],
  { stdio: "inherit", env: { ...process.env, ERRTRAQ_D1: "1" } },
);
process.exitCode = result.status ?? 1;
