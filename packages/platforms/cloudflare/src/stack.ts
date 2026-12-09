import {
  type AuthSettingsInput,
  authSettingsProblem,
  buildValue,
  CONSUMER_MAX_MISSING_ATTEMPTS,
  configReference,
  type DeploymentFunction,
  deliveredIssuerConfig,
  deliveredIssuerConfigBytes,
  hasAuthSettings,
  type InfraDescriptor,
  type InfraValue,
  ISSUER_CONFIG_ENV,
  isEnvRef,
  isOutputRef,
  isVariableRef,
  MAX_ISSUER_CONFIG_BYTES,
  output,
  type PlatformManifest,
  type PlatformSelection,
  rawAuthSettings,
  stackValue,
  tokenIssuerProblem,
  UI_SHELL_ENV,
  uiBlockFields,
  uiConfigOf,
  uiConfigProblem,
  withoutReferences,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** Env binding names the platform delivers to the functions that need them. */
export const LOG_LEVEL_ENV = "ERRTRAQ_LOG_LEVEL";
export const INGEST_RATE_LIMIT_ENV = "ERRTRAQ_INGEST_RATE_LIMIT";
export const PUBLIC_INGEST_URL_ENV = "ERRTRAQ_PUBLIC_INGEST_URL";
export const PUBLIC_API_URL_ENV = "ERRTRAQ_PUBLIC_API_URL";
/**
 * The `release` role's origin, delivered to the API Worker (R2b). The module derives it from the
 * release Worker's own route (a name and a hostname, not a resource attribute), so there is no
 * platform setting for it.
 */
export const RELEASE_URL_ENV = "ERRTRAQ_RELEASE_URL";
/** The sign-in settings (JSON); only the Worker that serves the API receives it. */
export const AUTH_CONFIG_ENV = "ERRTRAQ_AUTH_CONFIG";
/** The origins allowed to call `/api/0/*` from a browser (a JSON array); only the API Worker receives it. */
export const API_CORS_ORIGINS_ENV = "ERRTRAQ_API_CORS_ORIGINS";
/**
 * The hostnames a Cloudflare Access application covers (a JSON array of hostnames), delivered to
 * the API Worker when `proxyAuth` is the `cloudflare-access` preset. The Worker honours the Access
 * assertion on a request to one of these hosts only; on any other host (`workers.dev`, a route the
 * operator added by hand) the assertion is ignored and only a Bearer JWT authenticates.
 */
export const PROXY_HOSTNAMES_ENV = "ERRTRAQ_PROXY_HOSTNAMES";
/**
 * Content hash of the uploaded UI files, computed by the module and delivered as a variable of the
 * Worker that serves them: a changed UI changes the script's bindings, so the next apply updates
 * the script and the provider uploads the directory again (the provider exposes no input that
 * would otherwise detect a changed file).
 */
export const UI_ASSETS_SHA256_ENV = "ERRTRAQ_UI_ASSETS_SHA256";
/** Workers limit one environment variable to 5 KB (https://developers.cloudflare.com/workers/platform/limits/). */
export const MAX_ENV_VALUE_BYTES = 5120;
/**
 * The operator's bearer token of the bootstrap Worker. It is a secret_text binding that Terraform
 * never sees: the operator sets it out of band (the Workers script secrets API or the dashboard),
 * and `keep_bindings = ["secret_text"]` stops later applies from removing it.
 */
export const BOOTSTRAP_TOKEN_ENV = "ERRTRAQ_BOOTSTRAP_TOKEN";
/**
 * Requests that always run the API Worker before the static assets (`assets.config.run_worker_first`
 * rules of provider 5.29; https://developers.cloudflare.com/workers/static-assets/routing/worker-script/#run_worker_first).
 * `/` and `/index.html` are the shell, which the Worker sends as Terraform rendered it
 * (ERRTRAQ_UI_SHELL), never the uploaded file with its placeholders. Every other request is looked
 * up in the assets first and answered from them without running the Worker, and one that matches no
 * file runs the Worker. `assets.config.not_found_handling` is `none`, not `single-page-application`:
 * with a `run_worker_first` rule list Cloudflare gives `index.html` to EVERY request that matches no
 * file (`has_static_routing` makes its asset service answer without the `Sec-Fetch-Mode: navigate`
 * check, as the workers-shared asset service shows), so a missing script or stylesheet would arrive
 * as a 200 HTML page. The Worker answers the unmatched request instead and sends the shell only for
 * a GET whose `Accept` includes `text/html` (the rule of the shared UI handler and the CloudFront
 * function). The routes are listed so that no file of the upload can ever shadow them.
 */
export const UI_WORKER_FIRST_ROUTES = [
  "/",
  "/index.html",
  "/api",
  "/api/*",
  "/_errtraq/*",
] as const;
/**
 * The `_headers` rules of the static assets (they apply to asset responses only; the Worker's own
 * responses carry their own headers). The same text is the headers of the shared handler of the
 * other platforms: hashed build output is immutable, and HTML cannot be framed. Cloudflare sends
 * `ETag` and `Cache-Control: public, max-age=0, must-revalidate` for every other file.
 */
export const UI_ASSET_HEADERS = `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Content-Security-Policy: frame-ancestors 'none'
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;
/**
 * Binding of a queue's dead-letter queue, given only to the Worker that hosts the `cron` role. The
 * binding is the producer side of the dead-letter queue: the Worker reads its `metrics()` (backlog
 * count, bytes and oldest message) on the `bundle-cleanup` tick and logs an error naming the queue
 * when it is not empty. `<KEY>` is the physical queue key upper-cased (`ERRTRAQ_DLQ_NOTIFICATIONS`).
 */
export const DEAD_LETTER_BINDING_PREFIX = "ERRTRAQ_DLQ_";
export const deadLetterBindingName = (physical: string) =>
  `${DEAD_LETTER_BINDING_PREFIX}${physical.toUpperCase()}`;
/** Internal routes; the bootstrap Worker serves the last two behind its bearer token. */
export const HEALTH_ROUTE = "/_errtraq/health";
export const BOOTSTRAP_ROUTE = "/_errtraq/bootstrap";
export const MIGRATE_ROUTE = "/_errtraq/migrate";
/** A Worker script name is at most 63 characters: `<stack>-<function id>`, the longest id being `bootstrap`. */
export const MAX_STACK_NAME_LENGTH = 40;
/** Workers allow at most 128 bindings (variables, secrets and resources) per script. */
export const MAX_BINDINGS = 128;
/** The default `compatibility_date` of every script (module Workers on the current runtime). */
export const DEFAULT_COMPATIBILITY_DATE = "2026-01-01";
/** esbuild target of the Worker bundles: workerd runs a current V8. */
export const WORKERS_ESBUILD_TARGET = "es2022";
/** A Worker script may be 10 MB after gzip on a paid plan (3 MB on the Free plan). */
export const WORKERS_MAX_COMPRESSED_BYTES = 10_000_000;
/** CPU time of the archive Worker per invocation: Parquet encoding of an 8 MiB batch is CPU bound. */
export const ARCHIVE_CPU_MS = 300_000;
/** What a Workers build artifact records: one ES module uploaded as the script's main module. */
export const WORKERS_ARTIFACT = { handler: "index.mjs", runtime: "workerd" };
/** Names a secret binding may take: an identifier that cannot collide with `ERRTRAQ_` platform names. */
export const SECRET_BINDING_NAME_PATTERN = "^[A-Za-z][A-Za-z0-9_]{0,63}$";
export const SECRET_BINDING_NAME = new RegExp(SECRET_BINDING_NAME_PATTERN);

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** Whether `proxyAuth` is the signed Cloudflare Access preset (the only proxy a Worker host can gate). */
const usesAccess = (proxyAuth: unknown): boolean =>
  isObject(proxyAuth) &&
  proxyAuth.kind === "signed" &&
  proxyAuth.preset === "cloudflare-access";
/**
 * The hostnames the Access application is taken to cover: the API's custom domain, which is the
 * only host the generated Worker answers on (its workers.dev route is turned off). Empty when the
 * API is on workers.dev or has no route.
 */
function accessHostnames(config: {
  exposure: { api?: { hostname: string } | { workersDevSubdomain: string } };
}): string[] {
  const route = config.exposure.api;
  return route && "hostname" in route ? [route.hostname] : [];
}
/** JSON size of the sign-in settings, with each config reference counted as a placeholder. */
function authConfigBytes(config: {
  issuers?: unknown;
  proxyAuth?: unknown;
}): number {
  const { value } = withoutReferences(rawAuthSettings(config));
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
const role = z.enum([
  "ingest",
  "api",
  "consumer",
  "cron",
  "bootstrap",
  "archive",
  "notifier",
  "issuer",
  "release",
]);
const accountId = z.string().regex(/^[0-9a-f]{32}$/);
const hostname = z
  .string()
  .max(253)
  .regex(
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
  );
/**
 * How a Worker is reached. Every script has its workers.dev route explicitly turned off unless a
 * `workersDevSubdomain` is named, and has no route at all without an entry: a Worker is public
 * only when the operator says so here.
 */
const exposure = z.union([
  z.strictObject({ hostname, zoneId: accountId }),
  z.strictObject({
    workersDevSubdomain: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  }),
]);
/** An exact CORS origin: scheme, host and optional port, no path; never a wildcard. */
const corsOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}, "CORS origin must be an exact HTTP(S) origin without a path");
const ingestPublicUrl = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}, "Public ingest URL must be an HTTPS URL without credentials, query or fragment");
const apiPublicOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}, "Public API URL must be an exact HTTPS origin");
export const settingsSchema = z.strictObject({
  /** `limits.cpu_ms`: CPU time per invocation (1 to 300000; paid plans only above 10 ms). */
  cpuMs: z.number().int().min(1).max(300_000).optional(),
  /** `limits.subrequests`: outgoing requests per invocation (D1 separately caps queries at 1000). */
  subrequests: z.number().int().min(1).max(10_000_000).optional(),
});
type Settings = z.infer<typeof settingsSchema>;
/**
 * Additional queue trigger settings that the queue adapter hands to its trigger and this platform
 * validates (a Cloudflare consumer's batch timeout and retry policy are not portable settings).
 */
export const queueTriggerExtrasSchema = z.strictObject({
  maxBatchWaitSec: z.number().int().min(0).max(60),
  /** Total deliveries before dead-lettering; the consumer's `max_retries` is this minus one. */
  maxDeliveryAttempts: z.number().int().min(1).max(101).optional(),
  retryDelaySec: z.number().int().min(0).max(86_400).optional(),
});

const exposureEntry = z.partialRecord(
  z.enum(["ingest", "api", "bootstrap", "issuer", "release"]),
  exposure,
);
export const configSchema = z
  .strictObject({
    /** Cloudflare account that owns the Workers (32 lowercase hexadecimal characters). */
    accountId,
    roles: z.array(role).min(1).default(["ingest", "api", "consumer", "cron"]),
    split: z.array(role).default(["ingest", "api", "consumer", "cron"]),
    http: z
      .array(z.enum(["ingest", "api", "issuer", "release"]))
      .default(["ingest", "api"]),
    settings: z.partialRecord(role, settingsSchema).default({}),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .default(DEFAULT_COMPATIBILITY_DATE),
    logLevel: z
      .union([
        z.enum(["debug", "info", "warn", "error"]),
        z.custom<import("@moriyoshi/errtraq-core").VariableRef>(isVariableRef),
      ])
      .default("info"),
    rateLimit: z.number().int().positive().safe().nullable().default(60),
    /**
     * Where each HTTP role is reachable (a custom domain on a zone, or the account's workers.dev
     * subdomain). The `bootstrap` entry, when present, is the only way to call the bootstrap
     * Worker; omit it to keep that Worker unreachable until the operator needs it.
     */
    exposure: exposureEntry.default({}),
    /** Key under which the bootstrap Worker stores the DSN document (in the D1 KV). */
    bootstrapSecretName: z
      .string()
      .regex(/^[A-Za-z0-9/_+=.@-]{1,512}$/)
      .default("errtraq-dsn"),
    publicIngestUrl: configReference(ingestPublicUrl).optional(),
    publicApiUrl: configReference(apiPublicOrigin).optional(),
    /**
     * Origins allowed to call the API from a browser when the UI is hosted elsewhere. The
     * application adds the CORS headers to `/api/0/*` (a Worker has no URL-level CORS); delivered
     * as ERRTRAQ_API_CORS_ORIGINS to the API Worker. The bundled UI is same origin and needs none.
     */
    apiCorsOrigins: configReference(
      z.array(corsOrigin).min(1).max(20),
    ).optional(),
    /**
     * Serve the web UI as Workers static assets of the API Worker: same origin as the API.
     * Cloudflare answers a file request from the assets without running the Worker; the Worker
     * answers `/` and the navigations to application routes with the shell Terraform rendered with
     * the settings the stack implies (`uiConfigOf`; references must be variables). The API role
     * needs a Worker of its own (add it to `split`).
     */
    ui: z.strictObject(uiBlockFields).optional(),
    /**
     * The token issuer (TI-c, `TOKEN_ISSUER_DESIGN.md`): the `issuer` role's policy, namely the
     * issuer's own origin (`publicUrl`: a literal or a stack variable, and equal to the
     * `exposure.issuer` route), the token lifetimes and the client registry. Required with the
     * `issuer` role and invalid without it. It needs an `issuers` entry with preset `errtraq`
     * whose `jwks` lists the signer's public key (a variable holding the output of
     * `errtraq keys public`: Workers have no KMS, so the signer is a `signer-secret` Worker
     * secret). Delivered as ERRTRAQ_ISSUER_CONFIG (JSON) to the issuer Worker only.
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
     * OIDC Bearer JWT sign-in: claims map to an organization and scopes through `grants`; the
     * `errtraq` preset takes the public keys of `errtraq token mint` inline. Delivered as
     * ERRTRAQ_AUTH_CONFIG (JSON) to the API Worker; only `variable` references, and only for
     * issuer, audience, signer and team. Without sign-in settings every API request is refused.
     */
    issuers: z.custom<AuthSettingsInput["issuers"]>(Array.isArray).optional(),
    /**
     * Identity asserted by a proxy in front of the API (Cloudflare Access and the other signed
     * assertion presets). Plain identity headers are refused: the shared secret would sit in a
     * Worker variable, and the Worker is reachable without the proxy.
     */
    proxyAuth: z.custom<AuthSettingsInput["proxy"]>(isObject).optional(),
  })
  .superRefine((config, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    const problem = authSettingsProblem(config);
    if (problem) issue(problem);
    else if (hasAuthSettings(config) && !config.http.includes("api"))
      issue("issuers and proxyAuth need the api role exposed over HTTP");
    else if (authConfigBytes(config) > MAX_ENV_VALUE_BYTES)
      issue(
        `The sign-in settings serialize to more than ${MAX_ENV_VALUE_BYTES} bytes; Workers limit one variable to 5 KB`,
      );
    const ui = uiConfigProblem(config);
    if (ui) issue(ui);
    const issuerRole = config.roles.includes("issuer");
    if (issuerRole !== (config.tokenIssuer !== undefined))
      issue(
        "tokenIssuer is required with the issuer role and invalid without it",
      );
    if (issuerRole && config.tokenIssuer !== undefined) {
      const issuerProblem = tokenIssuerProblem(config, { mtls: true });
      if (issuerProblem) issue(issuerProblem);
      else if (
        deliveredIssuerConfigBytes(deliveredIssuerConfig(config)) >
        MAX_ISSUER_CONFIG_BYTES
      )
        issue(
          `tokenIssuer serializes to more than ${MAX_ISSUER_CONFIG_BYTES} bytes; use fewer clients or smaller key sets`,
        );
    }
    // A literal origin must be the route the Worker is actually served on.
    const issuerRoute = config.exposure.issuer;
    const issuerUrl = isObject(config.tokenIssuer)
      ? config.tokenIssuer.publicUrl
      : undefined;
    if (
      issuerRoute &&
      "hostname" in issuerRoute &&
      typeof issuerUrl === "string" &&
      issuerUrl !== `https://${issuerRoute.hostname}`
    )
      issue(
        `tokenIssuer.publicUrl must be https://${issuerRoute.hostname}, the issuer Worker's route`,
      );
    if (config.apiCorsOrigins !== undefined && !config.http.includes("api"))
      issue("apiCorsOrigins needs the api role exposed over HTTP");
    else if (
      Array.isArray(config.apiCorsOrigins) &&
      new TextEncoder().encode(JSON.stringify(config.apiCorsOrigins)).length >
        MAX_ENV_VALUE_BYTES
    )
      issue(
        `apiCorsOrigins serialize to more than ${MAX_ENV_VALUE_BYTES} bytes; Workers limit one variable to 5 KB`,
      );
    if (config.ui) {
      if (!config.http.includes("api") || !config.roles.includes("api"))
        issue("ui requires the api role exposed over HTTP");
      else if (!config.split.includes("api"))
        issue(
          'ui needs the api role in a Worker of its own: the assets belong to one script and its hostname, and ingest (SDK clients on public routes) must not share them; add "api" to split',
        );
    }
    if (
      isObject(config.proxyAuth) &&
      (config.proxyAuth as { kind?: unknown }).kind === "unsigned"
    )
      issue(
        "Unsigned identity headers are not supported on Cloudflare: the shared secret would sit in a Worker variable and the Worker is reachable without the proxy; use a signed assertion preset",
      );
    // The Access assertion is honoured on the API's own hostname only, so the API needs one.
    if (
      usesAccess(config.proxyAuth) &&
      config.http.includes("api") &&
      config.exposure.api &&
      !accessHostnames(config).length
    )
      issue(
        "proxyAuth with the cloudflare-access preset needs exposure.api to be a custom domain (hostname and zoneId) covered by the Access application: a workers.dev host cannot be the Access hostname, and a Worker honours the Access assertion on that hostname only; use a custom domain or sign in with issuers",
      );
    for (const name of config.http)
      if (!config.roles.includes(name))
        issue(`http names the ${name} role, which is not in roles`);
    // The issuer and release roles always have their own origin: exposed whether or not http says so.
    if (config.roles.includes("issuer") && !config.exposure.issuer)
      issue(
        "exposure.issuer is required: the issuer role is served over HTTP and a Worker has no route until one is named",
      );
    if (config.roles.includes("release") && !config.exposure.release)
      issue(
        "exposure.release is required: the release role is served over HTTP and a Worker has no route until one is named",
      );
    // CI cannot pass Cloudflare Access: the release host must stay outside the application that covers the API.
    const releaseRoute = config.exposure.release;
    if (
      usesAccess(config.proxyAuth) &&
      releaseRoute &&
      "hostname" in releaseRoute &&
      accessHostnames(config).includes(releaseRoute.hostname)
    )
      issue(
        "exposure.release must not be the API's hostname: the release host stays outside Cloudflare Access, which CI cannot pass (it authenticates with a Bearer token)",
      );
    for (const name of ["ingest", "api", "issuer", "release"] as const)
      if (config.http.includes(name) && !config.exposure[name])
        issue(
          `exposure.${name} is required: the ${name} role is served over HTTP and a Worker has no route until one is named`,
        );
    if (config.exposure.bootstrap && !config.roles.includes("bootstrap"))
      issue("exposure.bootstrap needs the bootstrap role");
    for (const name of ["ingest", "api", "issuer", "release"] as const)
      if (
        config.exposure[name] &&
        !config.http.includes(name) &&
        !(
          (name === "issuer" || name === "release") &&
          config.roles.includes(name)
        )
      )
        issue(`exposure.${name} needs ${name} in http`);
    // Two HTTP roles in one Worker share its routes, so they must agree on how it is reached.
    const grouped = (name: "ingest" | "api") =>
      config.roles.includes(name) && !config.split.includes(name);
    if (
      grouped("ingest") &&
      grouped("api") &&
      JSON.stringify(config.exposure.ingest) !==
        JSON.stringify(config.exposure.api)
    )
      issue(
        "ingest and api share one Worker and must have the same exposure; add one of them to split",
      );
  })
  .transform((config) => ({
    ...config,
    // The issuer and release roles always have their own origin.
    http: [
      ...config.http,
      ...(["issuer", "release"] as const).filter(
        (name) => config.roles.includes(name) && !config.http.includes(name),
      ),
    ],
  }));
export type Config = z.input<typeof configSchema>;
type Resolved = z.output<typeof configSchema>;

export const manifest: PlatformManifest = {
  id: "cloudflare",
  kind: "platform",
  configSchema,
  capabilities: {},
  runtimes: ["workers"],
  requires: [],
  runtime: "workers",
  compute: "function",
  maxStackNameLength: MAX_STACK_NAME_LENGTH,
  stackNameStartsWithLetter: true,
  // No filesystem and no ambient credentials: resources arrive as bindings.
  provides: [],
  // A Worker either has a binding or not; scoped grants are rejected, not simulated.
  authorization: "bindings",
  bindingAuthorization: "presence",
  // Secret values (the bootstrap token, the erasure peppers) are set on the script outside Terraform.
  valueSecrets: "external",
  queueTriggerExtrasSchema,
  bindingKinds: ["env", "secret", "platform"],
  secretReference: {
    pattern: SECRET_BINDING_NAME_PATTERN,
    description:
      "the name of a Worker secret: letters, digits and underscores, starting with a letter, at most 64 characters",
  },
  configReferenceKinds: ["env", "variable"],
  deliversConfigBindings: true,
  deliversIngestRateLimit: true,
  infrastructureConfigReferences: {
    logLevel: "string",
    publicIngestUrl: "string",
    publicApiUrl: "string",
    "issuers.issuer": "string",
    "issuers.audience": "string",
    "issuers.jwks": "json",
    "tokenIssuer.publicUrl": "string",
    "proxyAuth.issuer": "string",
    "proxyAuth.audience": "string",
    "proxyAuth.signer": "string",
    "proxyAuth.team": "string",
    apiCorsOrigins: "string[]",
  },
  // No groupedRecordQueues: Cloudflare Queues gives no ordering, so grouped recording is never the
  // default, and queue-cf declares `grouping: "none"`, which validation rejects for a grouped stack.
  // Redeliveries let the consumer acknowledge a missing claim a few times before dead-lettering.
  minQueueDlqAttempts: CONSUMER_MAX_MISSING_ATTEMPTS,
  // The native archive (M6k5): the `archive` role is a Worker of its own (queue consumer for
  // `archive.project`, planner and housekeeping on cron). Validation adds the role and these
  // settings for a stack that selects an archive; a Worker has no memory or timeout setting, so
  // only the CPU time of a batch write is raised (the 5-minute maximum of a paid plan).
  supportsArchive: true,
  // M7d: the `notifier` role is a Worker of its own (queue consumer for `notifications`).
  supportsAlerts: true,
  // TI-c: the `issuer` role is a Worker of its own on its own route, signing with a Worker secret.
  supportsIssuer: true,
  // R2b: the `release` role is a Worker of its own on its own route, outside Cloudflare Access.
  supportsRelease: true,
  notifierRoleSettings: {},
  archiveRoleSettings: { cpuMs: ARCHIVE_CPU_MS },
  reservedBindings: [
    LOG_LEVEL_ENV,
    INGEST_RATE_LIMIT_ENV,
    PUBLIC_INGEST_URL_ENV,
    PUBLIC_API_URL_ENV,
    RELEASE_URL_ENV,
    AUTH_CONFIG_ENV,
    ISSUER_CONFIG_ENV,
    API_CORS_ORIGINS_ENV,
    PROXY_HOSTNAMES_ENV,
    UI_ASSETS_SHA256_ENV,
    UI_SHELL_ENV,
    BOOTSTRAP_TOKEN_ENV,
  ],
};
/** Only variable references can reach the module; an environment reference has no meaning there. */
/** The UI settings Terraform renders into the shell; references must be variables. */
function uiConfigInput(config: Config): InfraValue {
  const ui = uiConfigOf(config);
  assertVariableReferencesOnly(ui, "ui");
  return ui as unknown as InfraValue;
}
function assertVariableReferencesOnly(value: unknown, path: string): void {
  if (isEnvRef(value))
    throw new Error(
      `${path}: only variable references are supported in issuers, proxyAuth and the UI settings on Cloudflare`,
    );
  if (Array.isArray(value))
    value.forEach((item, i) => {
      assertVariableReferencesOnly(item, `${path}.${i}`);
    });
  else if (isObject(value) && !isVariableRef(value) && !isOutputRef(value))
    for (const [key, item] of Object.entries(value))
      assertVariableReferencesOnly(item, `${path}.${key}`);
}
/** The module input for the sign-in settings; the module delivers it as a variable of the API Worker. */
function authConfigInput(
  config: Resolved,
): Record<string, InfraValue> | undefined {
  if (!hasAuthSettings(config)) return undefined;
  assertVariableReferencesOnly(config.issuers, "issuers");
  assertVariableReferencesOnly(config.proxyAuth, "proxyAuth");
  return {
    ...(config.issuers === undefined
      ? {}
      : { issuers: config.issuers as InfraValue }),
    ...(config.proxyAuth === undefined
      ? {}
      : { proxy: config.proxyAuth as InfraValue }),
  };
}

type Fn = DeploymentFunction<Settings>;
/** Binding groups of a script; the module renders each as the matching provider binding type. */
const PLATFORM_GROUPS = {
  d1: "d1",
  hyperdrive: "hyperdrive",
  r2: "r2",
  queue: "queues",
} as const;
function bindingGroups(
  fn: Fn,
): Record<"d1" | "hyperdrive" | "r2" | "queues", Record<string, InfraValue>> {
  const groups: Record<
    "d1" | "hyperdrive" | "r2" | "queues",
    Record<string, InfraValue>
  > = {
    d1: {},
    hyperdrive: {},
    r2: {},
    queues: {},
  };
  for (const item of fn.platformBindings) {
    const type = item.binding.platformType;
    const group =
      type && Object.hasOwn(PLATFORM_GROUPS, type)
        ? PLATFORM_GROUPS[type as keyof typeof PLATFORM_GROUPS]
        : undefined;
    if (!group)
      throw new Error(
        `Unsupported Cloudflare binding type ${type} (binding ${item.binding.name})`,
      );
    groups[group][item.binding.name] = item.binding.value;
  }
  return groups;
}
/** Names of the secret_text bindings the operator sets on a script; sorted and distinct. */
function secretNames(fn: Fn): string[] {
  const names = new Set<string>();
  for (const item of fn.secretBindings) {
    if (item.binding.secretDelivery !== "value")
      throw new Error(
        `Secret binding ${item.binding.name} must be delivered as a value on Cloudflare: a Worker cannot dereference a secret-store identifier`,
      );
    names.add(item.binding.name);
  }
  // Stack-level secrets (the erasure peppers and suppression secret) are read through the
  // secret source by identifier; on Workers the identifier is the secret_text binding name.
  for (const item of fn.secretReads) {
    const identifier = item.identifier;
    if (typeof identifier !== "string" || !SECRET_BINDING_NAME.test(identifier))
      throw new Error(
        `Secret identifier for ${item.bindingName} must be a literal Worker secret name (letters, digits and underscores, starting with a letter) on Cloudflare`,
      );
    if (manifest.reservedBindings.includes(identifier))
      throw new Error(`Secret name ${identifier} is reserved by the platform`);
    names.add(identifier);
  }
  if (fn.roles.includes("bootstrap")) names.add(BOOTSTRAP_TOKEN_ENV);
  return [...names].sort();
}
function exposureInput(fn: Fn, config: Resolved): Record<string, InfraValue> {
  const roles = fn.roles.filter(
    (name): name is "ingest" | "api" | "bootstrap" | "issuer" | "release" =>
      name === "bootstrap" ||
      ((name === "ingest" ||
        name === "api" ||
        name === "issuer" ||
        name === "release") &&
        fn.http.includes(name)),
  );
  const chosen = roles
    .map((name) => config.exposure[name])
    .find((item) => item !== undefined);
  if (!chosen) return { kind: "none" };
  if ("workersDevSubdomain" in chosen)
    return { kind: "workers_dev", subdomain: chosen.workersDevSubdomain };
  return {
    kind: "custom_domain",
    hostname: chosen.hostname,
    zone_id: chosen.zoneId,
  };
}
function functionInput(
  fn: Fn,
  config: Resolved,
  deadLetters: readonly string[],
): Record<string, InfraValue> {
  const settings = fn.settings;
  const groups = bindingGroups(fn);
  // The cron Worker watches the dead-letter queues (see DEAD_LETTER_BINDING_PREFIX); no other
  // Worker holds a binding to one.
  if (fn.roles.includes("cron"))
    for (const physical of deadLetters)
      groups.queues[deadLetterBindingName(physical)] = output(
        "queue",
        "queues",
        physical,
        "dlq_name",
      );
  const vars: Record<string, InfraValue> = Object.fromEntries(
    fn.envBindings.map((item) => [item.binding.name, item.binding.value]),
  );
  vars[LOG_LEVEL_ENV] = config.logLevel;
  if (fn.http.includes("api")) {
    if (config.publicIngestUrl)
      vars[PUBLIC_INGEST_URL_ENV] = config.publicIngestUrl;
    // A literal list: the hostname is already literal in `exposure`, never a reference.
    if (usesAccess(config.proxyAuth))
      vars[PROXY_HOSTNAMES_ENV] = JSON.stringify(accessHostnames(config));
  }
  // The notifier builds issue links with the public API origin too.
  if (
    config.publicApiUrl &&
    (fn.http.includes("api") || fn.roles.includes("notifier"))
  )
    vars[PUBLIC_API_URL_ENV] = config.publicApiUrl;
  const secrets = secretNames(fn);
  const total =
    Object.keys(vars).length +
    secrets.length +
    Object.keys(groups.d1).length +
    Object.keys(groups.hyperdrive).length +
    Object.keys(groups.r2).length +
    Object.keys(groups.queues).length;
  if (total > MAX_BINDINGS)
    throw new Error(
      `The ${fn.id} Worker would have ${total} bindings; Workers allow ${MAX_BINDINGS}`,
    );
  return {
    roles: fn.roles,
    http: fn.http,
    artifact: fn.artifact,
    cpu_ms: settings.cpuMs ?? null,
    subrequests: settings.subrequests ?? null,
    exposure: exposureInput(fn, config),
    vars,
    d1: groups.d1,
    // Only a Worker that holds one: other stacks' generated files stay as they were.
    ...(Object.keys(groups.hyperdrive).length
      ? { hyperdrive: groups.hyperdrive }
      : {}),
    r2: groups.r2,
    queues: groups.queues,
    secret_names: secrets,
    // Only the Worker that serves the API gets the UI; the module finds the files next to the build.
    ...(config.ui && fn.http.includes("api") && fn.roles.includes("api")
      ? {
          assets: {
            html_handling: "auto-trailing-slash",
            not_found_handling: "none",
            run_worker_first: [...UI_WORKER_FIRST_ROUTES],
            headers: UI_ASSET_HEADERS,
          },
        }
      : {}),
  };
}
const DEFAULT_BATCH_WAIT_SEC = 5;
export const infra: InfraDescriptor<Config, Settings> = {
  module: {
    // The HCL module is infra/modules/cloudflare/worker-app; this descriptor is its contract.
    provider: "cloudflare",
    component: "worker-app",
    outputs: {
      ingest_url: "string",
      api_url: "string",
      bootstrap_url: "string",
      issuer_url: "string",
      release_url: "string",
      script_names: { map: "string" },
      secret_names: { map: "string[]" },
    },
  },
  inputs: (input, deployment): Record<string, InfraValue> => {
    const config = configSchema.parse(input);
    for (const value of [config.publicIngestUrl, config.publicApiUrl])
      if (isEnvRef(value))
        throw new Error(
          "Only variable references are supported for public URLs on Cloudflare",
        );
    const authConfig = authConfigInput(config);
    const issuerFunction = deployment.functions.find((fn) =>
      fn.roles.includes("issuer"),
    );
    if (issuerFunction && issuerFunction.roles.length !== 1)
      throw new Error("The issuer role needs a Worker of its own");
    const releaseFunction = deployment.functions.find((fn) =>
      fn.roles.includes("release"),
    );
    if (releaseFunction && releaseFunction.roles.length !== 1)
      throw new Error("The release role needs a Worker of its own");
    if (
      config.ui &&
      !deployment.functions.some(
        (fn) => fn.http.includes("api") && fn.roles.includes("api"),
      )
    )
      throw new Error("ui needs the api role exposed over HTTP");
    if (config.apiCorsOrigins !== undefined)
      assertVariableReferencesOnly(config.apiCorsOrigins, "apiCorsOrigins");
    // The physical queues that dead-letter (one binding each on the cron Worker).
    const deadLetterQueues = [
      ...new Set(
        deployment.triggers.flatMap((trigger) =>
          trigger.kind === "queue" && trigger.settings.dlq?.enabled === true
            ? [trigger.physical]
            : [],
        ),
      ),
    ].sort();
    return {
      name: stackValue("name"),
      account_id: config.accountId,
      ...(authConfig ? { auth_config: authConfig } : {}),
      // Terraform renders the UI's shell from these (ui-shell.tf) for the Worker with the assets.
      ...(config.ui
        ? {
            ui_config: uiConfigInput(config),
            ui_shell_template_sha256: buildValue("ui-shell-template-sha256"),
          }
        : {}),
      ...(issuerFunction
        ? {
            issuer_config: deliveredIssuerConfig(
              config,
            ) as unknown as InfraValue,
          }
        : {}),
      ...(config.apiCorsOrigins
        ? { api_cors_origins: config.apiCorsOrigins as InfraValue }
        : {}),
      compatibility_date: config.compatibilityDate,
      functions: Object.fromEntries(
        deployment.functions.map((fn) => [
          fn.id,
          functionInput(fn, config, deadLetterQueues),
        ]),
      ),
      // The module attaches each consumer beside the script: a consumer needs an existing script,
      // and the queue module cannot depend on this one without a module cycle.
      queue_consumers: Object.fromEntries(
        deployment.triggers
          .filter((trigger) => trigger.kind === "queue")
          .map((trigger) => {
            const extras = queueTriggerExtrasSchema.parse(
              trigger.settings.extras ?? {
                maxBatchWaitSec: DEFAULT_BATCH_WAIT_SEC,
              },
            );
            const dlq = trigger.settings.dlq?.enabled === true;
            if (!isOutputRef(trigger.resource))
              throw new Error(
                `Queue ${trigger.physical} must be a module output reference on Cloudflare`,
              );
            const attempts =
              extras.maxDeliveryAttempts ??
              trigger.settings.dlq?.maxReceiveCount ??
              CONSUMER_MAX_MISSING_ATTEMPTS;
            return [
              trigger.physical,
              {
                function_id: trigger.functionId,
                queue_id: output("queue", "queues", trigger.physical, "id"),
                queue_name: trigger.resource,
                dlq_name: dlq
                  ? output("queue", "queues", trigger.physical, "dlq_name")
                  : null,
                batch_size: trigger.settings.batchSize ?? 10,
                max_batch_wait_sec: extras.maxBatchWaitSec,
                max_concurrency: trigger.settings.maxConcurrency ?? null,
                max_retries: attempts - 1,
                retry_delay_sec: extras.retryDelaySec ?? null,
              },
            ];
          }),
      ),
      // One cron trigger resource per script, listing its distinct schedules; the handler runs every
      // hosted job whose schedule matches the fired expression.
      cron_schedules: Object.fromEntries(
        deployment.functions.flatMap((fn) => {
          const schedules = [
            ...new Set(
              deployment.triggers.flatMap((trigger) =>
                trigger.kind === "cron" && trigger.functionId === fn.id
                  ? [trigger.schedule]
                  : [],
              ),
            ),
          ].sort();
          return schedules.length ? [[fn.id, schedules]] : [];
        }),
      ),
    };
  },
  bindings: [],
  capabilities: {},
  resources: {},
};

export function cloudflare(config: Config): PlatformSelection {
  return {
    manifest,
    infra,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/errtraq-platform-cloudflare",
  };
}
