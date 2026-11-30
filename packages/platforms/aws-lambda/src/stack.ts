import {
  ARCHIVE_ROLE_DEFAULTS,
  type AuthSettingsInput,
  authSettingsProblem,
  CONSUMER_MAX_MISSING_ATTEMPTS,
  configReference,
  type DeploymentFunction,
  type DeploymentView,
  deliveredIssuerConfig,
  deliveredIssuerConfigBytes,
  hasAuthSettings,
  type InfraDescriptor,
  type InfraValue,
  ISSUER_CONFIG_ENV,
  ISSUER_ROLE_DEFAULTS,
  isEnvRef,
  isOutputRef,
  isVariableRef,
  MAX_ISSUER_CONFIG_BYTES,
  type OutputRef,
  type PlatformManifest,
  type PlatformSelection,
  rawAuthSettings,
  stackValue,
  tokenIssuerProblem,
  type VariableRef,
  withoutReferences,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import {
  BOOTSTRAP_SECRET_ENV,
  BOOTSTRAP_SECRET_NAME,
} from "./bootstrap-constants.js";
import { SECRET_ARN_PATTERN } from "./secret-reference.js";

/** CloudFront is selected explicitly or by any CloudFront-specific option. */
export function uiServedByCdn(
  ui:
    | {
        cdn?: boolean;
        aliases?: readonly string[];
        certificateArn?: string;
        wafAclArn?: string;
        priceClass?: string;
      }
    | undefined,
): boolean {
  return !!(
    ui &&
    (ui.cdn || ui.aliases || ui.certificateArn || ui.wafAclArn || ui.priceClass)
  );
}

/** Lambda Node.js runtimes the builder and the lambda-app module are verified against. */
export const LAMBDA_RUNTIMES = ["nodejs22.x", "nodejs26.x"] as const;
export type LambdaRuntime = (typeof LAMBDA_RUNTIMES)[number];
export const DEFAULT_LAMBDA_RUNTIME: LambdaRuntime = "nodejs26.x";
/** esbuild target matching a Lambda runtime's Node major. */
export function lambdaEsbuildTarget(runtime: LambdaRuntime): string {
  return runtime === "nodejs22.x" ? "node22" : "node26";
}

const role = z.enum([
  "ingest",
  "api",
  "consumer",
  "record",
  "cron",
  "archive",
  "notifier",
  "bootstrap",
  "issuer",
]);
/** Where a container-image function finds its image: an ECR image reference, tag or digest. */
export const IMAGE_URI =
  /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?\/[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})$/;
/** Lambda `/tmp` size of a container-image function that runs the DuckDB engine (D6). */
export const IMAGE_EPHEMERAL_STORAGE_MB = 2048;
/** Memory of an image function that has no explicit setting (the spike's 1024 MB). */
export const IMAGE_MEMORY_MB = 1024;
/**
 * A function runs from the container image when it holds the archive role or reads the archive
 * (the API, for federated queries): both load the DuckDB engine and its baked extensions (D6).
 */
export function isImageFunction(
  fn: Pick<DeploymentFunction, "roles" | "policies">,
): boolean {
  return (
    fn.roles.includes("archive") ||
    fn.policies.some(
      (grant) =>
        grant.selection === "archive" || grant.selection.startsWith("archive."),
    )
  );
}
/** An exact CORS origin: scheme, host and optional port, no path; never a wildcard. */
const corsOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}, "CORS origin must be an exact HTTP(S) origin without a path");
/** Public ingest URL (the DSN host): HTTP(S), no credentials, query or fragment; a path prefix is kept. */
const ingestPublicUrl = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !value.endsWith("?") &&
      !value.endsWith("#")
    );
  } catch {
    return false;
  }
}, "Public ingest URL must be an HTTP(S) URL without credentials, query or fragment");
/**
 * The public origin of the API: scheme and host (and port) only, since `Link` headers and
 * permalinks append their own path. Distinct from the ingest URL, which keeps a path prefix.
 */
const apiPublicOrigin = z
  .string()
  .max(256)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        url.origin === value &&
        value !== "null"
      );
    } catch {
      return false;
    }
  }, "Public API URL must be an exact HTTP(S) origin without path, credentials, query or fragment");
/** A CloudFront alias: a lower-case DNS host name (no wildcard, no trailing dot). */
const ALIAS =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
/** CloudFront only accepts a certificate from us-east-1, whatever region the stack is in. */
const CLOUDFRONT_CERTIFICATE_ARN =
  /^arn:aws:acm:us-east-1:[0-9]{12}:certificate\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A CLOUDFRONT-scope web ACL (WAFv2 keeps those in us-east-1 under `global`). */
const CLOUDFRONT_WAF_ARN =
  /^arn:aws:wafv2:us-east-1:[0-9]{12}:global\/webacl\/[A-Za-z0-9_-]{1,128}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Environment variable that carries the public API origin to the API function. */
export const PUBLIC_API_URL_ENV = "ERRTRAQ_PUBLIC_API_URL";
/** Environment variable that carries the public ingest URL to the API function. */
export const PUBLIC_INGEST_URL_ENV = "ERRTRAQ_PUBLIC_INGEST_URL";
/** Environment variable that carries the sign-in settings (JSON) to the API function. */
export const AUTH_CONFIG_ENV = "ERRTRAQ_AUTH_CONFIG";
/** Serialized sign-in settings stay well under the 4 KB Lambda environment limit. */
export const MAX_AUTH_CONFIG_BYTES = 3072;
const LAMBDA_ENVIRONMENT_LIMIT_BYTES = 4096;
const isObject = (value: unknown) =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** JSON size of the sign-in settings, with each config reference counted as a placeholder. */
function authConfigBytes(config: {
  issuers?: unknown;
  oidc?: unknown;
  proxyAuth?: unknown;
}): number {
  const { value } = withoutReferences(rawAuthSettings(config));
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
const settings = z.strictObject({
  memoryMb: z.number().int().min(128).max(10240).optional(),
  timeoutSec: z.number().int().min(1).max(900).optional(),
  architecture: z.enum(["x86_64", "arm64"]).optional(),
  urlAuth: z.enum(["NONE", "AWS_IAM"]).optional(),
  reservedConcurrency: z.number().int().min(0).max(100000).optional(),
  /** `/tmp` size in MB (Lambda allows 512 to 10240). */
  ephemeralStorageMb: z.number().int().min(512).max(10240).optional(),
});
const networkReference = <T extends z.ZodType>(schema: T) =>
  z.union([configReference(schema), z.custom<OutputRef>(isOutputRef)]);
export const configSchema = z
  .strictObject({
    roles: z.array(role).min(1).default(["ingest", "api", "consumer", "cron"]),
    split: z.array(role).default(["ingest", "api", "consumer", "cron"]),
    http: z
      .array(z.enum(["ingest", "api", "issuer"]))
      .default(["ingest", "api"]),
    settings: z.partialRecord(role, settings).default({}),
    logLevel: z
      .union([
        z.enum(["debug", "info", "warn", "error"]),
        z.custom<VariableRef>(isVariableRef),
      ])
      .default("info"),
    // Literal ids, a `string[]` variable, or a module output (a stack-created VPC, `output("kv",
    // "subnet_ids")`); an output never reaches runtime config.
    vpcSubnetIds: networkReference(
      z.array(z.string().regex(/^subnet-[a-f0-9]{8}(?:[a-f0-9]{9})?$/)).max(16),
    ).default([]),
    vpcSecurityGroupIds: networkReference(
      z.array(z.string().regex(/^sg-[a-f0-9]{8}(?:[a-f0-9]{9})?$/)).max(5),
    ).default([]),
    /**
     * Which functions join the VPC. `auto` (default): only the functions that hold an adapter that
     * needs the VPC (it declares `requires: ["vpc"]`, for example ElastiCache) when any does, so the
     * rest keep their internet egress without a NAT; otherwise, and always for `all`, every function.
     */
    vpcAttach: z.enum(["all", "required"]).default("all"),
    runtime: z
      .enum(LAMBDA_RUNTIMES, {
        error: `runtime must be one of ${LAMBDA_RUNTIMES.join(", ")}`,
      })
      .default(DEFAULT_LAMBDA_RUNTIME),
    handler: z.string().min(1).default("index.handler"),
    /**
     * ECR image (tag or digest) that holds every container-image function's bundle, the DuckDB
     * binding and the baked extensions (build it with `errtraq build`; the generated Terraform
     * creates the repository). Required exactly when the stack selects an archive: the
     * `archive` and `api` roles then run from the image (D6).
     */
    imageUri: configReference(z.string().regex(IMAGE_URI)).optional(),
    /** CPU architecture of the image the build produces; every image function must use it. */
    imageArchitecture: z.enum(["x86_64", "arm64"]).default("arm64"),
    rateLimit: z.number().int().positive().safe().nullable().default(60),
    artifactBucket: configReference(
      z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    ).optional(),
    cronRetryAttempts: z.number().int().min(0).max(185).default(185),
    cronMaxEventAgeSec: z.number().int().min(60).max(86400).default(86400),
    /**
     * Name of the Secrets Manager secret the optional `bootstrap` role creates with the DSN and
     * first API token. Required with that role and invalid without it: the role's IAM access is
     * limited to exactly this one secret name.
     */
    bootstrapSecretName: z.string().regex(BOOTSTRAP_SECRET_NAME).optional(),
    /**
     * The URL clients send events to (a custom domain in front of the ingest function URL, or the
     * function URL itself once known). The API puts it into the DSNs of the key list. It must come
     * from the operator, a literal or a stack variable: the function's own URL output would make
     * the function's environment depend on itself. Absent, the key list has no `dsn`.
     */
    publicIngestUrl: configReference(ingestPublicUrl).optional(),
    /**
     * The origin clients reach the API at (`https://errtraq.example.com`), used for `Link`
     * headers, issue permalinks and the chunk-upload URL. Behind CloudFront the request URL is the
     * function URL host, and request headers are never trusted for this (the distribution forwards
     * viewer headers). Absent, `ui.aliases` supplies `https://<first alias>`; with neither, the
     * request URL is used. A literal or a stack variable, like `publicIngestUrl`.
     */
    publicApiUrl: configReference(apiPublicOrigin).optional(),
    /**
     * Origins allowed to call the API from a browser when the UI is hosted elsewhere. They go into
     * the API function URL's CORS block (the app does not add CORS headers itself, as for ingest),
     * which needs the API in a function of its own. The bundled static site is same origin and
     * needs none.
     */
    apiCorsOrigins: configReference(
      z.array(corsOrigin).min(1).max(20),
    ).optional(),
    /**
     * Serve the built UI from the API function by default. `cdn` or a CloudFront-specific setting
     * opts into S3 and CloudFront. The directory is relative to the stack file; the API must be
     * exposed over HTTP in a function separate from ingest.
     */
    ui: z
      .strictObject({
        directory: z.string().min(1),
        cdn: z.boolean().optional(),
        /** Price class of the distribution; defaults to PriceClass_100 when CDN is enabled. */
        priceClass: z
          .enum(["PriceClass_100", "PriceClass_200", "PriceClass_All"])
          .optional(),
        /**
         * Custom domain names for the distribution (exact host names). They need
         * `certificateArn`; the operator creates the DNS records (a CNAME or alias to the
         * distribution's `ui_domain_name` output). Without them the default CloudFront domain and
         * certificate are used. The first alias becomes the default `publicApiUrl`.
         */
        aliases: z.array(z.string().regex(ALIAS)).min(1).max(10).optional(),
        /**
         * An existing ACM certificate covering every alias. It must be in us-east-1, which is the
         * only region CloudFront reads certificates from; it is never created here.
         */
        certificateArn: z
          .string()
          .regex(
            CLOUDFRONT_CERTIFICATE_ARN,
            "certificateArn must be an ACM certificate ARN in us-east-1 (CloudFront reads certificates from that region only)",
          )
          .optional(),
        /** An existing CLOUDFRONT-scope WAFv2 web ACL (us-east-1) to attach; never created here. */
        wafAclArn: z
          .string()
          .regex(
            CLOUDFRONT_WAF_ARN,
            "wafAclArn must be a CLOUDFRONT-scope WAFv2 web ACL ARN (arn:aws:wafv2:us-east-1:<account>:global/webacl/<name>/<id>)",
          )
          .optional(),
      })
      .optional(),
    /**
     * OIDC Bearer JWT sign-in: claims map to an organization and scopes through `grants`. The API
     * function needs egress to the IdP unless `jwks` is inline. Delivered as
     * ERRTRAQ_AUTH_CONFIG (JSON); only `variable` references, and only for issuer, audience,
     * signer and team.
     */
    issuers: z.custom<AuthSettingsInput["issuers"]>(Array.isArray).optional(),
    /** @deprecated Use `issuers`; accepted as a one-element list. */
    oidc: z.custom<AuthSettingsInput["oidc"]>(isObject).optional(),
    /**
     * The token issuer (TI-c, `TOKEN_ISSUER_DESIGN.md`): the `issuer` role's policy, namely the
     * issuer's own origin (`publicUrl`, the assertion audience: a literal or a stack variable, like
     * `publicIngestUrl`, because the function's URL is only known after the deploy), the token
     * lifetimes and the client registry. Required with the `issuer` role and invalid without it.
     * It needs an `issuers` entry with preset `errtraq` whose `jwks` lists the signer's public key
     * (`signerPublicJwks()` for a KMS signer). Delivered as ERRTRAQ_ISSUER_CONFIG (JSON) to the
     * issuer function only.
     */
    tokenIssuer: z.custom<Record<string, unknown>>(isObject).optional(),
    /** The development issuer signs anyone in: it exists on the standalone platform only. */
    devIssuer: z
      .unknown()
      .optional()
      .refine(
        (value) => value === undefined,
        "devIssuer is only available on the standalone platform, bound to a loopback host",
      ),
    /**
     * Identity asserted by a proxy in front of the API: signed assertion headers only (Google
     * IAP, Cloudflare Access, AWS ALB, Pomerium, generic). Plain identity headers are refused:
     * a function URL with authorization NONE is reachable without the proxy.
     */
    proxyAuth: z.custom<AuthSettingsInput["proxy"]>(isObject).optional(),
    cronDlqArn: z
      .string()
      .regex(/^arn:[^:]+:sqs:/)
      .optional(),
    /** Existing operator-owned SNS topic notified by the function alarms; never created here. */
    alarmTopicArn: z
      .string()
      .regex(
        /^arn:aws(?:-cn|-us-gov)?:sns:[a-z0-9-]+:[0-9]{12}:[A-Za-z0-9_-]{1,256}(?:\.fifo)?$/,
      )
      .optional(),
  })
  .refine(
    (config) =>
      !Array.isArray(config.vpcSubnetIds) ||
      !Array.isArray(config.vpcSecurityGroupIds) ||
      (config.vpcSubnetIds.length === 0) ===
        (config.vpcSecurityGroupIds.length === 0),
    {
      message:
        "VPC subnet IDs and security group IDs must be provided together",
    },
  )
  .superRefine((config, ctx) => {
    const problem = authSettingsProblem(config);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
    else if (hasAuthSettings(config) && !config.http.includes("api"))
      ctx.addIssue({
        code: "custom",
        message:
          "issuers (or oidc) and proxyAuth need the api role exposed over HTTP",
      });
    else if (authConfigBytes(config) > MAX_AUTH_CONFIG_BYTES)
      ctx.addIssue({
        code: "custom",
        message: `The sign-in settings (issuers, oidc, proxyAuth) serialize to more than ${MAX_AUTH_CONFIG_BYTES} bytes; Lambda limits all environment variables together to 4 KB, so use fewer issuers, fewer or shorter grants, or a smaller key set`,
      });
    const proxy = config.proxyAuth as { kind?: unknown } | undefined;
    if (proxy?.kind === "unsigned")
      ctx.addIssue({
        code: "custom",
        message:
          "Unsigned identity headers are not supported on AWS Lambda: a function URL with authorization NONE is reachable without the proxy, and the shared secret would sit in the function environment; use a signed assertion preset",
      });
  })
  .refine((config) => config.ui?.cdn !== false || !uiServedByCdn(config.ui), {
    message: "ui.cdn cannot be false when CloudFront settings are set",
  })
  .refine((config) => !config.ui || config.http.includes("api"), {
    message: "ui requires the api role to be exposed over HTTP",
  })
  .refine((config) => !config.ui || config.roles.includes("api"), {
    message: "ui requires the api role",
  })
  .refine(
    (config) =>
      !config.ui ||
      (config.ui.aliases === undefined) ===
        (config.ui.certificateArn === undefined),
    {
      message:
        "ui.aliases and ui.certificateArn go together: CloudFront serves a custom domain only with a certificate for it",
    },
  )
  .refine(
    (config) =>
      !config.ui?.aliases ||
      new Set(config.ui.aliases).size === config.ui.aliases.length,
    { message: "ui.aliases must not repeat a name" },
  )
  .superRefine((config, ctx) => {
    const issuer = config.roles.includes("issuer");
    if (issuer !== (config.tokenIssuer !== undefined))
      ctx.addIssue({
        code: "custom",
        message:
          "tokenIssuer is required with the issuer role and invalid without it",
      });
    if (!issuer || config.tokenIssuer === undefined) return;
    const problem = tokenIssuerProblem(config);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
    else if (
      deliveredIssuerConfigBytes(deliveredIssuerConfig(config)) >
      MAX_ISSUER_CONFIG_BYTES
    )
      ctx.addIssue({
        code: "custom",
        message: `tokenIssuer serializes to more than ${MAX_ISSUER_CONFIG_BYTES} bytes; Lambda limits all environment variables together to 4 KB, so use fewer clients or smaller key sets`,
      });
    // Decided in TI-d: the function-URL AWS_IAM variant is rejected (TOKEN_ISSUER_DESIGN.md 4.3);
    // AWS workloads use the `aws-iam` client method, which keeps the front door public and portable.
    if (config.settings.issuer?.urlAuth === "AWS_IAM")
      ctx.addIssue({
        code: "custom",
        message:
          "The issuer function URL must be public (urlAuth NONE): clients authenticate to the token endpoint with private_key_jwt or an aws-iam client assertion, not with SigV4 at the function URL",
      });
  })
  .refine(
    (config) =>
      config.roles.includes("bootstrap") ===
      (config.bootstrapSecretName !== undefined),
    {
      message:
        "bootstrapSecretName is required with the bootstrap role and invalid without it",
    },
  )
  .transform((config) => ({
    ...config,
    // The issuer role always has its own origin.
    http:
      config.roles.includes("issuer") && !config.http.includes("issuer")
        ? [...config.http, "issuer" as const]
        : config.http,
    settings: {
      ...config.settings,
      consumer: { timeoutSec: 30, ...config.settings.consumer },
      ...(config.roles.includes("record")
        ? { record: { timeoutSec: 30, ...config.settings.record } }
        : {}),
      // Migrations plus a cold start inside the VPC; override with settings.bootstrap.
      ...(config.roles.includes("archive")
        ? {
            archive: {
              ...ARCHIVE_ROLE_DEFAULTS,
              ...config.settings.archive,
            },
          }
        : {}),
      ...(config.roles.includes("bootstrap")
        ? { bootstrap: { timeoutSec: 120, ...config.settings.bootstrap } }
        : {}),
      ...(config.roles.includes("issuer")
        ? { issuer: { ...ISSUER_ROLE_DEFAULTS, ...config.settings.issuer } }
        : {}),
    },
  }));
export type Config = z.input<typeof configSchema>;
export const manifest: PlatformManifest = {
  id: "aws-lambda",
  kind: "platform",
  configSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
  runtime: "node",
  compute: "function",
  maxStackNameLength: 40,
  provides: ["writable-filesystem", "aws-credentials", "vpc"],
  // An adapter that requires the VPC needs the stack to say which one.
  featureConfig: { vpc: ["vpcSubnetIds", "vpcSecurityGroupIds"] },
  authorization: "iam",
  bindingKinds: ["env", "secret"],
  secretReference: {
    pattern: SECRET_ARN_PATTERN,
    description: "a Secrets Manager secret ARN",
  },
  configReferenceKinds: ["env", "variable"],
  deliversConfigBindings: true,
  deliversIngestRateLimit: true,
  groupedRecordQueues: ["queue-sqs"],
  // M7d: the `notifier` role is a function of its own that consumes `notifications`.
  supportsAlerts: true,
  // TI-c: the `issuer` role is a function of its own on its own function URL.
  supportsIssuer: true,
  minQueueDlqAttempts: CONSUMER_MAX_MISSING_ATTEMPTS,
  infrastructureConfigReferences: {
    logLevel: "string",
    artifactBucket: "string",
    imageUri: "string",
    publicIngestUrl: "string",
    publicApiUrl: "string",
    "oidc.issuer": "string",
    "oidc.audience": "string",
    "issuers.issuer": "string",
    "issuers.audience": "string",
    "issuers.jwks": "json",
    "tokenIssuer.publicUrl": "string",
    "proxyAuth.issuer": "string",
    "proxyAuth.audience": "string",
    "proxyAuth.signer": "string",
    "proxyAuth.team": "string",
    apiCorsOrigins: "string[]",
    vpcSubnetIds: "string[]",
    vpcSecurityGroupIds: "string[]",
  },
  // The network may come from a module output (a stack-created VPC); nothing else may.
  infrastructureOutputReferences: ["vpcSubnetIds", "vpcSecurityGroupIds"],
  reservedBindings: [
    "ERRTRAQ_LOG_LEVEL",
    "ERRTRAQ_INGEST_RATE_LIMIT",
    BOOTSTRAP_SECRET_ENV,
    PUBLIC_INGEST_URL_ENV,
    PUBLIC_API_URL_ENV,
    AUTH_CONFIG_ENV,
    ISSUER_CONFIG_ENV,
    "_HANDLER",
    "_X_AMZN_TRACE_ID",
    "AWS_DEFAULT_REGION",
    "AWS_REGION",
    "AWS_EXECUTION_ENV",
    "AWS_LAMBDA_*",
    "AWS_ACCESS_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "LAMBDA_TASK_ROOT",
    "LAMBDA_RUNTIME_DIR",
  ],
};
/**
 * Whether the function joins the configured VPC. By default (`all`) every function does, as the
 * operator-VPC stacks (for example Postgres) need. `required` attaches only the functions holding an
 * adapter that requires `vpc` (ElastiCache), so the others (the notifier) keep internet egress. It
 * is opt-in because the platform cannot tell whether another backend (a SQL database, a Redis or
 * NATS URL) is reachable only inside the VPC: a function left outside would then lose it silently.
 */
function attachesToVpc(
  config: Config,
  deployment: DeploymentView,
  fn: DeploymentFunction,
): boolean {
  if (config.vpcAttach === "all") return true;
  const needs = (item: DeploymentFunction) =>
    item.requiredFeatures?.includes("vpc") === true;
  // `required` with nothing requiring the VPC would strand every function outside it: attach all.
  return !deployment.functions.some(needs) || needs(fn);
}
/** Only variable references can reach the module; an environment reference has no meaning there. */
function assertVariableReferencesOnly(value: unknown, path: string): void {
  if (isEnvRef(value))
    throw new Error(
      `${path}: only variable references are supported in issuers, oidc and proxyAuth on Lambda`,
    );
  if (Array.isArray(value))
    value.forEach((item, i) => {
      assertVariableReferencesOnly(item, `${path}.${i}`);
    });
  else if (isObject(value) && !isVariableRef(value) && !isOutputRef(value))
    for (const [key, item] of Object.entries(value as object))
      assertVariableReferencesOnly(item, `${path}.${key}`);
}
/** The API origin the function is told: the setting, else `https://<first alias>`, else none. */
function effectivePublicApiUrl(config: Config): unknown {
  return (
    config.publicApiUrl ??
    (config.ui?.aliases?.[0] ? `https://${config.ui.aliases[0]}` : undefined)
  );
}
/** Bytes an environment variable takes: a literal's length, a reference assumed at its maximum. */
function envBytes(name: string, value: unknown): number {
  return (
    new TextEncoder().encode(name).length +
    (typeof value === "string" ? new TextEncoder().encode(value).length : 256)
  );
}
/**
 * Lambda limits all environment variables of a function together to 4 KB (names included). The
 * API function carries the adapter bindings plus up to three module-supplied values: the sign-in
 * settings (bounded at 3072 bytes by itself), the public ingest URL and the public API URL. The
 * notifier function carries the public API URL as well.
 */
function assertEnvironmentFits(
  config: Config,
  apiFunction: DeploymentFunction | undefined,
  functions: readonly DeploymentFunction[],
): void {
  for (const fn of functions) {
    const known = [
      ...fn.envBindings.map((item) => item.binding),
      ...fn.secretBindings.map((item) => item.binding),
    ].reduce((sum, binding) => sum + envBytes(binding.name, binding.value), 0);
    const publicApi = effectivePublicApiUrl(config);
    const total =
      known +
      envBytes("ERRTRAQ_LOG_LEVEL", config.logLevel ?? "info") +
      (fn.roles.includes("bootstrap") && config.bootstrapSecretName
        ? envBytes(BOOTSTRAP_SECRET_ENV, config.bootstrapSecretName)
        : 0) +
      (fn === apiFunction && hasAuthSettings(config)
        ? AUTH_CONFIG_ENV.length + authConfigBytes(config)
        : 0) +
      (fn.roles.includes("issuer")
        ? ISSUER_CONFIG_ENV.length +
          deliveredIssuerConfigBytes(deliveredIssuerConfig(config))
        : 0) +
      (fn === apiFunction && config.publicIngestUrl
        ? envBytes(PUBLIC_INGEST_URL_ENV, config.publicIngestUrl)
        : 0) +
      // The notifier builds issue links with the public API origin too.
      ((fn === apiFunction || fn.roles.includes("notifier")) && publicApi
        ? envBytes(PUBLIC_API_URL_ENV, publicApi)
        : 0);
    if (total > LAMBDA_ENVIRONMENT_LIMIT_BYTES)
      throw new Error(
        `The ${fn.id} function's environment would be about ${total} bytes with the sign-in settings and public URLs; Lambda allows 4096 in total`,
      );
  }
}
/** The module input for the sign-in settings, after the checks that need the deployment. */
function authConfigInput(
  config: Config,
  apiFunction: DeploymentFunction | undefined,
): Record<string, InfraValue> | undefined {
  if (!hasAuthSettings(config)) return undefined;
  if (!apiFunction)
    throw new Error(
      "issuers (or oidc) and proxyAuth need the api role exposed over HTTP",
    );
  assertVariableReferencesOnly(config.issuers, "issuers");
  assertVariableReferencesOnly(config.oidc, "oidc");
  assertVariableReferencesOnly(config.proxyAuth, "proxyAuth");
  return {
    ...(config.issuers === undefined
      ? {}
      : { issuers: config.issuers as InfraValue }),
    ...(config.oidc === undefined ? {} : { oidc: config.oidc as InfraValue }),
    ...(config.proxyAuth === undefined
      ? {}
      : { proxy: config.proxyAuth as InfraValue }),
  };
}
export const infra: InfraDescriptor<Config, z.infer<typeof settings>> = {
  module: {
    provider: "aws",
    component: "lambda-app",
    outputs: {
      ingest_url: "string",
      api_url: "string",
      issuer_url: "string",
      image_repository_url: "string",
      bootstrap_function_name: "string",
      bootstrap_function_arn: "string",
      ui_domain_name: "string",
      ui_distribution_id: "string",
      ui_bucket_name: "string",
    },
  },
  inputs: (config, deployment): Record<string, InfraValue> => {
    const images = deployment.functions.filter(isImageFunction);
    const imageArchitecture = config.imageArchitecture ?? "arm64";
    if (images.length && config.imageUri === undefined)
      throw new Error(
        `Container-image functions (${images.map((fn) => fn.id).join(", ")}) need the platform config imageUri`,
      );
    for (const fn of images)
      if (
        fn.settings.architecture !== undefined &&
        fn.settings.architecture !== imageArchitecture
      )
        throw new Error(
          `Function ${fn.id} runs from the ${imageArchitecture} image and cannot use ${fn.settings.architecture}`,
        );
    const apiFunction = deployment.functions.find((fn) =>
      fn.http.includes("api"),
    );
    if (config.apiCorsOrigins !== undefined) {
      if (!apiFunction)
        throw new Error("apiCorsOrigins needs the api role exposed over HTTP");
      // A function URL has one CORS policy for every path, and ingest's is public (any origin,
      // POST); a browser UI needs credentials-bearing headers for the API only.
      if (apiFunction.http.includes("ingest"))
        throw new Error(
          `apiCorsOrigins needs the api role in a function of its own (it shares ${apiFunction.id} with ingest); add "api" to split`,
        );
    }
    if (config.ui) {
      if (!apiFunction)
        throw new Error("ui needs the api role exposed over HTTP");
      if (apiFunction.roles.includes("ingest"))
        throw new Error(
          `ui needs the api role in a function of its own (it shares ${apiFunction.id} with ingest); add "api" to split`,
        );
      // CloudFront cannot call an IAM-protected function URL without origin access control, which
      // would replace the user's Bearer token with its own signature.
      if (apiFunction.settings.urlAuth === "AWS_IAM")
        throw new Error(
          `ui needs the API function URL without IAM authorization (urlAuth NONE); ${apiFunction.id} uses AWS_IAM`,
        );
      if (
        uiServedByCdn(config.ui) &&
        (apiFunction.settings.timeoutSec ?? 30) > 120
      )
        throw new Error(
          `CloudFront's default origin read timeout quota is 120 seconds; lower the API function timeoutSec to 120 or less, or disable CDN mode`,
        );
    }
    const authConfig = authConfigInput(config, apiFunction);
    assertEnvironmentFits(config, apiFunction, deployment.functions);
    const issuerFunction = deployment.functions.find((fn) =>
      fn.roles.includes("issuer"),
    );
    if (issuerFunction) {
      // The token endpoint is public (clients authenticate with private_key_jwt) and answers on its
      // own origin: never the API's function.
      if (issuerFunction.roles.length !== 1 || issuerFunction === apiFunction)
        throw new Error("The issuer role needs a function of its own");
      if (issuerFunction.settings.urlAuth === "AWS_IAM")
        throw new Error(
          "The issuer function URL must be public (urlAuth NONE)",
        );
    }
    const publicApiUrl = effectivePublicApiUrl(config) as
      | InfraValue
      | undefined;
    return {
      name: stackValue("name"),
      tags: stackValue("tags"),
      // The static site reads the build copy `errtraq build` writes next to the function
      // artifacts; the module derives that directory from the API function's artifact path.
      ...(config.ui && apiFunction
        ? {
            ui: {
              build_anchor: apiFunction.artifact,
              cdn: uiServedByCdn(config.ui),
              price_class: config.ui.priceClass ?? "PriceClass_100",
              ...(config.ui.aliases
                ? {
                    aliases: config.ui.aliases,
                    certificate_arn: config.ui.certificateArn as string,
                  }
                : {}),
              ...(config.ui.wafAclArn
                ? { waf_acl_arn: config.ui.wafAclArn }
                : {}),
            },
          }
        : {}),
      ...(publicApiUrl ? { public_api_url: publicApiUrl } : {}),
      ...(config.publicIngestUrl
        ? { ingest_public_url: config.publicIngestUrl }
        : {}),
      ...(config.apiCorsOrigins
        ? { api_cors_origins: config.apiCorsOrigins }
        : {}),
      ...(authConfig ? { auth_config: authConfig } : {}),
      ...(issuerFunction
        ? {
            issuer_config: deliveredIssuerConfig(
              config,
            ) as unknown as InfraValue,
          }
        : {}),
      ...(config.alarmTopicArn
        ? { alarm_topic_arn: config.alarmTopicArn }
        : {}),
      ...(config.bootstrapSecretName
        ? { bootstrap_secret_name: config.bootstrapSecretName }
        : {}),
      ...(config.artifactBucket
        ? { artifact_bucket: config.artifactBucket }
        : {}),
      vpc_subnet_ids: config.vpcSubnetIds ?? [],
      vpc_security_group_ids: config.vpcSecurityGroupIds ?? [],
      runtime: config.runtime ?? DEFAULT_LAMBDA_RUNTIME,
      handler: config.handler ?? "index.handler",
      ...(images.length && config.imageUri !== undefined
        ? { image_uri: config.imageUri }
        : {}),
      functions: Object.fromEntries(
        deployment.functions.map((fn) => [
          fn.id,
          {
            roles: fn.roles,
            http: fn.http,
            artifact: fn.artifact,
            package_type: isImageFunction(fn) ? "Image" : "Zip",
            memory_mb:
              fn.settings.memoryMb ??
              (isImageFunction(fn) ? IMAGE_MEMORY_MB : 512),
            timeout_sec: fn.settings.timeoutSec ?? 30,
            architecture: isImageFunction(fn)
              ? imageArchitecture
              : (fn.settings.architecture ?? "x86_64"),
            ephemeral_storage_mb:
              fn.settings.ephemeralStorageMb ??
              (isImageFunction(fn) ? IMAGE_EPHEMERAL_STORAGE_MB : 512),
            auth_type: fn.settings.urlAuth ?? "NONE",
            ...(attachesToVpc(config, deployment, fn) ? {} : { vpc: false }),
            ...(fn.settings.reservedConcurrency === undefined
              ? {}
              : { reserved_concurrency: fn.settings.reservedConcurrency }),
            environment: {
              ...Object.fromEntries(
                fn.envBindings.map((item) => [
                  item.binding.name,
                  item.binding.value,
                ]),
              ),
              ERRTRAQ_LOG_LEVEL: config.logLevel ?? "info",
            },
            secrets: Object.fromEntries(
              fn.secretBindings.map((item) => [
                item.binding.name,
                item.binding.value,
              ]),
            ),
            policies: fn.policies.flatMap((grant) =>
              grant.policyOutput ? [grant.policyOutput] : [],
            ),
            secret_reads: fn.secretReads.map((item) => item.identifier),
          },
        ]),
      ),
      queue_triggers: Object.fromEntries(
        deployment.triggers
          .filter((trigger) => trigger.kind === "queue")
          .map((trigger) => {
            if (trigger.settings.visibilityTimeoutSec === undefined)
              throw new Error(
                `Queue ${trigger.physical} requires a visibility timeout for Lambda`,
              );
            return [
              trigger.physical,
              {
                function_id: trigger.functionId,
                resource: trigger.resource,
                topics: trigger.topics,
                visibility_timeout_sec: trigger.settings.visibilityTimeoutSec,
                ...(trigger.settings.batchSize === undefined
                  ? {}
                  : { batch_size: trigger.settings.batchSize }),
                ...(trigger.settings.maxConcurrency === undefined
                  ? {}
                  : { max_concurrency: trigger.settings.maxConcurrency }),
              },
            ];
          }),
      ),
      cron_triggers: Object.fromEntries(
        deployment.triggers
          .filter((trigger) => trigger.kind === "cron")
          .map((trigger) => [
            trigger.name,
            {
              function_id: trigger.functionId,
              schedule: trigger.schedule,
              retry_attempts: config.cronRetryAttempts ?? 185,
              max_event_age_seconds: config.cronMaxEventAgeSec ?? 86400,
              ...(config.cronDlqArn ? { dlq_arn: config.cronDlqArn } : {}),
            },
          ]),
      ),
    };
  },
  bindings: [],
  capabilities: {},
  resources: {},
};
export function awsLambda(config: Config = {}): PlatformSelection {
  return {
    manifest,
    infra,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/errtraq-platform-aws-lambda",
  };
}
