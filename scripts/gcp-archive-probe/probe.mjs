#!/usr/bin/env node
// The owner-run probe of M7g1. Read `.agents-docs/LTM/M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md` first.
//
//   ERRTRAQ_GCP_ARCHIVE_PROBE=1 node scripts/gcp-archive-probe/probe.mjs <run|cleanup> \
//     --project <throwaway project id> --catalog errtraq-probe-<suffix> --bucket errtraq-probe-<suffix> \
//     --disposable --confirm <project>/<catalog> [--auth adc|metadata] [--storage adc|vended] \
//     [--bigquery] [--keep] [--run-id <id>] [--dry-run]
//
// The token comes from Application Default Credentials (`--auth adc`, through gcloud) or from the
// metadata server (`--auth metadata`, a Cloud Run job); no credential is ever a flag.
// `--stand-in` (with `--storage-endpoint`) points it at a local stack and refuses Google hosts.
// Agents never run it against a real project. It is not part of `pnpm test`.
import {
  describePlan,
  loadProbeConfig,
  parseFlags,
  renderMarkdown,
  runProbe,
} from "./lib.mjs";

export async function main(argv, env = process.env, deps = {}) {
  const { flags, positional } = parseFlags(argv);
  const phase = positional[0] ?? "run";
  let config;
  try {
    config = loadProbeConfig(flags, env, phase);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (config.dryRun) {
    console.log(JSON.stringify(describePlan(config), null, 2));
    return 0;
  }
  try {
    const report = await runProbe(config, deps);
    console.log(renderMarkdown(report));
    return report.summary.error > 0 ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error instanceof Error && error.message.startsWith("Refusing:")
      ? 2
      : 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`)
  process.exit(await main(process.argv.slice(2)));
