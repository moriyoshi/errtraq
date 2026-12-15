#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type PlatformSelection,
  physicalFunctions,
  resolveStack,
  selections,
  stackOrigin,
  stackWarnings,
} from "@moriyoshi/errtraq-core";
import { buildSummary, dsnHost, dsnOrigin } from "./address.js";
import { runArchiveCommand } from "./archive-command.js";
import { archiveBindings, hasEnsureTable } from "./archive-engine.js";
import { resolveOperatorAwsEnvironment } from "./aws-credentials.js";
import { buildStack } from "./build.js";
import { runCloudSqlCommand } from "./cloudsql-retire-command.js";
import { constructStack } from "./construction.js";
import {
  bootstrapAwsStack,
  bootstrapCloudRunStack,
} from "./deployed-bootstrap.js";
import { withDeployedStore } from "./deployed-token.js";
import { writeDevEnvFile } from "./dev-env-file.js";
import { runDynamodbCommand } from "./dynamodb-command.js";
import { resolveOperatorGcpCredentials } from "./gcp-credentials.js";
import { generateInfra, projectRoot, safeDirectory } from "./infra.js";
import {
  formatLegacyTokenReport,
  purgeLegacyTokens,
} from "./legacy-token-purge.js";
import { assertNodeVersion } from "./node-version.js";
import {
  formatProjectLimits,
  limitsFromInput,
  parseLimit,
  setProjectRateLimits,
} from "./project-limits.js";
import { runQueueCommand } from "./queue-command.js";
import {
  formatRemoteBootstrap,
  invokeCloudRunBootstrap,
  invokeRemoteBootstrap,
  invokeWorkersBootstrap,
  invokeWorkersMigrate,
} from "./remote-bootstrap.js";
import { openSigner, SIGNER_USAGE } from "./signer.js";
import {
  fetchToken,
  fetchTokenWithAwsIam,
  fetchTokenWithClientSecret,
  generateKeys,
  generateSecret,
  mintToken,
  publicKeysOf,
  publicKeysOfSigner,
} from "./token.js";
import { locateUiDist } from "./ui-package.js";
import { formatValidation } from "./validation.js";

interface DevPlatform {
  prepare(options?: { dev?: boolean }): Promise<{
    publicKey: string;
    projectId: string;
    dev?: {
      issuer?: string;
      clientId?: string;
      signInUrl?: string;
      issuerDisabled?: string;
      token: string;
      ttlSec: number;
    };
  }>;
  start(): Promise<{
    host: string;
    port: number;
    publicUrl?: string;
    close(): Promise<void>;
  }>;
}
function isDevPlatform(value: unknown): value is DevPlatform {
  return (
    !!value &&
    typeof value === "object" &&
    "prepare" in value &&
    typeof value.prepare === "function" &&
    "start" in value &&
    typeof value.start === "function"
  );
}
const USAGE =
  "Usage: errtraq <dev|validate|build|migrate|bootstrap [--remote]|infra generate|project rate-limits> --stack <file> [--out dir]\n       errtraq dev --stack <file> [--write-env <path>] (writes the DSN, JWT and dev issuer as dotenv, mode 0600)\n       errtraq infra generate --stack <file> [--as root|module] (module: a child module for your own Terraform configuration)\n       errtraq infra generate --stack <file> [--image-digest sha256:<digest>] [--archive-image-digest sha256:<digest>] (Kubernetes stacks: writes Helm values)\n       errtraq keys generate --out <dir>\n       errtraq keys public (--key <private.jwk> | --signer aws-kms:<key ARN> | --signer gcp-kms:<key version name>)\n       errtraq token mint (--key <private.jwk> | --signer aws-kms:<key ARN> | --signer gcp-kms:<key version name>) --stack <file> --org <slug> [--scope <scope>]... [--ttl <duration>] [--subject <name>]\n       errtraq token fetch --token-url <issuer token endpoint> --client-id <id> (--key <private.jwk> | --signer aws-kms:<key ARN> | --signer gcp-kms:<key version name>) [--scope <scope>]...\n       errtraq token fetch --method aws-iam --token-url <issuer token endpoint> [--region <STS region>] [--scope <scope>]...\n       errtraq token fetch --method client-secret --token-url <issuer token endpoint> --client-id <id> --secret-env <NAME> [--scope <scope>]...\n       errtraq token secret generate\n       errtraq token purge-legacy --stack <file> --org <slug> [--execute]\n       errtraq cloudsql retire-user --instance <project:region:instance> --user <name>@<project>.iam --owner <role> --host <host> [--port <n>] [--maintenance-database <name>] [--ca-file <pem> --server-name <name>] [--keep-user] [--execute]\n       errtraq dynamodb backfill-purge-index --stack <file> [--manifests] [--bundles <inventory.json>] [--execute] (DynamoDB stacks; dry run unless --execute)\n       errtraq queue replay-dlq --stack <file> --queue <name> [--max <n>] [--execute] (dry run unless --execute)\n       errtraq archive apply-table-maintenance --stack <file> [--table-bucket-arn <arn>] [--namespace <ns>] [--table <name>] [--compaction] [--execute] (S3 Tables archives; dry run unless --execute)\n       errtraq archive drop-tables --stack <file> [--table-bucket-arn <arn>] [--namespace <ns>] [--execute] (disposable S3 Tables archives, before the destroy; dry run unless --execute)";

/** Load a stack file's default export and resolve it. */
async function loadStack(stackOption: string) {
  const file = await realpath(resolve(stackOption)).catch(() =>
    resolve(stackOption),
  );
  const imported: unknown = await import(pathToFileURL(file).href);
  if (!imported || typeof imported !== "object" || !("default" in imported))
    throw new Error("Stack must export a default configuration");
  if (stackOrigin(imported.default) === "other-core")
    throw new Error(
      "The stack file loads a different copy of @moriyoshi/errtraq-core than the errtraq CLI; install one shared @moriyoshi/errtraq-core (it is a peer dependency of every errtraq package) and avoid duplicate copies in node_modules",
    );
  const stack = resolveStack(imported.default);
  // Findings that do not fail validation (a non-persistent durable KV group) go to stderr.
  for (const warning of stackWarnings(stack))
    console.error(`Warning: ${warning.path}: ${warning.message}`);
  return { file, stack };
}

/** Parse `--flag value` pairs; `repeatable` flags collect every occurrence. */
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

async function keysCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "generate") {
    const flags = parseFlags(rest, ["--out"]);
    const out = flags["--out"]?.[0];
    if (!out) throw new Error("keys generate requires --out <dir>");
    const result = await generateKeys(resolve(out));
    // The private key is never printed, only where it was written.
    console.log(`Private key (keep secret, mode 0600): ${result.privatePath}`);
    console.log(`Public key set (for the issuer's jwks): ${result.publicPath}`);
    console.log(`Key id: ${result.kid}`);
    return;
  }
  if (sub === "public") {
    const flags = parseFlags(rest, ["--key", "--signer"]);
    const key = flags["--key"]?.[0];
    const spec = flags["--signer"]?.[0];
    if (!key === !spec)
      throw new Error(
        `keys public requires --key <private.jwk> or ${SIGNER_USAGE}`,
      );
    // A KMS key prints its public JWK with the thumbprint kid, for `issuers[].jwks`.
    if (spec)
      console.log(publicKeysOfSigner(await openSigner(spec, process.env)));
    else console.log(await publicKeysOf(resolve(key as string)));
    return;
  }
  throw new Error(USAGE);
}

/** Lists (default) or deletes (`--execute`) the inert API-token records from before AUTH-a. */
async function purgeLegacyCommand(args: string[]): Promise<void> {
  const execute = args.includes("--execute");
  const flags = parseFlags(
    args.filter((arg) => arg !== "--execute"),
    ["--stack", "--org"],
  );
  const stackFile = flags["--stack"]?.[0];
  const orgSlug = flags["--org"]?.[0];
  if (!stackFile || !orgSlug)
    throw new Error("token purge-legacy requires --stack and --org");
  const { stack } = await loadStack(stackFile);
  const environment =
    stack.platform.manifest.id === "aws-lambda"
      ? await resolveOperatorAwsEnvironment(process.env, { required: false })
      : process.env;
  await withDeployedStore(stack, environment, async (store) => {
    console.log(
      formatLegacyTokenReport(
        await purgeLegacyTokens(store, { orgSlug, execute }),
      ),
    );
  });
}

/** `errtraq token fetch`: a fresh token from a token issuer; only the token goes to stdout. */
async function fetchTokenCommand(args: string[]): Promise<void> {
  const flags = parseFlags(
    args,
    [
      "--token-url",
      "--client-id",
      "--key",
      "--signer",
      "--scope",
      "--method",
      "--region",
      "--secret-env",
    ],
    ["--scope"],
  );
  const method = flags["--method"]?.[0] ?? "private_key_jwt";
  if (
    method !== "private_key_jwt" &&
    method !== "aws-iam" &&
    method !== "client-secret"
  )
    throw new Error(
      "token fetch --method must be private_key_jwt, aws-iam or client-secret",
    );
  const tokenUrl = flags["--token-url"]?.[0];
  if (method === "client-secret") {
    const clientId = flags["--client-id"]?.[0];
    const secretEnv = flags["--secret-env"]?.[0];
    if (!tokenUrl || !clientId || !secretEnv)
      throw new Error(
        "token fetch --method client-secret requires --token-url, --client-id and --secret-env <NAME>",
      );
    if (flags["--key"] || flags["--signer"] || flags["--region"])
      throw new Error(
        "token fetch --method client-secret takes no --key, --signer or --region",
      );
    const scopes = flags["--scope"]?.flatMap((v) =>
      v.split(/[\s,]+/).filter(Boolean),
    );
    const fetched = await fetchTokenWithClientSecret({
      tokenUrl,
      clientId,
      secretEnv,
      environment: process.env,
      ...(scopes ? { scopes } : {}),
    });
    console.log(fetched.token);
    console.error(`Expires ${fetched.expiresAt}`);
    return;
  }
  if (flags["--secret-env"])
    throw new Error("--secret-env is only for --method client-secret");
  if (method === "aws-iam") {
    if (!tokenUrl) throw new Error("token fetch requires --token-url");
    if (flags["--client-id"] || flags["--key"] || flags["--signer"])
      throw new Error(
        "token fetch --method aws-iam takes no --client-id, --key or --signer: the issuer maps the IAM role to a client",
      );
    const scopes = flags["--scope"]?.flatMap((v) =>
      v.split(/[\s,]+/).filter(Boolean),
    );
    const region = flags["--region"]?.[0];
    // The SDK chain finds the workload's or operator's credentials (env, container, instance, SSO, ...).
    const environment = await resolveOperatorAwsEnvironment(process.env, {
      required: true,
    });
    const fetched = await fetchTokenWithAwsIam({
      tokenUrl,
      environment,
      ...(region ? { region } : {}),
      ...(scopes ? { scopes } : {}),
    });
    console.log(fetched.token);
    console.error(`Expires ${fetched.expiresAt}`);
    return;
  }
  if (flags["--region"])
    throw new Error("--region is only for --method aws-iam");
  const clientId = flags["--client-id"]?.[0];
  const key = flags["--key"]?.[0];
  const spec = flags["--signer"]?.[0];
  if (!tokenUrl || !clientId)
    throw new Error("token fetch requires --token-url and --client-id");
  if (!key === !spec)
    throw new Error(
      `token fetch requires --key <private.jwk> or ${SIGNER_USAGE}`,
    );
  const scopes = flags["--scope"]?.flatMap((v) =>
    v.split(/[\s,]+/).filter(Boolean),
  );
  const fetched = await fetchToken({
    tokenUrl,
    clientId,
    ...(scopes ? { scopes } : {}),
    ...(spec
      ? { signer: await openSigner(spec, process.env) }
      : { keyFile: resolve(key as string) }),
  });
  // Only the token goes to stdout, so `export SENTRY_AUTH_TOKEN=$(errtraq token fetch ...)` works.
  console.log(fetched.token);
  console.error(`Expires ${fetched.expiresAt}`);
}

async function tokenCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "purge-legacy") return purgeLegacyCommand(rest);
  if (sub === "fetch") return fetchTokenCommand(rest);
  if (sub === "secret" && rest[0] === "generate" && rest.length === 1) {
    const { secret, secretHash } = await generateSecret();
    // The one time the secret is shown; only the hash goes to the stack config.
    console.log(
      `Secret (give it to the client, shown once, never commit it): ${secret}`,
    );
    console.log(
      `Config (tokenIssuer.clients[].auth): { method: "client_secret", secretHash: "${secretHash}" }`,
    );
    console.error(
      "client_secret is the weakest method: prefer private_key_jwt. Serve the issuer over TLS only.",
    );
    return;
  }
  if (sub !== "mint") throw new Error(USAGE);
  const flags = parseFlags(
    rest,
    ["--key", "--signer", "--stack", "--org", "--scope", "--ttl", "--subject"],
    ["--scope"],
  );
  const key = flags["--key"]?.[0];
  const spec = flags["--signer"]?.[0];
  const stackFile = flags["--stack"]?.[0];
  const org = flags["--org"]?.[0];
  if (!stackFile || !org)
    throw new Error("token mint requires --stack and --org");
  if (!key === !spec)
    throw new Error(
      `token mint requires --key <private.jwk> or ${SIGNER_USAGE}`,
    );
  const { stack } = await loadStack(stackFile);
  const minted = await mintToken({
    ...(spec
      ? { signer: await openSigner(spec, process.env) }
      : { keyFile: resolve(key as string) }),
    stack,
    org,
    ...(flags["--scope"]
      ? {
          scopes: flags["--scope"].flatMap((v) =>
            v.split(/[\s,]+/).filter(Boolean),
          ),
        }
      : {}),
    ...(flags["--ttl"] ? { ttl: flags["--ttl"][0] as string } : {}),
    ...(flags["--subject"] ? { subject: flags["--subject"][0] as string } : {}),
  });
  // Only the token goes to stdout, so `TOKEN=$(errtraq token mint ...)` works.
  console.log(minted.token);
  console.error(`Expires ${minted.expiresAt}`);
  if (minted.warning) console.error(`Warning: ${minted.warning}`);
}

let scrubRoot: string | undefined;
export async function main(args: string[]): Promise<void> {
  assertNodeVersion(process.versions.node);
  const [command, ...initial] = args;
  if (command === "keys") return keysCommand(initial);
  if (command === "token") return tokenCommand(initial);
  if (command === "cloudsql") {
    const { output, ok } = await runCloudSqlCommand(initial, process.env);
    console.log(output);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === "archive") {
    const { output, ok } = await runArchiveCommand(initial, process.env, {
      loadStack,
    });
    console.log(output);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === "dynamodb") {
    const { output, ok } = await runDynamodbCommand(initial, process.env, {
      loadStack,
    });
    console.log(output);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === "queue") {
    const { output, ok } = await runQueueCommand(initial, process.env, {
      loadStack,
    });
    console.log(output);
    if (!ok) process.exitCode = 1;
    return;
  }
  const infra = command === "infra" && initial[0] === "generate";
  const projectLimits = command === "project" && initial[0] === "rate-limits";
  const rest = infra || projectLimits ? initial.slice(1) : initial;
  if (
    !infra &&
    !projectLimits &&
    !["dev", "validate", "build", "bootstrap", "migrate"].includes(
      command ?? "",
    )
  )
    throw new Error(USAGE);
  const options: Record<string, string> = {};
  let allowMissing = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--remote" && command === "bootstrap") {
      options[flag] = "true";
      continue;
    }
    if (flag === "--allow-missing-artifacts" && infra) {
      allowMissing = true;
      continue;
    }
    if (
      !flag ||
      ![
        "--stack",
        "--out",
        "--build-dir",
        ...(command === "build" || infra ? ["--root"] : []),
        ...(command === "dev" ? ["--write-env"] : []),
        ...(infra
          ? [
              "--as",
              "--module-source",
              "--module-base",
              "--image-digest",
              "--archive-image-digest",
            ]
          : []),
        ...(command === "bootstrap"
          ? [
              "--secret-name",
              "--ingest-url",
              "--org",
              "--project",
              "--issue-events",
              "--new-issues",
              "--function-name",
              "--service-url",
            ]
          : projectLimits
            ? ["--org", "--project", "--issue-events", "--new-issues"]
            : command === "migrate"
              ? ["--service-url"]
              : []),
      ].includes(flag) ||
      !rest[i + 1] ||
      options[flag]
    )
      throw new Error("Invalid command arguments");
    options[flag] = rest[++i] ?? "";
  }
  if (
    !options["--stack"] ||
    (options["--out"] && !(infra || command === "build")) ||
    (options["--build-dir"] && !infra)
  )
    throw new Error("Invalid command arguments: --stack is required");
  const moduleSource = options["--module-source"];
  if (
    moduleSource !== undefined &&
    !["relative", "vendor", "remote"].includes(moduleSource)
  )
    throw new Error("--module-source must be relative, vendor or remote");
  const layout = options["--as"];
  if (layout !== undefined && layout !== "root" && layout !== "module")
    throw new Error("--as must be root or module");
  const { file, stack } = await loadStack(options["--stack"]);
  /** Operator-side AWS credentials and region (profile, SSO, ...) for the commands that sign. */
  const operatorEnvironment = (target: typeof stack, required = false) =>
    target.platform.manifest.id === "aws-lambda"
      ? resolveOperatorAwsEnvironment(process.env, { required })
      : Promise.resolve(process.env);
  if (projectLimits) {
    const orgSlug = options["--org"];
    const projectSlug = options["--project"];
    if (!orgSlug || !projectSlug)
      throw new Error("project rate-limits requires --org and --project");
    const change = {
      issueEvents: parseLimit("--issue-events", options["--issue-events"]),
      newIssues: parseLimit("--new-issues", options["--new-issues"]),
    };
    await withDeployedStore(
      stack,
      await operatorEnvironment(stack),
      async (store) => {
        const project = await setProjectRateLimits(store, stack, {
          orgSlug,
          projectSlug,
          ...change,
        });
        console.log(formatProjectLimits(project));
      },
    );
    return;
  }
  if (command === "bootstrap") {
    const remote = options["--remote"] === "true";
    const urlStack = ["cloud-run", "cloudflare"].includes(
      stack.platform.manifest.id,
    );
    if (stack.platform.manifest.id === "cloudflare" && !remote)
      throw new Error(
        "A Cloudflare stack is bootstrapped through its bootstrap Worker: use --remote with --service-url (the bootstrap_url output) and set ERRTRAQ_BOOTSTRAP_TOKEN",
      );
    if (
      !options["--ingest-url"] ||
      !options["--org"] ||
      !options["--project"] ||
      (remote ? !!options["--secret-name"] : !options["--secret-name"]) ||
      (!remote && options["--function-name"]) ||
      (options["--service-url"] !== undefined && !(remote && urlStack)) ||
      (remote &&
        urlStack &&
        (!options["--service-url"] || options["--function-name"]))
    )
      throw new Error(
        remote
          ? "Remote bootstrap requires --ingest-url, --org and --project (the secret name is fixed by the deployment); a Cloud Run or Cloudflare stack also needs --service-url (the bootstrap_url output)"
          : "Bootstrap requires --secret-name, --ingest-url, --org and --project",
      );
    const issueEvents = parseLimit("--issue-events", options["--issue-events"]);
    const newIssues = parseLimit("--new-issues", options["--new-issues"]);
    if (issueEvents === "none" || newIssues === "none")
      throw new Error(
        "Bootstrap sets limits only; use project rate-limits to clear them",
      );
    const bootstrapLimits = limitsFromInput({ issueEvents, newIssues }).set;
    if (remote && stack.platform.manifest.id === "cloudflare") {
      const { response: result, dsn } = await invokeWorkersBootstrap(
        stack,
        process.env,
        {
          orgSlug: options["--org"],
          projectSlug: options["--project"],
          ingestUrl: options["--ingest-url"],
          rateLimits: bootstrapLimits,
          serviceUrl: options["--service-url"] ?? "",
        },
      );
      if (!result.ok)
        throw new Error(
          `Bootstrap failed (${result.error.code}): ${result.error.message}`,
        );
      console.log(formatRemoteBootstrap(result, "the Worker response"));
      if (dsn) console.log(`DSN: ${dsn}`);
      return;
    }
    if (remote && stack.platform.manifest.id === "cloud-run") {
      const result = await invokeCloudRunBootstrap(
        stack,
        await resolveOperatorGcpCredentials(process.env),
        {
          orgSlug: options["--org"],
          projectSlug: options["--project"],
          ingestUrl: options["--ingest-url"],
          rateLimits: bootstrapLimits,
          serviceUrl: options["--service-url"] ?? "",
        },
      );
      if (!result.ok)
        throw new Error(
          `Bootstrap failed (${result.error.code}): ${result.error.message}`,
        );
      console.log(formatRemoteBootstrap(result, "Secret Manager"));
      return;
    }
    if (remote) {
      const result = await invokeRemoteBootstrap(
        stack,
        await operatorEnvironment(stack, true),
        {
          orgSlug: options["--org"],
          projectSlug: options["--project"],
          ingestUrl: options["--ingest-url"],
          rateLimits: bootstrapLimits,
          functionName: options["--function-name"],
        },
      );
      if (!result.ok)
        throw new Error(
          `Bootstrap failed (${result.error.code}): ${result.error.message}`,
        );
      console.log(formatRemoteBootstrap(result));
      return;
    }
    if (stack.platform.manifest.id === "cloud-run") {
      const secret = await bootstrapCloudRunStack(stack, process.env, {
        secretName: options["--secret-name"],
        ingestUrl: options["--ingest-url"],
        orgSlug: options["--org"],
        projectSlug: options["--project"],
        rateLimits: bootstrapLimits,
      });
      console.log(
        `Bootstrap complete; read the DSN from Secret Manager: ${secret}`,
      );
      return;
    }
    const arn = await bootstrapAwsStack(
      stack,
      await operatorEnvironment(stack),
      {
        secretName: options["--secret-name"],
        ingestUrl: options["--ingest-url"],
        orgSlug: options["--org"],
        projectSlug: options["--project"],
        rateLimits: bootstrapLimits,
      },
    );
    console.log(
      `Bootstrap complete; read the DSN from Secrets Manager: ${arn}`,
    );
    return;
  }
  if (command === "validate") {
    console.log(formatValidation(stack));
    return;
  }
  if (command === "build" || infra) {
    const repo = await projectRoot(file, { root: options["--root"] });
    scrubRoot = repo;
    const defaultBuild = resolve(repo, "dist", stack.name);
    if (command === "build") {
      const directory = await safeDirectory(
        repo,
        resolve(options["--out"] ?? defaultBuild),
      );
      const manifest = await buildStack(stack, repo, directory, file);
      console.log(
        buildSummary(
          stack.name,
          relative(repo, directory),
          manifest.platform,
          Object.keys(manifest.artifacts).length,
        ),
      );
    } else
      console.log(
        await generateInfra(
          stack,
          repo,
          resolve(
            options["--out"] ?? resolve(repo, "infra/generated", stack.name),
          ),
          resolve(options["--build-dir"] ?? defaultBuild),
          allowMissing,
          {
            moduleSource: moduleSource as "relative" | "vendor" | "remote",
            moduleBase: options["--module-base"],
            ...(layout !== undefined ? { layout } : {}),
            ...(options["--image-digest"] !== undefined
              ? { imageDigest: options["--image-digest"] }
              : {}),
            ...(options["--archive-image-digest"] !== undefined
              ? { archiveImageDigest: options["--archive-image-digest"] }
              : {}),
          },
        ),
      );
    return;
  }
  if (command === "migrate" && stack.platform.manifest.id === "cloudflare") {
    // D1 is reachable only from inside Cloudflare: the bootstrap Worker migrates the store and
    // the KV (its schema is created by `kv.migrate()`) behind the operator's bearer token.
    if (!options["--service-url"])
      throw new Error(
        "A Cloudflare stack is migrated through its bootstrap Worker: pass --service-url (the bootstrap_url output) and set ERRTRAQ_BOOTSTRAP_TOKEN",
      );
    await invokeWorkersMigrate(stack, process.env, options["--service-url"]);
    console.log("Active store and KV migrated");
    return;
  }
  if (options["--service-url"] !== undefined && command === "migrate")
    throw new Error("--service-url is only valid for a Cloudflare stack");
  const platformSelection = [...selections(stack)].find(
    ([path, selection]) =>
      !path.includes(".") && selection.manifest.kind === "platform",
  )?.[1];
  if (!platformSelection) throw new Error("Missing platform adapter");
  const functions = physicalFunctions(
    platformSelection.config,
    (platformSelection as PlatformSelection).manifest.compute,
  );
  if (functions.length !== 1)
    throw new Error("The dev command requires one physical function");
  // `errtraq dev` serves the web UI: the stack's ui.directory, else the installed package (when
  // there is one). `ERRTRAQ_UI_DIR` set by the caller wins.
  let devUi: string | undefined;
  if (command === "dev" && !process.env.ERRTRAQ_UI_DIR) {
    const directory = (
      platformSelection.config as { ui?: { directory?: string } }
    ).ui?.directory;
    try {
      devUi = directory
        ? resolve(dirname(file), directory)
        : locateUiDist(dirname(file));
    } catch {
      console.log(
        "Note: no web UI to serve (pnpm add -D @moriyoshi/errtraq-ui to have errtraq dev serve it).",
      );
    }
  }
  const created = await constructStack(
    stack,
    functions[0]?.roles ?? [],
    devUi ? { ...process.env, ERRTRAQ_UI_DIR: devUi } : process.env,
    undefined,
    archiveBindings,
  );
  if (command === "migrate") {
    try {
      if (platformSelection.manifest.id !== "standalone")
        throw new Error("migrate supports standalone stacks only");
      const instance = (kind: string) =>
        [...selections(stack)]
          .filter(([path]) => !path.includes("."))
          .map(([path, selection]) => [path, selection] as const)
          .find(([, selection]) => selection.manifest.kind === kind)?.[0];
      const storePath = instance("store");
      const store = storePath ? created.instances.get(storePath) : undefined;
      if (
        !store ||
        typeof store !== "object" ||
        !("migrate" in store) ||
        typeof store.migrate !== "function"
      )
        throw new Error("The store adapter has no migrate");
      await store.migrate();
      console.log("Active store migrated");
      const archivePath = instance("archive");
      if (archivePath) {
        const archive = created.instances.get(archivePath);
        if (!hasEnsureTable(archive))
          throw new Error("The archive adapter cannot create its table");
        const { created: made } = await archive.ensureTable();
        console.log(
          made ? "Archive table created" : "Archive table already exists",
        );
      }
    } finally {
      await created.close();
    }
    return;
  }
  let failed = false;
  try {
    if (!isDevPlatform(created.platform))
      throw new Error("Platform does not support local development");
    const platform = created.platform;
    const project = await platform.prepare({ dev: true });
    const server = await platform.start();
    const urlHost = dsnHost(server.host);
    const destination = dsnOrigin(server.host, server.port, server.publicUrl);
    if (destination.fallback)
      console.log(
        "Note: DSN uses localhost; use your public host for remote clients.",
      );
    const dsn = new URL(destination.origin);
    dsn.username = project.publicKey;
    dsn.pathname = `/${project.projectId}`;
    console.log(`DSN: ${dsn.toString()}`);
    if (project.dev) {
      console.log(`JWT: ${project.dev.token}`);
      console.log(
        `Note: that JWT is errtraq-signed, valid ${project.dev.ttlSec / 3600} hours, for sentry-cli and scripts (SENTRY_AUTH_TOKEN).`,
      );
      if (project.dev.signInUrl)
        console.log(
          `Sign-in: ${project.dev.signInUrl} (development issuer ${project.dev.issuer}, client ${project.dev.clientId})`,
        );
      else
        console.log(
          `Note: no development sign-in issuer (${project.dev.issuerDisabled}); use the JWT above.`,
        );
    }
    console.log(`Listening: http://${urlHost}:${server.port}`);
    if (options["--write-env"]) {
      await writeDevEnvFile(resolve(options["--write-env"]), {
        dsn: dsn.toString(),
        apiOrigin: `http://${urlHost}:${server.port}`,
        ...(project.dev
          ? {
              token: project.dev.token,
              ...(project.dev.signInUrl
                ? { issuer: project.dev.issuer, clientId: project.dev.clientId }
                : {}),
            }
          : {}),
      });
      console.log(`Env file: ${options["--write-env"]}`);
    }
    await new Promise<void>((done) => {
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        void server.close().then(done, (error) => {
          console.error(String(error));
          process.exitCode = 1;
          done();
        });
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  } catch (error) {
    failed = true;
    try {
      await created.close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Operation and cleanup failed",
      );
    }
    throw error;
  } finally {
    if (!failed) await created.close();
  }
}
function stackArgument(): string | undefined {
  const index = process.argv.indexOf("--stack");
  return index >= 0 ? process.argv[index + 1] : undefined;
}
main(process.argv.slice(2)).catch(async (error) => {
  const stackFile = stackArgument();
  const repo =
    scrubRoot ??
    (stackFile
      ? await projectRoot(stackFile).catch(() => undefined)
      : undefined);
  let message = error instanceof Error ? error.message : String(error);
  if (repo)
    message = message.replaceAll(`${repo}${sep}`, "").replaceAll(repo, ".");
  const home = homedir();
  if (home.length > 1) message = message.replaceAll(home, "~");
  console.error(message);
  process.exitCode = 1;
});
