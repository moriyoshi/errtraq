#!/usr/bin/env node
// The owner-run probe of M6k0. Read `.agents-docs/LTM/M6K0_PROBE_RUNBOOK.md` first.
//
//   node scripts/r2-catalog-probe/probe.mjs <run|observe|cleanup> \
//     --account <32-hex account id> --bucket errtraq-probe-<suffix> --disposable \
//     --confirm <account>/<bucket> --catalog-uri <uri> --warehouse <name> [--run-id <id>] [--dry-run]
//
// Secrets come from the environment only: CLOUDFLARE_API_TOKEN (scoped to the catalog and the
// bucket), R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY (an R2 S3 API token scoped to the bucket).
// `--stand-in` (with `--s3-endpoint`) points it at a local stack instead; it then refuses
// Cloudflare hosts. Agents run only the stand-in form.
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
