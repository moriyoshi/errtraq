import { spawn } from "node:child_process";

// The single Cloudflare opt-in entry point: every Miniflare suite, then a summary of what ran, what
// skipped and why. Each suite script preflights its own tool: an absent tool prints a `SKIP` line
// and exits 0; a tool that starts but misbehaves fails the suite (and this run).
const suites = [
  {
    name: "D1 store, kv-d1 contracts and the D1 proof",
    script: "scripts/d1-proof/run.mjs",
  },
  {
    name: "queue-cf contract (Cloudflare Queues)",
    script: "scripts/cf-queue/run.mjs",
  },
  {
    name: "blob-r2-binding contract (R2)",
    script: "scripts/r2/run.mjs",
  },
  {
    name: "platform end-to-end, real Sentry SDKs, UI routing and archive",
    script: "scripts/cloudflare-emulated/platform-run.mjs",
  },
];

function run(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
    });
    let text = "";
    const take = (stream, sink) =>
      stream.on("data", (chunk) => {
        text += chunk;
        sink.write(chunk);
      });
    take(child.stdout, process.stdout);
    take(child.stderr, process.stderr);
    child.on("close", (code) => resolve({ code: code ?? 1, text }));
  });
}

const results = [];
for (const suite of suites) {
  console.log(`\n=== ${suite.name} ===`);
  const started = Date.now();
  const { code, text } = await run(suite.script);
  const skips = [...text.matchAll(/^SKIP[^\n]*/gm)].map((m) => m[0]);
  const tests = text.match(/^\s*Tests\s+(.+?)\s+\(\d+\)\s*$/m)?.[1];
  const files = text.match(/^\s*Test Files\s+(.+?)\s+\(\d+\)\s*$/m)?.[1];
  results.push({
    name: suite.name,
    status: code !== 0 ? "FAILED" : tests || files ? "passed" : "skipped",
    detail: tests ?? files ?? "",
    skips,
    seconds: Math.round((Date.now() - started) / 1000),
  });
}
console.log("\n=== Cloudflare emulated summary ===");
for (const r of results)
  console.log(
    `${r.status.padEnd(7)} ${r.name} (${r.seconds}s)${r.detail ? `: ${r.detail}` : ""}`,
  );
const skipped = results.flatMap((r) => r.skips);
if (skipped.length) {
  console.log("Skipped parts:");
  for (const line of skipped) console.log(`  ${line}`);
}
process.exitCode = results.some((r) => r.status === "FAILED") ? 1 : 0;
