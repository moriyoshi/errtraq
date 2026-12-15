import {
  API_SCOPES,
  DEFAULT_API_SCOPES,
  DEFAULT_TOKEN_TTL_SEC,
  ERRTRAQ_DEFAULT_AUDIENCE,
  generateClientSecret,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
  parseErrtraqPrivateJwk,
  publicJwksOf,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import { defineCommand } from "just-bash";
// Pure logic that only needs core; the rest of the CLI (esbuild, pg, cloud SDKs) cannot run here.
import {
  formatProjectLimits,
  parseLimit,
  setProjectRateLimits,
} from "../../../cli/src/project-limits";
import type { DemoBackend } from "../backend";
import { DEMO_VALIDATION } from "./files";

export const PRIVATE_KEY_FILE = "errtraq-private.jwk";
export const PUBLIC_KEYS_FILE = "errtraq-public.jwks.json";
const SIGNER_USAGE = "--signer aws-kms:<key ARN> | gcp-kms:<key version name>";
const DOCS_URL = "https://errtraq.dev/docs/cli";

/** The CLI's usage text, verbatim (a test compares it with `packages/cli/src/bin.ts`). */
export const USAGE =
  "Usage: errtraq <dev|validate|build|migrate|bootstrap [--remote]|infra generate|project rate-limits> --stack <file> [--out dir]\n       errtraq dev --stack <file> [--write-env <path>] (writes the DSN, JWT and dev issuer as dotenv, mode 0600)\n       errtraq infra generate --stack <file> [--as root|module] (module: a child module for your own Terraform configuration)\n       errtraq infra generate --stack <file> [--image-digest sha256:<digest>] [--archive-image-digest sha256:<digest>] (Kubernetes stacks: writes Helm values)\n       errtraq keys generate --out <dir>\n       errtraq keys public (--key <private.jwk> | --signer aws-kms:<key ARN> | --signer gcp-kms:<key version name>)\n       errtraq token mint (--key <private.jwk> | --signer aws-kms:<key ARN> | --signer gcp-kms:<key version name>) --stack <file> --org <slug> [--scope <scope>]... [--ttl <duration>] [--subject <name>]\n       errtraq token fetch --token-url <issuer token endpoint> --client-id <id> (--key <private.jwk> | --signer aws-kms:<key ARN> | --signer gcp-kms:<key version name>) [--scope <scope>]...\n       errtraq token fetch --method aws-iam --token-url <issuer token endpoint> [--region <STS region>] [--scope <scope>]...\n       errtraq token fetch --method client-secret --token-url <issuer token endpoint> --client-id <id> --secret-env <NAME> [--scope <scope>]...\n       errtraq token secret generate\n       errtraq token purge-legacy --stack <file> --org <slug> [--execute]\n       errtraq cloudsql retire-user --instance <project:region:instance> --user <name>@<project>.iam --owner <role> --host <host> [--port <n>] [--maintenance-database <name>] [--ca-file <pem> --server-name <name>] [--keep-user] [--execute]\n       errtraq dynamodb backfill-purge-index --stack <file> [--manifests] [--bundles <inventory.json>] [--execute] (DynamoDB stacks; dry run unless --execute)\n       errtraq queue replay-dlq --stack <file> --queue <name> [--max <n>] [--execute] (dry run unless --execute)\n       errtraq archive apply-table-maintenance --stack <file> [--table-bucket-arn <arn>] [--namespace <ns>] [--table <name>] [--compaction] [--execute] (S3 Tables archives; dry run unless --execute)\n       errtraq archive drop-tables --stack <file> [--table-bucket-arn <arn>] [--namespace <ns>] [--execute] (disposable S3 Tables archives, before the destroy; dry run unless --execute)";

/** `30m`, `12h`, `7d`, or plain seconds (as `parseDuration` of the CLI). */
export function parseDuration(value: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value);
  if (!match)
    throw new Error(`Invalid duration "${value}" (examples: 90m, 1h, 7d)`);
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[
    match[2] ?? ""
  ] as number;
  return Number(match[1]) * unit;
}

/** The limits the demo stack enables, so `project rate-limits` has something to tighten. */
const DEMO_STACK = {
  rateRejection: {
    issueRateLimit: { events: 1000, windowSec: 60 },
    newIssueCap: { issues: 100, windowSec: 60 },
  },
} as unknown as StackConfig;

/** `--flag value` pairs, as the CLI parses them (a bad shape is a usage error). */
function parseFlags(
  args: readonly string[],
  allowed: readonly string[],
  repeatable: readonly string[] = [],
): Record<string, string[]> {
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if (
      !flag ||
      !allowed.includes(flag) ||
      value === undefined ||
      value.startsWith("--") ||
      (flags[flag] && !repeatable.includes(flag))
    )
      throw new Error(USAGE);
    flags[flag] = [...(flags[flag] ?? []), value];
    i++;
  }
  return flags;
}

export interface ErrtraqCommandOptions {
  getBackend: () => DemoBackend;
  /** Seconds since the epoch; tests pin it. */
  now?: () => number;
}

class Failure extends Error {}

export function createErrtraqCommand(options: ErrtraqCommandOptions) {
  return defineCommand("errtraq", async (args, ctx) => {
    let stdout = "";
    let stderr = "";
    const log = (line: string) => {
      stdout += `${line}\n`;
    };
    const warn = (line: string) => {
      stderr += `${line}\n`;
    };
    const resolvePath = (path: string) => ctx.fs.resolvePath(ctx.cwd, path);
    const backend = options.getBackend();

    async function readKeyFile(path: string) {
      const file = resolvePath(path);
      let text: string;
      try {
        if (((await ctx.fs.stat(file)).mode & 0o077) !== 0)
          throw new Failure(
            `${path} is readable by other users; run chmod 600 on it`,
          );
        text = await ctx.fs.readFile(file);
      } catch (error) {
        if (error instanceof Failure) throw error;
        throw new Failure(`ENOENT: no such file or directory, open '${file}'`);
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Failure(`${path} is not valid JSON`);
      }
      return parseErrtraqPrivateJwk(json);
    }

    /** The demo cannot import a TypeScript stack file; it checks that the file exists. */
    async function requireStack(path: string) {
      if (!(await ctx.fs.exists(resolvePath(path))))
        throw new Failure(
          `ENOENT: no such file or directory, open '${resolvePath(path)}'`,
        );
    }

    async function keys(rest: string[]) {
      const [sub, ...tail] = rest;
      if (sub === "generate") {
        const out = parseFlags(tail, ["--out"])["--out"]?.[0];
        if (!out) throw new Failure("keys generate requires --out <dir>");
        const directory = resolvePath(out).replace(/\/+$/, "") || "/";
        const privatePath = `${directory}/${PRIVATE_KEY_FILE}`;
        const publicPath = `${directory}/${PUBLIC_KEYS_FILE}`;
        if (
          (await ctx.fs.exists(privatePath)) ||
          (await ctx.fs.exists(publicPath))
        )
          throw new Failure(
            `Refusing to overwrite an existing key file in ${directory}; choose another --out directory`,
          );
        await ctx.fs.mkdir(directory, { recursive: true });
        await ctx.fs.chmod(directory, 0o700).catch(() => undefined);
        const { privateJwk, publicJwks } = await generateErrtraqKeyPair();
        await ctx.fs.writeFile(privatePath, `${JSON.stringify(privateJwk)}\n`);
        await ctx.fs.chmod(privatePath, 0o600);
        await ctx.fs.writeFile(
          publicPath,
          `${JSON.stringify(publicJwks, null, 2)}\n`,
        );
        await ctx.fs.chmod(publicPath, 0o644);
        // The private key is never printed, only where it was written.
        log(`Private key (keep secret, mode 0600): ${privatePath}`);
        log(`Public key set (for the issuer's jwks): ${publicPath}`);
        log(`Key id: ${privateJwk.kid}`);
        return;
      }
      if (sub === "public") {
        const flags = parseFlags(tail, ["--key", "--signer"]);
        const key = flags["--key"]?.[0];
        const spec = flags["--signer"]?.[0];
        if (!key === !spec)
          throw new Failure(
            `keys public requires --key <private.jwk> or ${SIGNER_USAGE}`,
          );
        if (spec)
          throw new Failure(
            "errtraq keys public --signer is not available in the browser demo (there is no KMS here)",
          );
        log(
          JSON.stringify(
            publicJwksOf(await readKeyFile(key as string)),
            null,
            2,
          ),
        );
        return;
      }
      throw new Failure(USAGE);
    }

    async function token(rest: string[]) {
      const [sub, ...tail] = rest;
      if (sub === "purge-legacy" || sub === "fetch")
        return unavailable(`token ${sub}`);
      if (sub === "secret" && tail[0] === "generate" && tail.length === 1) {
        const { secret, secretHash } = await generateClientSecret();
        // The one time the secret is shown; only the hash goes to the stack config.
        log(
          `Secret (give it to the client, shown once, never commit it): ${secret}`,
        );
        log(
          `Config (tokenIssuer.clients[].auth): { method: "client_secret", secretHash: "${secretHash}" }`,
        );
        warn(
          "client_secret is the weakest method: prefer private_key_jwt. Serve the issuer over TLS only.",
        );
        return;
      }
      if (sub !== "mint") throw new Failure(USAGE);
      const flags = parseFlags(
        tail,
        [
          "--key",
          "--signer",
          "--stack",
          "--org",
          "--scope",
          "--ttl",
          "--subject",
        ],
        ["--scope"],
      );
      const key = flags["--key"]?.[0];
      const spec = flags["--signer"]?.[0];
      const stack = flags["--stack"]?.[0];
      const org = flags["--org"]?.[0];
      if (!stack || !org)
        throw new Failure("token mint requires --stack and --org");
      if (!key === !spec)
        throw new Failure(
          `token mint requires --key <private.jwk> or ${SIGNER_USAGE}`,
        );
      await requireStack(stack);
      if (spec)
        throw new Failure(
          "errtraq token mint --signer is not available in the browser demo (there is no KMS here)",
        );
      const privateJwk = await readKeyFile(key as string);
      const scopes = flags["--scope"]
        ? flags["--scope"].flatMap((v) => v.split(/[\s,]+/).filter(Boolean))
        : [...DEFAULT_API_SCOPES];
      for (const scope of scopes)
        if (!(API_SCOPES as readonly string[]).includes(scope))
          throw new Failure(
            `Unknown scope ${scope}; use one of ${API_SCOPES.join(", ")}`,
          );
      const ttlSec = flags["--ttl"]
        ? parseDuration(flags["--ttl"][0] as string)
        : DEFAULT_TOKEN_TTL_SEC;
      const cap = 24 * 3600;
      if (ttlSec < 60)
        throw new Failure("The lifetime must be at least 60 seconds");
      if (ttlSec > cap)
        throw new Failure(
          `A ${ttlSec} second lifetime exceeds the issuer's maxLifetimeSec of ${cap}; raise maxLifetimeSec (at most 7776000) or mint a shorter token`,
        );
      const now = options.now?.() ?? Math.floor(Date.now() / 1000);
      const subject = flags["--subject"]?.[0];
      const minted = await mintErrtraqJwt({
        privateJwk,
        issuer: backend.issuer,
        audience: ERRTRAQ_DEFAULT_AUDIENCE,
        org,
        scopes,
        ttlSec,
        ...(subject ? { subject } : {}),
        now,
      });
      // Only the token goes to stdout, so `TOKEN=$(errtraq token mint ...)` works.
      log(minted);
      warn(`Expires ${new Date((now + ttlSec) * 1000).toISOString()}`);
    }

    /** The flags of `validate`, `bootstrap` and `project rate-limits`, as the CLI accepts them. */
    function commandFlags(rest: string[], allowed: string[]) {
      const flags: Record<string, string> = {};
      for (let i = 0; i < rest.length; i++) {
        const flag = rest[i];
        if (!flag || !allowed.includes(flag) || !rest[i + 1] || flags[flag])
          throw new Failure("Invalid command arguments");
        flags[flag] = rest[++i] ?? "";
      }
      if (!flags["--stack"])
        throw new Failure("Invalid command arguments: --stack is required");
      return flags;
    }

    function unavailable(command: string): void {
      throw new Failure(
        `errtraq ${command} is not available in the browser demo; see ${DOCS_URL}`,
      );
    }

    try {
      const [command, ...rest] = args;
      if (!command) throw new Failure(USAGE);
      if (command === "keys") await keys(rest);
      else if (command === "token") await token(rest);
      else if (command === "validate") {
        const flags = commandFlags(rest, ["--stack"]);
        await requireStack(flags["--stack"] as string);
        log(DEMO_VALIDATION);
      } else if (command === "project" && rest[0] === "rate-limits") {
        const flags = commandFlags(rest.slice(1), [
          "--stack",
          "--org",
          "--project",
          "--issue-events",
          "--new-issues",
        ]);
        await requireStack(flags["--stack"] as string);
        const orgSlug = flags["--org"];
        const projectSlug = flags["--project"];
        if (!orgSlug || !projectSlug)
          throw new Failure("project rate-limits requires --org and --project");
        const change = {
          issueEvents: parseLimit("--issue-events", flags["--issue-events"]),
          newIssues: parseLimit("--new-issues", flags["--new-issues"]),
        };
        const project = await setProjectRateLimits(backend.store, DEMO_STACK, {
          orgSlug,
          projectSlug,
          ...change,
        });
        log(formatProjectLimits(project));
      } else if (command === "bootstrap") {
        const flags = commandFlags(
          rest.filter((a) => a !== "--remote"),
          [
            "--stack",
            "--secret-name",
            "--ingest-url",
            "--org",
            "--project",
            "--issue-events",
            "--new-issues",
          ],
        );
        // The demo project is bootstrapped already; the limits are only validated.
        parseLimit("--issue-events", flags["--issue-events"]);
        parseLimit("--new-issues", flags["--new-issues"]);
        log("Bootstrap complete; the demo project is already bootstrapped.");
        log(`DSN: ${backend.dsn}`);
      } else unavailable(command);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { stdout, stderr: `${stderr}${message}\n`, exitCode: 1 };
    }
    return { stdout, stderr, exitCode: 0 };
  });
}
