import {
  ARCHIVE_ROLE_DEFAULTS,
  type AuthSettingsInput,
  authSettingsProblem,
  buildValue,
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
  uiBlockFields,
  uiConfigOf,
  uiConfigProblem,
  withoutReferences,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import { SECRET_IDENTIFIER_PATTERN } from "./secret-reference.js";

/** Env binding names the platform delivers to every function that needs them. */
export const OIDC_AUDIENCE_ENV = "ERRTRAQ_OIDC_AUDIENCE";
export const PUSH_SERVICE_ACCOUNT_ENV = "ERRTRAQ_PUSH_SERVICE_ACCOUNT";
export const SCHEDULER_SERVICE_ACCOUNT_ENV =
  "ERRTRAQ_SCHEDULER_SERVICE_ACCOUNT";
export const INGEST_RATE_LIMIT_ENV = "ERRTRAQ_INGEST_RATE_LIMIT";
export const LOG_LEVEL_ENV = "ERRTRAQ_LOG_LEVEL";
export const BOOTSTRAP_SECRET_ENV = "ERRTRAQ_BOOTSTRAP_SECRET_NAME";
/** Delivered to the API service only; the same names the AWS Lambda platform uses. */
export const PUBLIC_API_URL_ENV = "ERRTRAQ_PUBLIC_API_URL";
export const PUBLIC_INGEST_URL_ENV = "ERRTRAQ_PUBLIC_INGEST_URL";
export const AUTH_CONFIG_ENV = "ERRTRAQ_AUTH_CONFIG";
/** Delivered to the API service: the origin of the `release` role (R2b), named in its refusals. */
export const RELEASE_URL_ENV = "ERRTRAQ_RELEASE_URL";
/**
 * Defaults of the release role: assembling a bundle reads up to 32 MiB of chunks, concatenates
 * them and writes the result, so it gets more time and memory than the API's 30 s and 512 MB.
 */
export const RELEASE_ROLE_DEFAULTS = { timeoutSec: 120, memoryMb: 1024 };
/** JSON array of exact origins; the application adds the CORS headers (Cloud Run has no URL-level CORS). */
export const API_CORS_ORIGINS_ENV = "ERRTRAQ_API_CORS_ORIGINS";
/** Directory of the built UI inside the image; `errtraq build` copies the UI there. */
export const UI_DIR_ENV = "ERRTRAQ_UI_DIR";
export const UI_IMAGE_DIRECTORY = "/app/ui";
/**
 * The web front (`ui.service: "web"`): a service of its own that serves the UI and forwards
 * `/api/0/*` to the API service, whose URL it receives here. Its bundle is `/app/web/index.mjs`, so no
 * function may be called `web`.
 */
export const WEB_API_URL_ENV = "ERRTRAQ_WEB_API_URL";
export const WEB_FRONT_ID = "web";
/**
 * Cloud Run limits one environment variable to 32 KB and a container to 1000 of them
 * (https://docs.cloud.google.com/run/quotas); there is no total limit, unlike Lambda's 4 KB.
 */
export const MAX_ENV_VALUE_BYTES = 32768;
export const MAX_ENV_COUNT = 1000;
/** The sign-in settings are one variable; keep a margin under the per-variable limit. */
export const MAX_AUTH_CONFIG_BYTES = 30720;
/** Internal routes of every function; the path carries what the platform needs to dispatch. */
export const PUSH_ROUTE_PREFIX = "/_errtraq/push/";
export const CRON_ROUTE_PREFIX = "/_errtraq/cron/";
export const BOOTSTRAP_ROUTE = "/_errtraq/bootstrap";
export const HEALTH_ROUTE = "/_errtraq/health";

/**
 * Provisional limits and defaults (GCP_PLAN D1, D2, D12 await the owner). Each is one value here
 * so a different answer is a local change.
 */
/** Service account ids are 6 to 30 characters; `<stack>-<function id>` must fit unless the module shortens it. */
export const MAX_STACK_NAME_LENGTH = 20;
/** Default request timeout of the `archive` service: the largest one whose six-fold queue visibility fits Pub/Sub's 600 s. */
export const ARCHIVE_TIMEOUT_SEC = 100;
export const FUNCTION_DEFAULTS = {
  memoryMb: 512,
  cpu: 1,
  timeoutSec: 30,
  /** Concurrent requests per instance. HTTP roles are mostly waiting on I/O. */
  concurrency: 80,
  /** Consumers carry one message per request; keep the per-instance fan-out modest. */
  consumerConcurrency: 8,
  /** Scheduled jobs and the bootstrap run alone on an instance, like a Lambda invocation. */
  singleConcurrency: 1,
  minInstances: 0,
  /** Caps scale-out so Firestore and Cloud SQL connections stay bounded (GCP_PLAN 5.5). */
  maxInstances: 20,
  /** Six separate roles at two instances and four connections use at most 48 pool slots. */
  cloudSqlMaxInstances: 2,
  ingress: "all",
  vpcEgress: "private-ranges-only",
} as const;
/** The web front serves files and forwards requests: it holds no adapter, so it needs little memory. */
export const WEB_FRONT_DEFAULTS = { memoryMb: 256 } as const;
/** Node base image of the container; the Node 22 lineage the standalone image uses. */
/** Node 26, matching the default Lambda runtime (`nodejs26.x`); bundles target `node26`. */
export const CLOUD_RUN_NODE_IMAGE = "node:26.13.1-bookworm-slim";
export const CLOUD_RUN_ESBUILD_TARGET = "node26";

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
  "release",
]);
/**
 * An IAM member that may invoke the bootstrap service. Only named principals: `allUsers` and
 * `allAuthenticatedUsers` would expose a service that runs migrations and runs bootstrap.
 */
export const OPERATOR_MEMBER =
  /^(?:(?:user|group|serviceAccount):[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|domain:[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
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
/** The public origin of the API: scheme and host (and port) only. */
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
/** Placeholder audience used only to validate a `google-iap` proxy whose audience the module fills in. */
const IAP_AUDIENCE_PLACEHOLDER = "/projects/0/locations/region/services/api";
/** The sign-in settings as validated at stack time: `iap` supplies the missing IAP audience. */
function authForValidation(config: {
  issuers?: unknown;
  oidc?: unknown;
  proxyAuth?: unknown;
  iap?: unknown;
}) {
  const proxy = config.proxyAuth;
  if (
    config.iap !== undefined &&
    isObject(proxy) &&
    proxy.preset === "google-iap" &&
    proxy.audience === undefined
  )
    return {
      ...config,
      proxyAuth: { ...proxy, audience: IAP_AUDIENCE_PLACEHOLDER },
    };
  return config;
}
/** JSON size of the sign-in settings, with each config reference counted as a placeholder. */
function authConfigBytes(config: {
  issuers?: unknown;
  oidc?: unknown;
  proxyAuth?: unknown;
}): number {
  const { value } = withoutReferences(rawAuthSettings(config));
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
const accountId = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
/** An image pinned by digest (literals only; a stack variable may carry any reference). */
export const IMAGE_REFERENCE =
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;
const settings = z.strictObject({
  memoryMb: z.number().int().min(128).max(32768).optional(),
  cpu: z.number().min(0.08).max(8).optional(),
  timeoutSec: z.number().int().min(1).max(3600).optional(),
  concurrency: z.number().int().min(1).max(1000).optional(),
  minInstances: z.number().int().min(0).max(1000).optional(),
  maxInstances: z.number().int().min(1).max(1000).optional(),
  ingress: z
    .enum(["all", "internal", "internal-and-cloud-load-balancing"])
    .optional(),
  vpcEgress: z.enum(["private-ranges-only", "all-traffic"]).optional(),
});
const networkReference = <T extends z.ZodType>(schema: T) =>
  z.union([configReference(schema), z.custom<OutputRef>(isOutputRef)]);
export const configSchema = z
  .strictObject({
    /** Required, never defaulted (D8). */
    projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    /** Required, never defaulted (D7). */
    region: z.string().regex(/^[a-z]+-[a-z]+[0-9]+$/),
    roles: z.array(role).min(1).default(["ingest", "api", "consumer", "cron"]),
    split: z.array(role).default(["ingest", "api", "consumer", "cron"]),
    http: z
      .array(z.enum(["ingest", "api", "issuer", "release"]))
      .default(["ingest", "api"]),
    settings: z.partialRecord(role, settings).default({}),
    /** Container image of every function (built by `errtraq build`, pushed by the operator, D12). */
    image: configReference(z.string().regex(IMAGE_REFERENCE)),
    /** Logging threshold, delivered by Terraform to every service. */
    logLevel: z
      .union([
        z.enum(["debug", "info", "warn", "error"]),
        z.custom<import("@moriyoshi/errtraq-core").VariableRef>(isVariableRef),
      ])
      .default("info"),
    /**
     * Optional Direct VPC egress network; per-role `vpcEgress` selects how much traffic uses it. Each
     * value is a literal, a stack variable, or a module output (a stack-created network,
     * `output("kv", "network")` and `output("kv", "subnetwork")`; an output never reaches runtime).
     */
    vpc: z
      .strictObject({
        network: networkReference(z.string().min(1)),
        subnetwork: networkReference(z.string().min(1)),
      })
      .optional(),
    /**
     * Which services join `vpc`. `all` (default): every service. `required`: only the services that
     * hold an adapter that needs the VPC (it declares `requires: ["vpc"]`, for example Memorystore) when
     * any does, so the rest keep their default internet egress without Cloud NAT; when none does, every
     * service joins.
     */
    vpcAttach: z.enum(["all", "required"]).default("all"),
    rateLimit: z.number().int().positive().safe().nullable().default(60),
    /**
     * The audience of the OIDC tokens Pub/Sub and Cloud Scheduler attach. Not a URL: Cloud Run's
     * own check accepts it through the service's custom audiences, and the handler verifies it
     * again. Fixed here so the function does not depend on its own URL (a module cycle).
     */
    oidcAudience: z.string().min(1).max(256).default("errtraq-push"),
    /** Account ids (not emails) of the invoker identities the platform module creates. */
    pushServiceAccountId: accountId.optional(),
    schedulerServiceAccountId: accountId.optional(),
    cronRetryCount: z.number().int().min(0).max(5).default(3),
    /** Secret Manager secret id the optional `bootstrap` role creates (the DSN). */
    bootstrapSecretName: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,255}$/)
      .optional(),
    /**
     * IAM members (`user:`, `group:`, `serviceAccount:`, `domain:`) granted `roles/run.invoker` on
     * the private bootstrap service. Empty leaves the service invocable by nobody.
     */
    operatorMembers: z.array(z.string().regex(OPERATOR_MEMBER)).default([]),
    /**
     * The URL clients send events to (a custom domain in front of the ingest service, or the
     * service URL once known). The API puts it into the DSNs of the key list. It must come from
     * the operator, a literal or a stack variable: the ingest service's own URL output would put
     * the API service's environment in a cycle with it. Absent, the key list has no `dsn`.
     */
    publicIngestUrl: configReference(ingestPublicUrl).optional(),
    /**
     * The origin clients reach the API (and the UI) at, for `Link` headers, issue permalinks and
     * the chunk-upload URL. Behind a custom domain the service URL is not it, and request headers
     * are never trusted for this. Absent, the request URL is used. A literal or a stack variable.
     */
    publicApiUrl: configReference(apiPublicOrigin).optional(),
    /**
     * The origin of the `release` role (`https://release.example.com`), delivered to the API so it
     * answers a release-surface write with a 403 naming it. Only the operator can supply it, a
     * literal or a stack variable (a custom domain, or the release service URL once the first
     * apply has printed `release_url`): the service resource that holds the API's environment
     * would reference itself through the release service's `uri` (a Terraform cycle). Absent, the
     * API still refuses those writes (it holds no blob write grant) without naming a URL. Invalid
     * without the `release` role.
     */
    releaseUrl: configReference(apiPublicOrigin).optional(),
    /**
     * Origins allowed to call the API from a browser when the UI is hosted elsewhere. The
     * application adds the CORS headers to `/api/0/*` only (Cloud Run has no URL-level CORS). It
     * still needs the api role in a service without ingest, like every browser-facing setting (see
     * the check below). The bundled UI is same origin and needs none.
     */
    apiCorsOrigins: configReference(
      z.array(corsOrigin).min(1).max(20),
    ).optional(),
    /**
     * Serve the built web UI (a directory with `index.html`, relative to the stack file); `errtraq
     * build` copies it into the image and it is served with the same rules as the standalone server.
     * `service: "api"` (default): from the API service itself. One origin, no CORS, and scale to zero
     * keeps the idle cost at nothing. `service: "web"`: from a web front of its own (`<name>-web`)
     * that forwards `/api/0/*` to the API service. `iap` then guards the web front only, and the API
     * service stays public, so Bearer JWT clients (`sentry-cli`, CI, machine clients) reach it while
     * people sign in through IAP; the API trusts IAP's assertion for the web front's audience.
     * `publicUrl` is the web front's origin for links meant for people (alert notifications);
     * absent, the module derives its run.app URL. `settings` sizes the web front's container.
     */
    ui: z
      .strictObject({
        ...uiBlockFields,
        service: z.enum(["api", "web"]).default("api"),
        publicUrl: configReference(apiPublicOrigin).optional(),
        settings: settings
          .pick({
            memoryMb: true,
            cpu: true,
            timeoutSec: true,
            concurrency: true,
            minInstances: true,
            maxInstances: true,
          })
          .optional(),
      })
      .refine(
        (ui) =>
          ui.service === "web" ||
          (ui.publicUrl === undefined && ui.settings === undefined),
        {
          message:
            'ui.publicUrl and ui.settings apply to the web front only (service: "web")',
        },
      )
      .optional(),
    /**
     * OIDC Bearer JWT sign-in: claims map to an organization and scopes through `grants`.
     * Delivered as ERRTRAQ_AUTH_CONFIG (JSON); only `variable` references, and only for issuer,
     * audience, signer and team. The API service needs egress to the IdP unless `jwks` is inline.
     */
    issuers: z.custom<AuthSettingsInput["issuers"]>(Array.isArray).optional(),
    /** @deprecated Use `issuers`; accepted as a one-element list. */
    oidc: z.custom<AuthSettingsInput["oidc"]>(isObject).optional(),
    /**
     * The token issuer (TI-c, `TOKEN_ISSUER_DESIGN.md`): the `issuer` role's policy, namely the
     * issuer's own origin (`publicUrl`, the assertion audience: a literal or a stack variable,
     * because the service URL is only known after the deploy), the token lifetimes and the client
     * registry. Required with the `issuer` role and invalid without it. It needs an `issuers` entry
     * with preset `errtraq` whose `jwks` lists the signer's public key (`signerPublicJwks()` for a
     * KMS signer). Delivered as ERRTRAQ_ISSUER_CONFIG (JSON) to the issuer service only.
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
     * a service with invoker IAM disabled is reachable without the proxy.
     */
    proxyAuth: z.custom<AuthSettingsInput["proxy"]>(isObject).optional(),
    /**
     * Identity-Aware Proxy directly on a Cloud Run service (no load balancer): the API service, or
     * the web front with `ui.service: "web"`. That service then requires IAP and run.invoker for the
     * IAP service agent instead of skipping the invoker check; `members` get
     * `roles/iap.httpsResourceAccessor`. Needs `proxyAuth` with the `google-iap` preset, whose
     * audience defaults to `/projects/<number>/locations/<region>/services/<service>` of that service.
     * IAP in front of a service blocks DSN clients, JWT API clients and Pub/Sub and Scheduler calls:
     * on the API service, the API must be a service of its own (`split` ingest, consumer and cron
     * away) and Bearer JWT clients cannot reach it; the web front keeps the API open to them.
     */
    iap: z
      .strictObject({
        members: z.array(z.string().regex(OPERATOR_MEMBER)).min(1).max(50),
      })
      .optional(),
  })
  .refine(
    (config) =>
      config.operatorMembers.length === 0 || config.roles.includes("bootstrap"),
    { message: "operatorMembers is only valid with the bootstrap role" },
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
        message: `tokenIssuer serializes to more than ${MAX_ISSUER_CONFIG_BYTES} bytes; use fewer clients or smaller key sets`,
      });
    if (config.iap)
      ctx.addIssue({
        code: "custom",
        message:
          "iap applies to the API service only; the issuer service is public (clients authenticate with private_key_jwt)",
      });
  })
  .superRefine((config, ctx) => {
    const release = config.roles.includes("release");
    if (config.releaseUrl !== undefined && !release)
      ctx.addIssue({
        code: "custom",
        message: "releaseUrl is invalid without the release role",
        path: ["releaseUrl"],
      });
    // CI reaches the service from outside the project's network.
    if (release && config.settings.release?.ingress === "internal")
      ctx.addIssue({
        code: "custom",
        message:
          'The release service must be reachable by CI (ingress "all" or "internal-and-cloud-load-balancing"), not "internal"',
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
  .superRefine((config, ctx) => {
    // Ingest authenticates DSN public keys from any origin: it needs a public invoker, public CORS
    // and cannot take part in IAP or OIDC. IAP, the invoker setting and ingress are per service,
    // not per path, so everything browser-facing needs the api role in a service without ingest.
    const grouped = (role: "ingest" | "api") =>
      config.roles.includes(role) && !config.split.includes(role);
    if (grouped("ingest") && grouped("api"))
      for (const [name, present] of [
        ["ui", config.ui !== undefined],
        ["iap", config.iap !== undefined],
        ["proxyAuth", config.proxyAuth !== undefined],
        ["oidc", config.oidc !== undefined],
        ["issuers", config.issuers !== undefined],
        ["apiCorsOrigins", config.apiCorsOrigins !== undefined],
      ] as const)
        if (present)
          ctx.addIssue({
            code: "custom",
            message: `${name} needs the api role in a service of its own: it shares one with ingest, whose SDK clients need a public invoker and public CORS (IAP, the invoker setting and ingress apply to a whole service); add "api" to split`,
          });
    const problem = authSettingsProblem(authForValidation(config));
    const signed = config.proxyAuth as unknown;
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (problem) issue(problem);
    else if (hasAuthSettings(config) && !config.http.includes("api"))
      issue(
        "issuers (or oidc) and proxyAuth need the api role exposed over HTTP",
      );
    else if (authConfigBytes(config) > MAX_AUTH_CONFIG_BYTES)
      issue(
        `The sign-in settings (issuers, oidc, proxyAuth) serialize to more than ${MAX_AUTH_CONFIG_BYTES} bytes; Cloud Run limits one environment variable to 32 KB`,
      );
    if (isObject(signed) && signed.kind === "unsigned")
      issue(
        "Unsigned identity headers are not supported on Cloud Run: a service with invoker IAM disabled is reachable without the proxy, and the shared secret would sit in the service environment; use a signed assertion preset",
      );
    if (
      config.ui &&
      (!config.http.includes("api") || !config.roles.includes("api"))
    )
      issue("ui requires the api role exposed over HTTP");
    const ui = uiConfigProblem(config);
    if (ui) issue(ui);
    if (config.apiCorsOrigins !== undefined && !config.http.includes("api"))
      issue("apiCorsOrigins needs the api role exposed over HTTP");
    if (config.iap) {
      if (!config.http.includes("api"))
        issue("iap needs the api role exposed over HTTP");
      if (
        !(
          isObject(signed) &&
          signed.kind === "signed" &&
          signed.preset === "google-iap"
        )
      )
        issue(
          'iap needs proxyAuth with the "google-iap" preset: without it the application would not trust the IAP assertion',
        );
    }
  })
  .transform((config) => ({
    ...config,
    settings: {
      ...config.settings,
      consumer: { timeoutSec: 30, ...config.settings.consumer },
      ...(config.roles.includes("record")
        ? { record: { timeoutSec: 30, ...config.settings.record } }
        : {}),
      // Pub/Sub holds a message for at most 600 s and the visibility is six timeouts (QUEUE_VISIBILITY_FACTOR),
      // so the archive service's request timeout stops at 100 s; the worker stops starting batches at 60 percent.
      ...(config.roles.includes("archive")
        ? {
            archive: {
              ...ARCHIVE_ROLE_DEFAULTS,
              timeoutSec: ARCHIVE_TIMEOUT_SEC,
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
      ...(config.roles.includes("release")
        ? { release: { ...RELEASE_ROLE_DEFAULTS, ...config.settings.release } }
        : {}),
    },
    // The issuer and release roles always have their own origin.
    http: [
      ...config.http,
      ...(["issuer", "release"] as const).filter(
        (role) => config.roles.includes(role) && !config.http.includes(role),
      ),
    ],
  }));
export type Config = z.input<typeof configSchema>;
type Resolved = z.output<typeof configSchema>;
/** Whether the UI is served by a web front of its own (`ui.service: "web"`). */
const webFront = (config: Resolved) => config.ui?.service === "web";
/** IAP sits on the API service unless a web front takes the UI (and with it IAP). */
const iapOnApi = (config: Resolved) =>
  config.iap !== undefined && !webFront(config);

export const manifest: PlatformManifest = {
  id: "cloud-run",
  kind: "platform",
  configSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
  runtime: "node",
  compute: "function",
  maxStackNameLength: MAX_STACK_NAME_LENGTH,
  stackNameStartsWithLetter: true,
  // Tokens come from the metadata server; there is no filesystem persistence, but /tmp is writable.
  provides: ["writable-filesystem", "ambient-credentials", "vpc"],
  // An adapter that requires the VPC needs the stack to say which network.
  featureConfig: { vpc: ["vpc"] },
  // IAM role bindings (member, role, resource) are the GCP form of an IAM policy document.
  authorization: "iam",
  bindingKinds: ["env", "secret"],
  secretReference: {
    pattern: SECRET_IDENTIFIER_PATTERN,
    description:
      "a Secret Manager resource name (projects/<project>/secrets/<id>, optionally /versions/<n|latest>)",
  },
  configReferenceKinds: ["env", "variable"],
  deliversConfigBindings: true,
  infrastructureConfigReferences: {
    image: "string",
    logLevel: "string",
    publicIngestUrl: "string",
    publicApiUrl: "string",
    releaseUrl: "string",
    "ui.publicUrl": "string",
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
    "vpc.network": "string",
    "vpc.subnetwork": "string",
  },
  // The network may come from a module output (a stack-created network); nothing else may.
  infrastructureOutputReferences: ["vpc.network", "vpc.subnetwork"],
  // Pub/Sub ordering on the `record` queue is available, so grouped recording is the default (D13).
  groupedRecordQueues: ["queue-pubsub"],
  // A few redeliveries let the consumer acknowledge a missing claim before dead-lettering.
  minQueueDlqAttempts: CONSUMER_MAX_MISSING_ATTEMPTS,
  // M7g2b: the `archive` role is a service of its own (Pub/Sub push for `archive.project`, Cloud
  // Scheduler for the planner and housekeeping) over the native engine and a Lakekeeper catalog.
  supportsArchive: true,
  // Literals, not a spread of ARCHIVE_ROLE_DEFAULTS: a spread keeps the manifest (and with it every
  // reserved binding name) in the bundles of services that never read it. A test pins the memory.
  archiveRoleSettings: { timeoutSec: ARCHIVE_TIMEOUT_SEC, memoryMb: 1024 },
  // M7d: the `notifier` role is a service of its own that consumes `notifications` over push.
  supportsAlerts: true,
  // TI-c: the `issuer` role is a service of its own on its own URL.
  supportsIssuer: true,
  // R2b: the `release` role is a service of its own on its own public URL.
  supportsRelease: true,
  // The API holds blob read only: uploads need the `release` role (owner decision 2026-12-09).
  releaseNeedsRole: true,
  reservedBindings: [
    "PORT",
    "ERRTRAQ_HOST",
    LOG_LEVEL_ENV,
    "K_SERVICE",
    "K_REVISION",
    "K_CONFIGURATION",
    "CLOUD_RUN_*",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GCE_METADATA_HOST",
    OIDC_AUDIENCE_ENV,
    PUSH_SERVICE_ACCOUNT_ENV,
    SCHEDULER_SERVICE_ACCOUNT_ENV,
    INGEST_RATE_LIMIT_ENV,
    BOOTSTRAP_SECRET_ENV,
    PUBLIC_API_URL_ENV,
    PUBLIC_INGEST_URL_ENV,
    AUTH_CONFIG_ENV,
    RELEASE_URL_ENV,
    ISSUER_CONFIG_ENV,
    API_CORS_ORIGINS_ENV,
    UI_DIR_ENV,
    WEB_API_URL_ENV,
  ],
};

/**
 * Whether the service joins the configured VPC. By default (`all`) every service does. `required`
 * attaches only the services holding an adapter that requires `vpc` (Memorystore), so the others (the
 * notifier) keep default internet egress. It is opt-in because the platform cannot tell whether another
 * backend is reachable only inside the VPC: a service left outside would then lose it silently.
 */
function attachesToVpc(
  config: Resolved,
  deployment: DeploymentView,
  fn: DeploymentFunction,
): boolean {
  if (config.vpcAttach === "all") return true;
  const needs = (item: DeploymentFunction) =>
    item.requiredFeatures?.includes("vpc") === true;
  // `required` with nothing requiring the VPC would strand every service outside it: attach all.
  return !deployment.functions.some(needs) || needs(fn);
}
/** The UI settings Terraform renders into the shell; references must be variables. */
function uiConfigInput(config: Resolved): InfraValue {
  const ui = uiConfigOf(config);
  assertVariableReferencesOnly(ui, "ui");
  return ui as unknown as InfraValue;
}
/** Only variable references can reach the module; an environment reference has no meaning there. */
function assertVariableReferencesOnly(value: unknown, path: string): void {
  if (isEnvRef(value))
    throw new Error(
      `${path}: only variable references are supported in issuers, oidc, proxyAuth and the UI settings on Cloud Run`,
    );
  if (Array.isArray(value))
    value.forEach((item, i) => {
      assertVariableReferencesOnly(item, `${path}.${i}`);
    });
  else if (isObject(value) && !isVariableRef(value) && !isOutputRef(value))
    for (const [key, item] of Object.entries(value as object))
      assertVariableReferencesOnly(item, `${path}.${key}`);
}
/** Bytes an environment variable takes: a literal's length, a reference assumed at its maximum. */
const valueBytes = (value: unknown) =>
  typeof value === "string" ? new TextEncoder().encode(value).length : 256;
/**
 * Cloud Run limits one environment variable to 32 KB and a container to 1000 variables. The API
 * service carries the adapter bindings plus up to five platform-supplied variables.
 */
function assertEnvironmentFits(
  config: Resolved,
  apiFunction: DeploymentFunction | undefined,
): void {
  if (!apiFunction) return;
  const bindings = [
    ...apiFunction.envBindings.map((item) => item.binding),
    ...apiFunction.secretBindings.map((item) => item.binding),
  ];
  const supplied: [string, number][] = [
    ...(hasAuthSettings(config)
      ? ([[AUTH_CONFIG_ENV, authConfigBytes(config)]] as [string, number][])
      : []),
    ...(config.publicIngestUrl
      ? ([[PUBLIC_INGEST_URL_ENV, valueBytes(config.publicIngestUrl)]] as [
          string,
          number,
        ][])
      : []),
    ...(config.publicApiUrl
      ? ([[PUBLIC_API_URL_ENV, valueBytes(config.publicApiUrl)]] as [
          string,
          number,
        ][])
      : []),
    ...(config.releaseUrl
      ? ([[RELEASE_URL_ENV, valueBytes(config.releaseUrl)]] as [
          string,
          number,
        ][])
      : []),
    ...(config.apiCorsOrigins
      ? ([
          [
            API_CORS_ORIGINS_ENV,
            Array.isArray(config.apiCorsOrigins)
              ? new TextEncoder().encode(JSON.stringify(config.apiCorsOrigins))
                  .length
              : 256,
          ],
        ] as [string, number][])
      : []),
  ];
  for (const binding of bindings)
    if (valueBytes(binding.value) > MAX_ENV_VALUE_BYTES)
      throw new Error(
        `Binding ${binding.name} of the ${apiFunction.id} service exceeds Cloud Run's 32 KB environment variable limit`,
      );
  for (const [name, bytes] of supplied)
    if (bytes > MAX_ENV_VALUE_BYTES)
      throw new Error(
        `${name} of the ${apiFunction.id} service would be about ${bytes} bytes; Cloud Run allows 32768 per environment variable`,
      );
  // Platform variables (delivered audiences, rate limit, bootstrap secret) plus the optional ones.
  const total = bindings.length + supplied.length + 8;
  if (total > MAX_ENV_COUNT)
    throw new Error(
      `The ${apiFunction.id} service would have about ${total} environment variables; Cloud Run allows ${MAX_ENV_COUNT}`,
    );
}
/** The module input for the sign-in settings, after the checks that need the deployment. */
function authConfigInput(
  config: Resolved,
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

function functionInput(
  fn: DeploymentFunction<z.infer<typeof settings>>,
  config: Resolved,
  cloudSql: boolean,
  vpc: boolean,
): Record<string, InfraValue> {
  const s = fn.settings;
  const consumes = fn.roles.includes("consumer") || fn.roles.includes("record");
  // Scheduled jobs, the bootstrap and the archive worker (one project per request, a lease, up to 1 GiB) run alone on an instance.
  const alone = fn.roles.every(
    (item) => item === "cron" || item === "bootstrap" || item === "archive",
  );
  const environment: Record<string, InfraValue> = Object.fromEntries(
    fn.envBindings.map((item) => [item.binding.name, item.binding.value]),
  );
  environment[OIDC_AUDIENCE_ENV] = config.oidcAudience;
  environment[LOG_LEVEL_ENV] = config.logLevel;
  if (fn.http.includes("ingest"))
    environment[INGEST_RATE_LIMIT_ENV] =
      config.rateLimit === null ? "disabled" : String(config.rateLimit);
  if (fn.roles.includes("bootstrap") && config.bootstrapSecretName)
    environment[BOOTSTRAP_SECRET_ENV] = config.bootstrapSecretName;
  // Only the service that serves the API serves the UI (the image carries it for every service),
  // unless a web front of its own does.
  if (config.ui && !webFront(config) && fn.http.includes("api"))
    environment[UI_DIR_ENV] = UI_IMAGE_DIRECTORY;
  return {
    roles: fn.roles,
    http: fn.http,
    // `public` services accept unauthenticated requests (the app authenticates DSN keys and
    // tokens, the posture of a Lambda URL with auth NONE); all other services require IAM. The
    // API service behind IAP is not public: IAP, not the app alone, is its front door. Behind a
    // web front, IAP guards the front and the API stays public for Bearer JWT clients.
    public:
      fn.http.length > 0 && !(iapOnApi(config) && fn.http.includes("api")),
    command: ["node", `/app/${fn.id}/index.mjs`],
    memory_mb: s.memoryMb ?? FUNCTION_DEFAULTS.memoryMb,
    cpu: s.cpu ?? FUNCTION_DEFAULTS.cpu,
    timeout_sec: s.timeoutSec ?? FUNCTION_DEFAULTS.timeoutSec,
    concurrency:
      s.concurrency ??
      (alone
        ? FUNCTION_DEFAULTS.singleConcurrency
        : consumes
          ? FUNCTION_DEFAULTS.consumerConcurrency
          : FUNCTION_DEFAULTS.concurrency),
    min_instances: s.minInstances ?? FUNCTION_DEFAULTS.minInstances,
    max_instances:
      s.maxInstances ??
      (cloudSql
        ? FUNCTION_DEFAULTS.cloudSqlMaxInstances
        : FUNCTION_DEFAULTS.maxInstances),
    ingress:
      s.ingress ??
      (fn.http.length > 0 || fn.roles.includes("bootstrap")
        ? "all"
        : "internal"),
    vpc_egress: s.vpcEgress ?? FUNCTION_DEFAULTS.vpcEgress,
    ...(vpc ? {} : { vpc: false }),
    environment,
    secrets: Object.fromEntries(
      fn.secretBindings.map((item) => [item.binding.name, item.binding.value]),
    ),
    // GCP IAM binding documents ({ role, resource, condition? } lists), one output per grant.
    policies: fn.policies.flatMap((grant) =>
      grant.policyOutput ? [grant.policyOutput] : [],
    ),
    secret_reads: fn.secretReads.map((item) => item.identifier),
  };
}
/** The web front's module input: sizing, the log level and the origin of links meant for people. */
function webFrontInput(
  config: Resolved,
  ui: NonNullable<Resolved["ui"]>,
): Record<string, InfraValue> {
  const s = ui.settings ?? {};
  return {
    memory_mb: s.memoryMb ?? WEB_FRONT_DEFAULTS.memoryMb,
    cpu: s.cpu ?? FUNCTION_DEFAULTS.cpu,
    timeout_sec: s.timeoutSec ?? FUNCTION_DEFAULTS.timeoutSec,
    concurrency: s.concurrency ?? FUNCTION_DEFAULTS.concurrency,
    min_instances: s.minInstances ?? FUNCTION_DEFAULTS.minInstances,
    max_instances: s.maxInstances ?? FUNCTION_DEFAULTS.maxInstances,
    log_level: config.logLevel,
    ...(ui.publicUrl ? { public_url: ui.publicUrl } : {}),
  };
}
const pushEmail = (config: Resolved, stackName: string) =>
  `${config.pushServiceAccountId ?? `${stackName}-push`}@${config.projectId}.iam.gserviceaccount.com`;
const schedulerEmail = (config: Resolved, stackName: string) =>
  `${config.schedulerServiceAccountId ?? `${stackName}-scheduler`}@${config.projectId}.iam.gserviceaccount.com`;
export const infra: InfraDescriptor<Config, z.infer<typeof settings>> = {
  module: {
    // The HCL module is infra/modules/google/cloud-run-app; this descriptor is its contract.
    provider: "google",
    component: "cloud-run-app",
    outputs: {
      ingest_url: "string",
      api_url: "string",
      web_url: "string",
      issuer_url: "string",
      release_url: "string",
      bootstrap_url: "string",
      service_account_emails: { map: "string" },
    },
  },
  inputs: (input, deployment): Record<string, InfraValue> => {
    const config = configSchema.parse(input);
    const apiFunction = deployment.functions.find((fn) =>
      fn.http.includes("api"),
    );
    if (config.ui && !apiFunction)
      throw new Error("ui needs the api role exposed over HTTP");
    if (config.apiCorsOrigins !== undefined && !apiFunction)
      throw new Error("apiCorsOrigins needs the api role exposed over HTTP");
    if (deployment.functions.some((fn) => fn.id === WEB_FRONT_ID))
      throw new Error(
        `A function may not be called "${WEB_FRONT_ID}": the web front's bundle and service use that name`,
      );
    if (webFront(config) && config.iap) {
      // The web front serves the UI and forwards the API: IAP goes on it, so its ingress stays open.
      if (!apiFunction)
        throw new Error("iap needs the api role exposed over HTTP");
    } else if (config.iap) {
      if (!apiFunction)
        throw new Error("iap needs the api role exposed over HTTP");
      // IAP checks every request before Cloud Run's IAM, so a DSN client, an API-token client,
      // Pub/Sub and Cloud Scheduler would all be refused by it
      // (https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run).
      if (apiFunction.roles.length !== 1 || apiFunction.http.length !== 1)
        throw new Error(
          `iap needs the api role in a service of its own (${apiFunction.id} also has ${apiFunction.roles.filter((r) => r !== "api").join(", ") || "ingest"}); add "api" to split`,
        );
      // The IAP front door is the run.app URL, which the documented setup leaves open to all ingress.
      if ((apiFunction.settings.ingress ?? FUNCTION_DEFAULTS.ingress) !== "all")
        throw new Error(
          `iap needs ingress "all" on ${apiFunction.id}; IAP is enforced at the run.app URL`,
        );
    }
    const authConfig = authConfigInput(config, apiFunction);
    assertEnvironmentFits(config, apiFunction);
    const issuerFunction = deployment.functions.find((fn) =>
      fn.roles.includes("issuer"),
    );
    if (
      issuerFunction &&
      (issuerFunction.roles.length !== 1 || issuerFunction === apiFunction)
    )
      throw new Error("The issuer role needs a service of its own");
    const releaseFunction = deployment.functions.find((fn) =>
      fn.roles.includes("release"),
    );
    if (
      releaseFunction &&
      (releaseFunction.roles.length !== 1 || releaseFunction === apiFunction)
    )
      throw new Error("The release role needs a service of its own");
    const cloudSql = deployment.functions.some((fn) =>
      fn.envBindings.some(
        (item) =>
          item.binding.name === "ERRTRAQ_POSTGRES_INSTANCE" ||
          item.binding.name === "ERRTRAQ_MYSQL_INSTANCE",
      ),
    );
    return {
      name: stackValue("name"),
      labels: stackValue("tags"),
      project_id: config.projectId,
      region: config.region,
      image: config.image,
      ...(config.vpc
        ? {
            vpc_network: config.vpc.network,
            vpc_subnetwork: config.vpc.subnetwork,
          }
        : {}),
      ...(config.publicApiUrl ? { public_api_url: config.publicApiUrl } : {}),
      ...(config.publicIngestUrl
        ? { ingest_public_url: config.publicIngestUrl }
        : {}),
      ...(config.releaseUrl ? { release_public_url: config.releaseUrl } : {}),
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
      ...(config.iap ? { iap: { members: config.iap.members } } : {}),
      ...(config.ui && webFront(config)
        ? { web: webFrontInput(config, config.ui) }
        : {}),
      // Terraform renders the UI's shell from these (ui-shell.tf) for the service that serves it.
      ...(config.ui && apiFunction
        ? {
            ui_build_anchor: apiFunction.artifact,
            ui_config: uiConfigInput(config),
            ui_shell_template_sha256: buildValue("ui-shell-template-sha256"),
          }
        : {}),
      oidc_audience: config.oidcAudience,
      operator_members: config.operatorMembers,
      ...(config.pushServiceAccountId
        ? { push_service_account_id: config.pushServiceAccountId }
        : {}),
      ...(config.schedulerServiceAccountId
        ? { scheduler_service_account_id: config.schedulerServiceAccountId }
        : {}),
      functions: Object.fromEntries(
        deployment.functions.map((fn) => [
          fn.id,
          functionInput(
            fn,
            config,
            cloudSql,
            attachesToVpc(config, deployment, fn),
          ),
        ]),
      ),
      // One push subscription per physical queue. The module creates it under exactly the
      // reserved `subscription` name (see queue-pubsub's resources), pushing to
      // `<service url>/_errtraq/push/<physical>` with an OIDC token of the push service account.
      // The topic and dead-letter topic names follow the pubsub module's naming contract
      // (`<stack>-<physical>` and `<stack>-<physical>-dlq`, derived from the subscription name).
      queue_triggers: Object.fromEntries(
        deployment.triggers
          .filter((trigger) => trigger.kind === "queue")
          .map((trigger) => {
            const ack = trigger.settings.visibilityTimeoutSec;
            if (ack === undefined)
              throw new Error(
                `Queue ${trigger.physical} requires an ack deadline for Cloud Run`,
              );
            return [
              trigger.physical,
              {
                function_id: trigger.functionId,
                subscription: trigger.resource,
                topics: trigger.topics,
                push_path: `${PUSH_ROUTE_PREFIX}${trigger.physical}`,
                ack_deadline_sec: ack,
                ordered: trigger.topics.includes("record"),
                ...(trigger.settings.retryBackoffSec
                  ? {
                      min_backoff_sec: trigger.settings.retryBackoffSec.min,
                      max_backoff_sec: trigger.settings.retryBackoffSec.max,
                    }
                  : {}),
                dlq_enabled: trigger.settings.dlq?.enabled === true,
                ...(trigger.settings.dlq?.maxReceiveCount === undefined
                  ? {}
                  : {
                      max_delivery_attempts:
                        trigger.settings.dlq.maxReceiveCount,
                    }),
              },
            ];
          }),
      ),
      // Cloud Scheduler jobs in UTC; each calls `<service url>/_errtraq/cron/<job>` with an OIDC
      // token of the scheduler service account.
      cron_triggers: Object.fromEntries(
        deployment.triggers
          .filter((trigger) => trigger.kind === "cron")
          .map((trigger) => [
            trigger.name,
            {
              function_id: trigger.functionId,
              schedule: trigger.schedule,
              time_zone: "UTC",
              path: `${CRON_ROUTE_PREFIX}${trigger.name}`,
              retry_count: config.cronRetryCount,
            },
          ]),
      ),
    };
  },
  bindings: [],
  capabilities: {},
  resources: {},
};

export function cloudRun(config: Config): PlatformSelection {
  return {
    manifest,
    infra,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/errtraq-platform-cloud-run",
  };
}
export {
  pushEmail as pushServiceAccountEmail,
  schedulerEmail as schedulerServiceAccountEmail,
};
