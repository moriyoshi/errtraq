import { constants } from "node:fs";
import { mkdir, open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  API_SCOPES,
  DEFAULT_API_SCOPES,
  DEFAULT_TOKEN_TTL_SEC,
  ERRTRAQ_DEFAULT_AUDIENCE,
  ERRTRAQ_ISSUER_PREFIX,
  ERRTRAQ_MAX_LIFETIME_SEC,
  generateClientSecret,
  generateErrtraqKeyPair,
  type IssuerSettings,
  mintErrtraqJwt,
  type PublicKeyTokenSigner,
  parseErrtraqPrivateJwk,
  publicJwksOf,
  type StackConfig,
  type TokenSigner,
} from "@moriyoshi/errtraq-core";
import {
  type AssertionSigner,
  fetchErrtraqToken,
} from "@moriyoshi/errtraq-token-client";
import {
  type AwsCredentialsSource,
  awsCredentialsFromEnv,
  awsRegionFromEnv,
  fetchErrtraqTokenWithAwsIam,
} from "@moriyoshi/errtraq-token-client/aws-iam";

/** File names `errtraq keys generate` writes inside `--out`. */
export const PRIVATE_KEY_FILE = "errtraq-private.jwk";
export const PUBLIC_KEYS_FILE = "errtraq-public.jwks.json";

/** Write a new file (never over an existing one) with the given mode. */
async function writeNew(
  path: string,
  content: string,
  mode: number,
): Promise<void> {
  const file = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    mode,
  );
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

/**
 * `errtraq keys generate --out <dir>`: an ES256 key pair. The private JWK goes to a 0600 file and
 * is never printed; the public JWKS goes to its own file, which is what the `errtraq` issuer's
 * `jwks` takes. Refuses to overwrite either file. Returns the paths and the key id only.
 */
export async function generateKeys(directory: string): Promise<{
  privatePath: string;
  publicPath: string;
  kid: string;
}> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const privatePath = join(directory, PRIVATE_KEY_FILE);
  const publicPath = join(directory, PUBLIC_KEYS_FILE);
  const { privateJwk, publicJwks } = await generateErrtraqKeyPair();
  try {
    await writeNew(privatePath, `${JSON.stringify(privateJwk)}\n`, 0o600);
    await writeNew(
      publicPath,
      `${JSON.stringify(publicJwks, null, 2)}\n`,
      0o644,
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new Error(
        `Refusing to overwrite an existing key file in ${directory}; choose another --out directory`,
      );
    throw error;
  }
  return { privatePath, publicPath, kid: privateJwk.kid };
}

/** `30m`, `12h`, `7d`, or plain seconds. */
export function parseDuration(value: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value);
  if (!match)
    throw new Error(`Invalid duration "${value}" (examples: 90m, 1h, 7d)`);
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[
    match[2] ?? ""
  ] as number;
  return Number(match[1]) * unit;
}

/** The `errtraq` preset issuer of a stack, if its platform configures one. */
function errtraqIssuerOf(stack: StackConfig): IssuerSettings | undefined {
  const config = stack.platform.config as { issuers?: unknown };
  if (!Array.isArray(config.issuers)) return undefined;
  return config.issuers.find(
    (item): item is IssuerSettings =>
      !!item &&
      typeof item === "object" &&
      (item as IssuerSettings).preset === "errtraq",
  );
}

export type MintOptions = MintTokenOptions &
  (
    | { keyFile: string; signer?: never }
    // A KMS signer: the private key never reaches this machine.
    | { signer: TokenSigner; keyFile?: never }
  );
interface MintTokenOptions {
  stack: StackConfig;
  org: string;
  scopes?: string[];
  ttl?: string;
  subject?: string;
  now?: number;
}
/**
 * `errtraq token mint`: a JWT for the stack's `errtraq` issuer. The issuer string is the
 * configured one or `errtraq:<stack name>`, and the audience is the issuer's (default
 * `errtraq`). A key file must not be readable by others; a signer (KMS) needs no file.
 */
export async function mintToken(options: MintOptions): Promise<{
  token: string;
  expiresAt: string;
  warning?: string;
}> {
  let privateJwk: ReturnType<typeof parseErrtraqPrivateJwk> | undefined;
  if (options.keyFile !== undefined) {
    if (((await stat(options.keyFile)).mode & 0o077) !== 0)
      throw new Error(
        `${options.keyFile} is readable by other users; run chmod 600 on it`,
      );
    privateJwk = parseErrtraqPrivateJwk(
      JSON.parse(await readFile(options.keyFile, "utf8")),
    );
  }
  const configured = errtraqIssuerOf(options.stack);
  // A value that is a config reference (not yet resolved) falls back to the default.
  const text = (value: unknown) =>
    typeof value === "string" ? value : undefined;
  const issuer =
    text(configured?.issuer) ?? `${ERRTRAQ_ISSUER_PREFIX}${options.stack.name}`;
  const scopes = options.scopes ?? [...DEFAULT_API_SCOPES];
  for (const scope of scopes)
    if (!(API_SCOPES as readonly string[]).includes(scope))
      throw new Error(
        `Unknown scope ${scope}; use one of ${API_SCOPES.join(", ")}`,
      );
  const ttlSec = options.ttl
    ? parseDuration(options.ttl)
    : DEFAULT_TOKEN_TTL_SEC;
  const cap =
    typeof configured?.maxLifetimeSec === "number"
      ? configured.maxLifetimeSec
      : 24 * 3600;
  if (ttlSec < 60) throw new Error("The lifetime must be at least 60 seconds");
  if (ttlSec > cap)
    throw new Error(
      `A ${ttlSec} second lifetime exceeds the issuer's maxLifetimeSec of ${cap}; raise maxLifetimeSec (at most ${ERRTRAQ_MAX_LIFETIME_SEC}) or mint a shorter token`,
    );
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const key = privateJwk
    ? { privateJwk }
    : { signer: options.signer as TokenSigner };
  const token = await mintErrtraqJwt({
    ...key,
    issuer,
    audience: text(configured?.audience) ?? ERRTRAQ_DEFAULT_AUDIENCE,
    org: options.org,
    scopes,
    ttlSec,
    ...(options.subject ? { subject: options.subject } : {}),
    now,
  });
  return {
    token,
    expiresAt: new Date((now + ttlSec) * 1000).toISOString(),
    ...(ttlSec > 7 * 86400
      ? {
          warning:
            "A token this long-lived is a static secret that cannot be revoked; prefer short lifetimes and rotate the key instead",
        }
      : {}),
  };
}

/** The public JWKS of a KMS signer (its thumbprint `kid` included): add it to the issuer's `jwks`. */
export function publicKeysOfSigner(signer: PublicKeyTokenSigner): string {
  return JSON.stringify({ keys: [signer.publicJwk] }, null, 2);
}

/** The public JWKS of a private key file, for rotation: add it to the issuer's key set. */
export async function publicKeysOf(keyFile: string): Promise<string> {
  const privateJwk = parseErrtraqPrivateJwk(
    JSON.parse(await readFile(keyFile, "utf8")),
  );
  return JSON.stringify(publicJwksOf(privateJwk), null, 2);
}

export interface FetchTokenOptions {
  tokenUrl: string;
  clientId: string;
  scopes?: string[];
  /** Replaces the network, for tests. */
  fetch?: typeof fetch;
  now?: () => number;
}
export type FetchTokenKey =
  | { keyFile: string; signer?: never }
  // A KMS signer: the client's private key stays in the KMS.
  | { signer: AssertionSigner; keyFile?: never };

/**
 * `errtraq token fetch`: ask a token issuer for a fresh API token with `private_key_jwt`. The key
 * file must not be readable by others; a signer (KMS) needs no file. Returns the token and its
 * expiry; the caller prints only the token.
 */
export async function fetchToken(
  options: FetchTokenOptions & FetchTokenKey,
): Promise<{ token: string; expiresAt: string; scope: string[] }> {
  const common = {
    tokenUrl: options.tokenUrl,
    clientId: options.clientId,
    ...(options.scopes?.length ? { scope: options.scopes } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  let issued: Awaited<ReturnType<typeof fetchErrtraqToken>>;
  if (options.keyFile !== undefined) {
    if (((await stat(options.keyFile)).mode & 0o077) !== 0)
      throw new Error(
        `${options.keyFile} is readable by other users; run chmod 600 on it`,
      );
    const privateJwk = parseErrtraqPrivateJwk(
      JSON.parse(await readFile(options.keyFile, "utf8")),
    );
    issued = await fetchErrtraqToken({ ...common, privateJwk });
  } else {
    issued = await fetchErrtraqToken({ ...common, signer: options.signer });
  }
  return {
    token: issued.accessToken,
    expiresAt: new Date(issued.expiresAt).toISOString(),
    scope: issued.scope,
  };
}

export interface FetchAwsIamTokenOptions {
  tokenUrl: string;
  scopes?: string[];
  /** The STS region to sign for; defaults to `AWS_REGION` / `AWS_DEFAULT_REGION` of `environment`. */
  region?: string;
  /** Resolved credentials in the standard variables (see `resolveOperatorAwsEnvironment`). */
  environment: Readonly<Record<string, string | undefined>>;
  credentials?: AwsCredentialsSource;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * `errtraq token fetch --method aws-iam`: ask a token issuer for a fresh API token as the AWS IAM
 * identity the credentials belong to (no key file, no client id: the issuer maps the role ARN to a
 * client). Only the signed `sts:GetCallerIdentity` request leaves the machine, never the secret key.
 */
export async function fetchTokenWithAwsIam(
  options: FetchAwsIamTokenOptions,
): Promise<{ token: string; expiresAt: string; scope: string[] }> {
  const region = options.region ?? awsRegionFromEnv(options.environment);
  if (!region)
    throw new Error(
      "token fetch --method aws-iam needs a region: pass --region or set AWS_REGION",
    );
  const issued = await fetchErrtraqTokenWithAwsIam({
    tokenUrl: options.tokenUrl,
    region,
    credentials:
      options.credentials ?? awsCredentialsFromEnv(options.environment),
    ...(options.scopes?.length ? { scope: options.scopes } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    token: issued.accessToken,
    expiresAt: new Date(issued.expiresAt).toISOString(),
    scope: issued.scope,
  };
}

/**
 * `errtraq token secret generate`: a new client secret and the `secretHash` for the stack config
 * (`auth: { method: "client_secret", secretHash }`). The secret is 32 random bytes (43 characters,
 * above the issuer's 32 character minimum), shown here once and never stored. It is the weakest
 * method: prefer `private_key_jwt`.
 */
export async function generateSecret(): Promise<{
  secret: string;
  secretHash: string;
}> {
  return generateClientSecret();
}

export interface FetchClientSecretTokenOptions {
  tokenUrl: string;
  clientId: string;
  /** Name of the environment variable that holds the secret (never a flag, so no shell history). */
  secretEnv: string;
  environment: Readonly<Record<string, string | undefined>>;
  scopes?: string[];
  fetch?: typeof fetch;
  now?: () => number;
}

/** `errtraq token fetch --method client-secret`: the secret comes from an environment variable. */
export async function fetchTokenWithClientSecret(
  options: FetchClientSecretTokenOptions,
): Promise<{ token: string; expiresAt: string; scope: string[] }> {
  const secret = options.environment[options.secretEnv];
  if (!secret)
    throw new Error(
      `token fetch --method client-secret: the environment variable ${options.secretEnv} is not set or is empty`,
    );
  const issued = await fetchErrtraqToken({
    tokenUrl: options.tokenUrl,
    clientId: options.clientId,
    clientSecret: secret,
    ...(options.scopes?.length ? { scope: options.scopes } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    token: issued.accessToken,
    expiresAt: new Date(issued.expiresAt).toISOString(),
    scope: issued.scope,
  };
}
