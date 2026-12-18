import { execFile } from "node:child_process";
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createClock,
  createHttp,
  createReporter,
  parseFlags,
  poll,
} from "../gcp-verify/lib.mjs";
import { createAws, resolveCredentials } from "./aws.mjs";

export { parseFlags };

/**
 * Shared plumbing of the operator-run AWS probes (`scripts/aws-verify/`): configuration from flags
 * and the environment, an output scrubber, the deployment facts read from the generated
 * Terraform (`--tf-dir`), tokens minted by the errtraq CLI (or forged, for the negative auth
 * checks), and the PASS / FAIL / SKIP reporter and clock shared with `scripts/gcp-verify`. Nothing
 * environment specific is written down in the repository and nothing secret is ever printed.
 */

const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** The run configuration. Required flags have no default anywhere. */
export function loadConfig(flags, env = {}) {
  const pick = (flag, variable, fallback) => {
    const value =
      flags[flag] ?? (variable ? env[variable] : undefined) ?? fallback;
    return value === true ? undefined : value;
  };
  const need = (name, value, hint) => {
    if (!value) throw new Error(`Set --${name}${hint ? ` (${hint})` : ""}`);
    return value;
  };
  const region = pick("region", "AWS_REGION", env.AWS_DEFAULT_REGION);
  if (!region || !REGION.test(region))
    throw new Error(
      "Set --region (for example a region name such as eu-west-1)",
    );
  const org = need("org", pick("org"), "the organization slug");
  const projectSlug = need("project", pick("project"), "the project slug");
  if (!SLUG.test(org) || !SLUG.test(projectSlug))
    throw new Error("--org and --project must be slugs");
  return {
    stackFile: need("stack", pick("stack"), "the stack file"),
    tfDir: need("tf-dir", pick("tf-dir"), "infra/generated/<name>"),
    keyFile: need(
      "key",
      pick("key"),
      "the private JWK from `errtraq keys generate`",
    ),
    org,
    projectSlug,
    region,
    profile: pick("profile", "AWS_PROFILE"),
    secretName: pick("secret-name"),
    issuer: pick("issuer"),
    apiUrl: pick("api-url"),
    ingestUrl: pick("ingest-url"),
    cli: pick("cli", undefined, "packages/cli/dist/bin.js"),
    since: pick("since"),
    runId: pick("run-id") ?? randomBytes(3).toString("hex"),
    flags,
  };
}

/** Replaces everything that identifies the environment with placeholders. Probes print scrubbed text only. */
export function createScrubber(config) {
  const literals = new Map();
  const add = (value, placeholder) => {
    if (typeof value === "string" && value.length >= 3)
      literals.set(value, placeholder);
  };
  add(config.profile, "<profile>");
  return {
    /** Register a value (a JWT, a DSN key, an account id) that must never be printed. */
    addSecret(value, placeholder = "<secret>") {
      add(value, placeholder);
    },
    scrub(text) {
      let out = String(text);
      for (const [value, placeholder] of [...literals].sort(
        (a, b) => b[0].length - a[0].length,
      ))
        out = out.split(value).join(placeholder);
      out = out.replace(/https?:\/\/[^\s"'<>)\]]+/g, "<url>");
      out = out.replace(
        /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
        "<token>",
      );
      out = out.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "<access-key>");
      out = out.replace(/\barn:aws[a-z-]*:[^\s"',]+/g, "<arn>");
      out = out.replace(/\b\d{12}\b/g, "<account>");
      out = out.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>");
      out = out.replace(
        /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
        "<email>",
      );
      return out;
    },
  };
}

const b64url = (value) => Buffer.from(value).toString("base64url");

/**
 * A hand-signed ES256 JWT shaped like `errtraq token mint`'s (`packages/core/src/errtraq-jwt.ts`),
 * for the negative auth checks the CLI refuses to mint (an expired token, a foreign issuer, another
 * key). `claims` overrides the defaults; `privateJwk` signs (its `kid` goes in the header unless
 * `kid` is given).
 */
export function forgeToken({ privateJwk, claims = {}, kid, now = Date.now() }) {
  const at = Math.floor(now / 1000);
  const head = b64url(
    JSON.stringify({ alg: "ES256", typ: "JWT", kid: kid ?? privateJwk.kid }),
  );
  const body = b64url(
    JSON.stringify({
      aud: "errtraq",
      sub: "aws-verify",
      iat: at,
      exp: at + 3600,
      jti: randomBytes(8).toString("hex"),
      ...claims,
    }),
  );
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), {
    key: createPrivateKey({ key: privateJwk, format: "jwk" }),
    dsaEncoding: "ieee-p1363",
  });
  return `${head}.${body}.${signature.toString("base64url")}`;
}

/** A throwaway ES256 private JWK (never written anywhere): for a token signed by a key the deployment does not know. */
export function throwawayJwk() {
  return generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
    format: "jwk",
  });
}

const execute = (command, args) =>
  new Promise((done, fail) => {
    execFile(
      command,
      args,
      { timeout: 120_000, maxBuffer: 1 << 20 },
      (error, stdout) =>
        error ? fail(new Error("The command failed")) : done(String(stdout)),
    );
  });

/**
 * What the generated Terraform says about the deployment: the stack name, the functions (id,
 * roles, attached policy references), the physical queues, and the outputs recorded in a local
 * state file (`api_url`, `ingest_url`). Read from `--tf-dir` only; nothing is applied or queried.
 */
export async function loadDeployment(tfDir, read = (p) => readFile(p, "utf8")) {
  const dir = resolve(tfDir);
  let main;
  try {
    main = JSON.parse(await read(resolve(dir, "main.tf.json")));
  } catch {
    throw new Error(
      "Cannot read main.tf.json in --tf-dir (run `errtraq infra generate`)",
    );
  }
  const platform = main.module?.platform;
  if (!platform?.name || !platform.functions)
    throw new Error("main.tf.json has no platform module with functions");
  let outputs = {};
  try {
    const state = JSON.parse(await read(resolve(dir, "terraform.tfstate")));
    outputs = Object.fromEntries(
      Object.entries(state.outputs ?? {}).map(([name, item]) => [
        name,
        item?.value,
      ]),
    );
  } catch {
    // A remote state: the URLs come from --api-url and --ingest-url.
  }
  return {
    name: platform.name,
    functions: Object.entries(platform.functions).map(([id, fn]) => ({
      id,
      roles: fn.roles ?? [],
      http: fn.http ?? [],
    })),
    // `{ <physical key>: { fifo } }`; the queue is named `<stack>-<key>[.fifo]` (infra/modules/aws/sqs).
    physicalQueues: Object.fromEntries(
      Object.entries(main.module?.queue?.physical_queues ?? {}).map(
        ([key, queue]) => [key, { fifo: queue?.fifo === true }],
      ),
    ),
    outputs,
  };
}

/** Everything a probe needs. `deps` injects fetch, AWS fetch, clock, token minting, key reading and print for offline tests. */
export async function createContext(config, deps = {}) {
  const scrubber = createScrubber(config);
  const print = deps.print ?? console.log;
  const report = createReporter({ print, scrub: scrubber.scrub });
  const env = deps.env ?? {};
  const clock = createClock(deps.clock);
  const rawHttp = createHttp({
    fetch: deps.fetch,
    auth: {},
    scrub: scrubber.scrub,
    timeoutMs: deps.timeoutMs,
  });
  const ctx = {
    config,
    flags: config.flags,
    env,
    clock,
    report,
    scrub: scrubber.scrub,
    addSecret: scrubber.addSecret,
    deps,
    cache: new Map(),
    /** HTTP to the deployed endpoints; no Authorization header unless `token` is given. */
    http: (method, url, options = {}) =>
      rawHttp(method, url, { token: "none", ...options }),
    poll: (label, fn, options) => poll(clock, label, fn, options),
  };
  const once = async (key, make) => {
    if (!ctx.cache.has(key)) ctx.cache.set(key, await make());
    return ctx.cache.get(key);
  };
  ctx.deployment = () =>
    once("deployment", () => (deps.deployment ?? loadDeployment)(config.tfDir));
  ctx.aws = () =>
    once("aws", async () => {
      const credentials = await resolveCredentials({
        env,
        profile: config.profile,
        ...(deps.runCommand ? { run: deps.runCommand } : {}),
      });
      scrubber.addSecret(credentials.secretAccessKey, "<aws-secret>");
      if (credentials.sessionToken)
        scrubber.addSecret(credentials.sessionToken, "<aws-session>");
      return createAws({
        credentials,
        region: config.region,
        // Live runs back off on throttling (the IAM simulator throttles a full matrix at once).
        ...(deps.awsFetch ? { fetch: deps.awsFetch } : { retries: 6 }),
      });
    });
  ctx.stackName = async () => (await ctx.deployment()).name;
  /** The bootstrap secret's name: `--secret-name`, else the docs' convention `errtraq/bootstrap/<stack name>`. */
  ctx.secretName = async () =>
    config.secretName ?? `errtraq/bootstrap/${await ctx.stackName()}`;
  ctx.issuer = async () => config.issuer ?? `errtraq:${await ctx.stackName()}`;
  /** Base URL of the `api` or `ingest` function, no trailing slash. */
  ctx.url = async (which) => {
    const deployment = await ctx.deployment();
    const url =
      (which === "api" ? config.apiUrl : config.ingestUrl) ??
      deployment.outputs[`${which}_url`];
    if (typeof url !== "string" || !url)
      throw new Error(
        `No ${which} URL: it is not in the Terraform state outputs; pass --${which}-url`,
      );
    return url.replace(/\/$/, "");
  };
  ctx.readKey = () =>
    once("key", async () =>
      deps.readKey
        ? deps.readKey()
        : JSON.parse(await readFile(resolve(config.keyFile), "utf8")),
    );
  /**
   * A valid token from `errtraq token mint` (the CLI signs with the operator's key file). The
   * token is registered for scrubbing and lives in memory only.
   */
  ctx.mint = async ({
    scopes = ["event:read", "event:write"],
    ttl = "10m",
    org,
  } = {}) => {
    const token = await (deps.mintToken ?? mintWithCli)(ctx, {
      scopes,
      ttl,
      org: org ?? config.org,
    });
    scrubber.addSecret(token, "<jwt>");
    return token;
  };
  /** A hand-signed token (see `forgeToken`); `key` is `"operator"` or `"foreign"`. */
  ctx.forge = async ({ claims = {}, key = "operator", now } = {}) => {
    const operator = await ctx.readKey();
    const token = forgeToken({
      privateJwk: key === "foreign" ? throwawayJwk() : operator,
      kid: operator.kid,
      claims: {
        iss: await ctx.issuer(),
        org: config.org,
        scope: "event:read",
        ...claims,
      },
      ...(now === undefined ? {} : { now }),
    });
    scrubber.addSecret(token, "<jwt>");
    return token;
  };
  return ctx;
}

/** `node <cli> token mint ...`; stdout is the token and nothing else. */
async function mintWithCli(ctx, { scopes, ttl, org }) {
  const { config, deps } = ctx;
  const args = [
    resolve(config.cli),
    "token",
    "mint",
    "--key",
    resolve(config.keyFile),
    "--stack",
    resolve(config.stackFile),
    "--org",
    org,
    ...scopes.flatMap((scope) => ["--scope", scope]),
    "--ttl",
    ttl,
    "--subject",
    `aws-verify-${config.runId}`,
  ];
  const out = (
    await (deps.runCommand ?? execute)(process.execPath, args)
  ).trim();
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(out))
    throw new Error("`errtraq token mint` did not print a token");
  return out;
}

/** Run one probe, converting a thrown error into a scrubbed FAIL so the other probes still run. */
export async function runProbe(probe, ctx) {
  ctx.report.info(`probe ${probe.name}`, probe.description);
  try {
    await probe.run(ctx);
  } catch (error) {
    ctx.report.fail(
      `${probe.name}: aborted`,
      error instanceof Error ? error.message : "error",
    );
  }
}

/** Runs `probes` over a fresh context, prints the totals and returns the exit code (0 when nothing failed). */
export async function main(
  probes,
  argv = process.argv.slice(2),
  env = process.env,
  deps = {},
) {
  const { flags } = parseFlags(argv);
  const config = loadConfig(flags, env);
  const ctx = await createContext(config, { env, ...deps });
  for (const probe of probes) await runProbe(probe, ctx);
  const summary = ctx.report.summary();
  ctx.report.info(
    "summary",
    `${summary.pass} passed, ${summary.fail} failed, ${summary.skip} skipped`,
  );
  return summary.fail === 0 ? 0 : 1;
}

export const ok = (response) => response.status >= 200 && response.status < 300;
