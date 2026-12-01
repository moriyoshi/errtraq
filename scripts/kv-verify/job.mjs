import { formatReport, parseConfig, runProbe } from "./probe.mjs";

/**
 * Cloud Run job (and command line) entry of the KV probe (Memorystore; also any target from a
 * host inside the network). The config is the JSON in `KV_PROBE_CONFIG`; the env bindings are the
 * role's (`ERRTRAQ_KV_REDIS_HOST`, `_PORT`, `_CA`). Exits 1 when a step fails.
 */
let config;
try {
  config = JSON.parse(process.env.KV_PROBE_CONFIG ?? "");
} catch {
  console.error("Set KV_PROBE_CONFIG to the probe config JSON");
  process.exit(2);
}
try {
  parseConfig(config);
} catch (error) {
  console.error(`Bad KV_PROBE_CONFIG: ${error.message}`);
  process.exit(2);
}
const report = await runProbe(config);
for (const line of formatReport(report)) console.log(line);
console.log(JSON.stringify({ kvProbe: report }));
process.exitCode = report.failed ? 1 : 0;
