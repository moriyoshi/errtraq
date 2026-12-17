import { fileURLToPath } from "node:url";
import { probe as auth } from "./auth.mjs";
import { probe as iam } from "./iam.mjs";
import { probe as inventory } from "./inventory.mjs";
import { main, parseFlags } from "./lib.mjs";
import { probe as logs } from "./logs.mjs";
import { probe as sdk } from "./sdk-e2e.mjs";

/**
 * AWS real-run verification probes (the AWS counterpart of `scripts/gcp-verify`; AUTH-a: the
 * deployed stack with JWT-only API authentication). Nothing here deploys or destroys anything.
 *
 * Prerequisites
 * - A stack applied from `infra/generated/<name>` with an `errtraq` issuer whose `jwks` holds the
 *   public half of your key (`errtraq keys generate --out <dir>`), and the bootstrap done
 *   (`errtraq bootstrap`), which wrote the DSN to a Secrets Manager secret.
 * - The private key file (`errtraq-private.jwk`, mode 0600) and a built CLI
 *   (`pnpm build` writes packages/cli/dist/bin.js).
 * - AWS credentials in the environment, for example
 *   `eval "$(aws configure export-credentials --profile <p> --format env)"`; or pass `--profile`
 *   and the probes run `aws configure export-credentials` themselves (SSO profiles work that way).
 *   The principal needs read access to Lambda configuration, IAM (`SimulatePrincipalPolicy`,
 *   `ListRolePolicies`, `GetRolePolicy`, `ListAttachedRolePolicies`, `ListRoles`), the bootstrap
 *   secret, CloudWatch Logs, and the list calls of the inventory.
 *
 * Run (after the apply and bootstrap; the stack name comes from the generated Terraform)
 *   node scripts/aws-verify/run.mjs --phase probes \
 *     --stack stacks/<file>.ts --tf-dir infra/generated/<name> --key <private.jwk> \
 *     --org <org slug> --project <project slug> --region <region> [--profile <p>]
 *   ... after `terraform destroy`:
 *   node scripts/aws-verify/run.mjs --phase inventory --stack ... --tf-dir ... --key ... \
 *     --org ... --project ... --region ... [--expect present]
 *
 * Other flags: `--secret-name` (default `errtraq/bootstrap/<stack name>`), `--api-url` and
 * `--ingest-url` (default: the outputs in `<tf-dir>/terraform.tfstate`), `--issuer` (default
 * `errtraq:<stack name>`), `--cli` (default packages/cli/dist/bin.js), `--since <ISO time>` (log
 * window start, default three hours ago), `--logs-ignore <regex>`, `--logs-settle <seconds>`,
 * `--probes auth,sdk,iam,logs,inventory` (override the phase's probe list), `--run-id`.
 *
 * Output: one `PASS` / `FAIL` / `SKIP` line per check and a summary line; the exit code is 1 when
 * any check failed. Tokens, DSNs, secrets, ARNs and account ids are scrubbed from the output.
 */
export const ALL = { auth, sdk, iam, logs, inventory };
export const PHASES = {
  probes: ["auth", "sdk", "iam", "logs"],
  inventory: ["inventory"],
};

export function selectProbes(flags) {
  const phase = typeof flags.phase === "string" ? flags.phase : "probes";
  if (!PHASES[phase])
    throw new Error(
      `Unknown phase: ${phase} (known: ${Object.keys(PHASES).join(", ")})`,
    );
  const names =
    typeof flags.probes === "string"
      ? flags.probes.split(",").filter(Boolean)
      : PHASES[phase];
  const unknown = names.filter((name) => !ALL[name]);
  if (unknown.length)
    throw new Error(
      `Unknown probe: ${unknown.join(", ")} (known: ${Object.keys(ALL).join(", ")})`,
    );
  return names.map((name) => ALL[name]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { flags } = parseFlags(process.argv.slice(2));
  try {
    process.exit(await main(selectProbes(flags)));
  } catch (error) {
    // A configuration error (a missing flag, no credentials): the message only, no stack.
    console.error(error instanceof Error ? error.message : "error");
    process.exit(2);
  }
}
