import {
  type AuthSettingsInput,
  authSettingsProblem,
  CONSUMER_MAX_MISSING_ATTEMPTS,
  CRON_JOBS,
  cronJobRole,
  type DeploymentFunction,
  type DeploymentView,
  deliveredIssuerConfig,
  deliveredIssuerConfigBytes,
  FUNCTION_ROLES,
  type FunctionRole,
  hasAuthSettings,
  type InfraDescriptor,
  type InfraValue,
  ISSUER_CONFIG_ENV,
  isConfigBindingRef,
  isEnvRef,
  isInfraRef,
  isVariableRef,
  MAX_ISSUER_CONFIG_BYTES,
  type PlatformManifest,
  type PlatformSelection,
  rawAuthSettings,
  renderUiShell,
  resolveUiConfig,
  type StackConfig,
  tokenIssuerProblem,
  UI_SHELL_ENV,
  uiBlockFields,
  uiConfigOf,
  uiConfigProblem,
  withoutReferences,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** Environment names the platform delivers; none of them may be an adapter binding. */
export const LOG_LEVEL_ENV = "ERRTRAQ_LOG_LEVEL";
export const INGEST_RATE_LIMIT_ENV = "ERRTRAQ_INGEST_RATE_LIMIT";
export const PUBLIC_INGEST_URL_ENV = "ERRTRAQ_PUBLIC_INGEST_URL";
export const PUBLIC_API_URL_ENV = "ERRTRAQ_PUBLIC_API_URL";
export const AUTH_CONFIG_ENV = "ERRTRAQ_AUTH_CONFIG";
export { ISSUER_CONFIG_ENV };
/** The issuer's own TLS files (JSON `{ certFile, keyFile, clientCaFile? }`), set when `tokenIssuer.tls` is. */
export const ISSUER_TLS_ENV = "ERRTRAQ_ISSUER_TLS";
/** Carries the `release` role's origin to the API workload (R2b). */
export const RELEASE_URL_ENV = "ERRTRAQ_RELEASE_URL";
/**
 * Defaults of the release role: assembling a bundle reads up to 32 MiB of chunks, concatenates
 * them and writes the result, so it gets 1 GiB and a longer drain than the API (a pod stopped
 * mid-assemble fails the upload, which sentry-cli retries). `timeoutSec` sizes that drain only.
 */
export const RELEASE_ROLE_DEFAULTS = { timeoutSec: 120, memoryMb: 1024 };
/** Where the chart mounts the issuer's server certificate and key (a kubernetes.io/tls Secret) and client CA. */
export const ISSUER_TLS_DIRECTORY = "/var/run/errtraq/issuer-tls";
export const ISSUER_CLIENT_CA_DIRECTORY = "/var/run/errtraq/issuer-client-ca";
export const API_CORS_ORIGINS_ENV = "ERRTRAQ_API_CORS_ORIGINS";
export const UI_DIR_ENV = "ERRTRAQ_UI_DIR";
export const PORT_ENV = "ERRTRAQ_PORT";
export const HOST_ENV = "ERRTRAQ_HOST";
export const BOOTSTRAP_SECRET_ENV = "ERRTRAQ_BOOTSTRAP_SECRET_NAME";
export const BOOTSTRAP_ORG_ENV = "ERRTRAQ_BOOTSTRAP_ORG_SLUG";
export const BOOTSTRAP_PROJECT_ENV = "ERRTRAQ_BOOTSTRAP_PROJECT_SLUG";
export const SECRETS_DIR_ENV = "ERRTRAQ_SECRETS_DIR";
export const UI_IMAGE_DIRECTORY = "/app/ui";
export const SECRETS_MOUNT_DIRECTORY = "/var/run/secrets/errtraq";
/** The file a pull worker touches while its event loop turns; the exec liveness probe reads it. */
export const HEARTBEAT_FILE = "/tmp/errtraq-alive";
export const HEALTH_ROUTE = "/health";
export const READY_ROUTE = "/ready";
export const DEFAULT_PORT = 8080;
/** Label values and object names derive from the stack name, so keep room for `-<role>` and a release prefix. */
export const MAX_STACK_NAME_LENGTH = 40;
/** The only CronJob entry mode flag: `node /app/<function id>/index.mjs --job <name>`. */
export const JOB_FLAG = "--job";
export const BOOTSTRAP_FLAG = "--bootstrap";

const role = z.enum(FUNCTION_ROLES as [FunctionRole, ...FunctionRole[]]);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const quantity = z
  .string()
  .regex(/^[0-9]+(?:\.[0-9]+)?(?:m|k|Ki|M|Mi|G|Gi|T|Ti)?$/, "Invalid quantity");
const quantities = z.strictObject({
  cpu: quantity.optional(),
  memory: quantity.optional(),
});
const resources = z.strictObject({
  requests: quantities.optional(),
  limits: quantities.optional(),
});
const autoscaling = z
  .strictObject({
    enabled: z.boolean().optional(),
    minReplicas: z.number().int().min(1).max(1000).optional(),
    maxReplicas: z.number().int().min(1).max(1000).optional(),
    targetCPUUtilizationPercentage: z.number().int().min(1).max(100).optional(),
  })
  .refine(
    (value) =>
      value.minReplicas === undefined ||
      value.maxReplicas === undefined ||
      value.maxReplicas >= value.minReplicas,
    "maxReplicas must not be below minReplicas",
  );
const settings = z.strictObject({
  memoryMb: z.number().int().min(128).max(1048576).optional(),
  timeoutSec: z.number().int().min(1).max(3600).optional(),
  architecture: z.enum(["x86_64", "arm64"]).optional(),
  replicas: z.number().int().min(1).max(1000).optional(),
  resources: resources.optional(),
  autoscaling: autoscaling.optional(),
  pdb: z
    .strictObject({
      enabled: z.boolean().optional(),
      maxUnavailable: z.number().int().min(1).max(100).optional(),
    })
    .optional(),
  terminationGracePeriodSeconds: z.number().int().min(1).max(3600).optional(),
});
export type RoleSettings = z.infer<typeof settings>;

/** A registry path without tag or digest, for example `registry.example.com/team/errtraq`. */
export const IMAGE_REPOSITORY =
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*$/;
export const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;
const hostname = z
  .string()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/,
    "Expected a lowercase DNS hostname",
  );
const dnsLabel = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/, "Expected a Kubernetes name");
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
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}, "Public ingest URL must be an HTTP(S) URL without credentials, query or fragment");
const apiPublicOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}, "Public API URL must be an exact HTTP(S) origin without path, credentials, query or fragment");
const slug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

const exposure = z
  .strictObject({
    /** `ingress` renders a networking.k8s.io/v1 Ingress; `gateway-api` renders HTTPRoutes. */
    kind: z.enum(["ingress", "gateway-api"]).default("ingress"),
    /** One host for both roles (paths split them), or one host per role. */
    host: hostname.optional(),
    ingestHost: hostname.optional(),
    apiHost: hostname.optional(),
    /**
     * The token issuer's own host. Never shared with the ingest or API host: the issuer's origin is
     * the audience of client assertions, so it gets an origin (and a route) of its own.
     */
    issuerHost: hostname.optional(),
    /**
     * The `release` role's own host (R2b): sentry-cli takes a root base URL only, so the release
     * surface never shares the API's origin. Valid with the release role only.
     */
    releaseHost: hostname.optional(),
    className: z.string().min(1).max(253).optional(),
    /** Name of a pre-created (or cert-manager managed) TLS Secret. */
    tlsSecretName: dnsLabel.optional(),
    /** Gateway API only: the Gateways the routes attach to. */
    parentRefs: z
      .array(
        z.strictObject({
          name: dnsLabel,
          namespace: dnsLabel.optional(),
          sectionName: z.string().min(1).max(253).optional(),
        }),
      )
      .min(1)
      .optional(),
  })
  .refine(
    (value) =>
      value.issuerHost === undefined ||
      ![value.host, value.ingestHost, value.apiHost].includes(value.issuerHost),
    "issuerHost must differ from the ingest and API hosts: the issuer has an origin of its own",
  )
  .refine(
    (value) =>
      value.releaseHost === undefined ||
      ![value.host, value.ingestHost, value.apiHost, value.issuerHost].includes(
        value.releaseHost,
      ),
    "releaseHost must differ from the other hosts: the release role has an origin of its own",
  )
  .refine(
    (value) =>
      (value.host !== undefined) !==
      (value.ingestHost !== undefined || value.apiHost !== undefined),
    "Name either host (both roles) or ingestHost and apiHost",
  )
  .refine(
    (value) =>
      value.host !== undefined ||
      (value.ingestHost !== undefined && value.apiHost !== undefined),
    "ingestHost and apiHost go together",
  )
  .refine(
    (value) => value.kind === "gateway-api" || value.parentRefs === undefined,
    "parentRefs is only valid with kind gateway-api",
  )
  .refine(
    (value) => value.kind !== "gateway-api" || value.parentRefs !== undefined,
    "kind gateway-api needs parentRefs",
  )
  .refine(
    (value) => value.kind === "ingress" || value.className === undefined,
    "className is only valid with kind ingress",
  );

/** `tokenIssuer.tls`: the issuer pod terminates TLS with a Secret-mounted certificate (design section 4.4.1). */
const issuerTlsSchema = z.strictObject({
  /** Mount a client CA (ConfigMap or Secret, named at install) and verify client certificates against it. */
  clientCa: z.boolean().optional(),
  /**
   * How the issuer's TLS port reaches the clients without being terminated on the way: a Gateway API
   * `TLSRoute` (a Passthrough listener), or a `LoadBalancer` or `NodePort` Service. Absent: the
   * operator exposes the Service, which is only valid without `exposure`.
   */
  expose: z.enum(["tls-route", "load-balancer", "node-port"]).optional(),
});
export type IssuerTlsSettings = z.infer<typeof issuerTlsSchema>;

/** `tokenIssuer` without the platform's own `tls` setting, which is not part of the core policy. */
export function splitIssuerSettings(tokenIssuer: Record<string, unknown>): {
  policy: Record<string, unknown>;
  tls: unknown;
} {
  const { tls, ...policy } = tokenIssuer;
  return { policy, tls };
}

/** The first problem of `tokenIssuer.tls` against the clients and the exposure, or undefined. */
function issuerTlsProblem(
  tls: unknown,
  policy: Record<string, unknown>,
  exposure: { kind: "ingress" | "gateway-api" } | undefined,
): string | undefined {
  const parsed = tls === undefined ? undefined : issuerTlsSchema.safeParse(tls);
  if (parsed && !parsed.success)
    return `tokenIssuer.tls: ${parsed.error.issues[0]?.message ?? "invalid"}`;
  const settings = parsed?.data;
  const methods = new Set(
    (Array.isArray(policy.clients) ? policy.clients : []).map(
      (client) => (client as { auth?: { method?: unknown } })?.auth?.method,
    ),
  );
  const pki = methods.has("tls_client_auth");
  if (
    (pki || methods.has("self_signed_tls_client_auth")) &&
    settings === undefined
  )
    return "tokenIssuer.tls is required with an mTLS client: the issuer terminates TLS in its own pod, because an ingress that forwards a certificate header is never trusted (design section 4.4.1)";
  if (pki && !settings?.clientCa)
    return "tokenIssuer.tls.clientCa is required with a tls_client_auth client: the CA the client certificates chain to";
  if (settings?.clientCa && !pki)
    return "tokenIssuer.tls.clientCa is only for tls_client_auth clients";
  if (!settings) return undefined;
  if (
    exposure?.kind === "ingress" &&
    settings.expose !== "load-balancer" &&
    settings.expose !== "node-port"
  )
    return "An Ingress terminates TLS, so a client certificate would never reach the issuer pod: with exposure.kind ingress, tokenIssuer.tls.expose must be load-balancer or node-port (the issuer is then served by its own Service and left out of the Ingress)";
  if (exposure && settings.expose === undefined)
    return "tokenIssuer.tls.expose is required when exposure is set: tls-route (exposure.kind gateway-api), load-balancer or node-port";
  if (settings.expose === "tls-route" && exposure?.kind !== "gateway-api")
    return "tokenIssuer.tls.expose tls-route needs exposure.kind gateway-api (a TLSRoute on a Passthrough listener)";
  if (!exposure && settings.expose === "tls-route")
    return "tokenIssuer.tls.expose tls-route needs exposure.kind gateway-api";
  return undefined;
}

export const configSchema = z
  .strictObject({
    roles: z
      .array(role)
      .min(1)
      .default(["ingest", "api", "consumer", "cron", "bootstrap"]),
    /**
     * Roles that get a workload of their own; the others share one Deployment named `shared`.
     * `bootstrap` must be split (it holds the administrator credential), and so must `notifier`
     * (it is the only role that calls out to operator-chosen hosts); a stack with alerts lists
     * `notifier` in both `roles` and `split`.
     */
    split: z
      .array(role)
      .default(["ingest", "api", "consumer", "cron", "bootstrap"]),
    http: z
      .array(z.enum(["ingest", "api", "issuer", "release"]))
      .default(["ingest", "api"]),
    settings: z.partialRecord(role, settings).default({}),
    /** Registry path of the image `errtraq build` produced; the digest comes from `infra generate --image-digest`. */
    image: z.string().regex(IMAGE_REPOSITORY),
    /** Optional: pin the digest in the stack instead of at generation time. */
    imageDigest: z.string().regex(IMAGE_DIGEST).optional(),
    /**
     * The image of the workloads that run the DuckDB archive engine (the `archive` role, and the
     * API when the stack has an archive): the base image plus the native binding and the baked
     * extensions, so the other roles keep the small image. Required with the `archive` role.
     */
    archiveImage: z.string().regex(IMAGE_REPOSITORY).optional(),
    archiveImageDigest: z.string().regex(IMAGE_DIGEST).optional(),
    logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
    rateLimit: z.number().int().positive().safe().nullable().default(60),
    publicIngestUrl: ingestPublicUrl.optional(),
    publicApiUrl: apiPublicOrigin.optional(),
    /**
     * The origin of the `release` role, delivered to the API so it answers a release-surface write
     * with a 403 naming it. Derived from `exposure.releaseHost` when that is set (see
     * `releaseUrl()`); this overrides the derivation (a CDN or another front door). Invalid
     * without the release role.
     */
    releaseUrl: apiPublicOrigin.optional(),
    apiCorsOrigins: z.array(corsOrigin).min(1).max(20).optional(),
    /**
     * Serve the web UI from the api role. `infra generate` renders its shell with the settings the
     * stack implies (`uiConfigOf`; literals only) into the API workload's ERRTRAQ_UI_SHELL value,
     * from the UI copy of the build the image was made from.
     */
    ui: z.strictObject(uiBlockFields).optional(),
    /** OIDC Bearer JWT sign-in, literals only (a values file holds no references). */
    issuers: z.custom<AuthSettingsInput["issuers"]>(Array.isArray).optional(),
    /** Identity asserted by a proxy in front of the API: signed assertions only. */
    proxyAuth: z.custom<AuthSettingsInput["proxy"]>(isObject).optional(),
    /**
     * The token issuer (TI-c, `TOKEN_ISSUER_DESIGN.md`): the `issuer` role's policy, literal values
     * only (a values file holds none of the references). `publicUrl` is the issuer's own origin and
     * the audience of client assertions. Required with the `issuer` role and invalid without it; it
     * needs an `issuers` entry with preset `errtraq` whose literal `jwks` lists the signer's public
     * key. Delivered as ERRTRAQ_ISSUER_CONFIG (JSON) to the issuer workload only.
     */
    tokenIssuer: z.custom<Record<string, unknown>>(isObject).optional(),
    devIssuer: z
      .unknown()
      .optional()
      .refine(
        (value) => value === undefined,
        "devIssuer is only available on the standalone platform",
      ),
    exposure: exposure.optional(),
    /** Organization and project the bootstrap hook Job creates; the DSN document lives in KV under `bootstrapSecretName`. */
    bootstrap: z
      .strictObject({
        orgSlug: slug.default("default"),
        projectSlug: slug.default("default"),
        secretName: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,255}$/)
          .optional(),
      })
      .default({ orgSlug: "default", projectSlug: "default" }),
  })
  .superRefine((config, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    for (const name of config.http)
      if (!config.roles.includes(name))
        issue(`http names the ${name} role, which is not in roles`);
    const issuerRole = config.roles.includes("issuer");
    if (issuerRole !== (config.tokenIssuer !== undefined))
      issue(
        "tokenIssuer is required with the issuer role and invalid without it",
      );
    if (issuerRole) {
      if (!config.split.includes("issuer"))
        issue(
          "The issuer role must be in split: it is the only workload that receives the signing key or the cloud identity",
        );
      if (config.tokenIssuer !== undefined) {
        const { value } = withoutReferences(config.tokenIssuer);
        if (JSON.stringify(value) !== JSON.stringify(config.tokenIssuer))
          issue(
            "Variable and environment references are not supported in tokenIssuer on Kubernetes: a values file holds literals",
          );
        const { policy, tls } = splitIssuerSettings(config.tokenIssuer);
        const policyConfig = { ...config, tokenIssuer: policy };
        // mTLS is accepted only because the issuer terminates TLS in its own pod (checked below).
        const problem =
          tokenIssuerProblem(policyConfig, { mtls: true }) ??
          issuerTlsProblem(tls, policy, config.exposure);
        if (problem) issue(problem);
        else if (
          deliveredIssuerConfigBytes(deliveredIssuerConfig(policyConfig)) >
          MAX_ISSUER_CONFIG_BYTES
        )
          issue(
            `tokenIssuer serializes to more than ${MAX_ISSUER_CONFIG_BYTES} bytes; use fewer clients or smaller key sets`,
          );
        else if (
          config.exposure &&
          config.exposure.issuerHost !== undefined &&
          typeof config.tokenIssuer.publicUrl === "string" &&
          URL.canParse(config.tokenIssuer.publicUrl) &&
          new URL(config.tokenIssuer.publicUrl).hostname !==
            config.exposure.issuerHost
        )
          issue(
            "tokenIssuer.publicUrl must be on exposure.issuerHost: clients sign the assertion for that origin",
          );
      }
      if (config.exposure && config.exposure.issuerHost === undefined)
        issue(
          "The issuer role needs exposure.issuerHost when exposure is set: it is served on its own host",
        );
    } else if (config.exposure?.issuerHost !== undefined)
      issue("exposure.issuerHost is only valid with the issuer role");
    if (config.roles.includes("archive")) {
      if (!config.split.includes("archive"))
        issue(
          "The archive role must be in split: it is the only workload that writes the archive and the only one with the archive engine image",
        );
      if (config.archiveImage === undefined)
        issue(
          "The archive role needs archiveImage: the registry path of the archive image (errtraq build writes Dockerfile.archive)",
        );
      if (config.roles.includes("api") && !config.split.includes("api"))
        issue(
          "With an archive the api role must be in split: it runs from the archive image and holds a cloud identity",
        );
    } else if (config.archiveImage !== undefined)
      issue("archiveImage is only valid with an archive in the stack");
    if (
      config.roles.includes("bootstrap") &&
      !config.split.includes("bootstrap")
    )
      issue(
        "The bootstrap role must be in split: it is the only workload that receives the administrator credential",
      );
    if (
      config.roles.includes("bootstrap") &&
      !config.publicIngestUrl &&
      !config.exposure
    )
      issue(
        "The bootstrap role needs publicIngestUrl (or exposure, which derives it): the DSN it records carries the public ingest origin",
      );
    if (
      config.publicIngestUrl &&
      !config.publicIngestUrl.startsWith("https://") &&
      config.roles.includes("bootstrap")
    )
      issue(
        "The bootstrap role records a DSN, which needs an HTTPS public ingest URL",
      );
    const raw = rawAuthSettings(config);
    if (hasAuthSettings(config)) {
      // Unsigned identity headers: the shared secret is a reference to a Secret key (the one place
      // a reference is accepted); the rest of the settings are literals, as everywhere here.
      const unsigned = unsignedProxy(config);
      const secretRef = unsigned?.secret;
      const secretIsRef = isEnvRef(secretRef) || isVariableRef(secretRef);
      const checked =
        unsigned && secretIsRef
          ? { ...raw, proxy: { ...unsigned, secret: "x".repeat(32) } }
          : raw;
      const { value } = withoutReferences(checked);
      if (JSON.stringify(value) !== JSON.stringify(checked))
        issue(
          "Variable and environment references are not supported in issuers and proxyAuth on Kubernetes: a values file holds literals; use literal jwks (the keys are public). The one exception is proxyAuth.secret of unsigned identity headers, which is a reference to a Secret key",
        );
      const problem = authSettingsProblem(config);
      if (problem) issue(problem);
      else if (!config.http.includes("api"))
        issue("issuers and proxyAuth need the api role exposed over HTTP");
      else if (unsigned && secretIsRef) {
        const name = (secretRef as { name: string }).name;
        if (!envName.test(name))
          issue(
            `proxyAuth.secret names the Secret key ${name}, which must be upper case letters, digits and underscores, starting with a letter`,
          );
        else if (manifest.reservedBindings.includes(name))
          issue(
            `proxyAuth.secret: the name ${name} is reserved by the platform`,
          );
      }
    }
    if (config.ui) {
      const { value } = withoutReferences(config.ui);
      if (JSON.stringify(value) !== JSON.stringify(config.ui))
        issue(
          "Variable and environment references are not supported in ui on Kubernetes: a values file holds literals",
        );
      const ui = uiConfigProblem(config);
      if (ui) issue(ui);
    }
    if (
      config.ui &&
      (!config.http.includes("api") || !config.roles.includes("api"))
    )
      issue("ui requires the api role exposed over HTTP");
    if (config.apiCorsOrigins !== undefined && !config.http.includes("api"))
      issue("apiCorsOrigins needs the api role exposed over HTTP");
    if (config.exposure && config.http.length === 0)
      issue("exposure needs at least one role served over HTTP");
    if (config.roles.includes("release")) {
      if (!config.split.includes("release"))
        issue(
          "The release role must be in split: it is the only workload that holds the bundle blob write grant, on an origin of its own",
        );
      if (config.exposure && config.exposure.releaseHost === undefined)
        issue(
          "The release role needs exposure.releaseHost when exposure is set: it is served on its own host",
        );
      if (
        config.exposure?.releaseHost !== undefined &&
        config.releaseUrl !== undefined &&
        new URL(config.releaseUrl).hostname !== config.exposure.releaseHost
      )
        issue("releaseUrl must be on exposure.releaseHost");
    } else {
      if (config.exposure?.releaseHost !== undefined)
        issue("exposure.releaseHost is only valid with the release role");
      if (config.releaseUrl !== undefined)
        issue("releaseUrl is invalid without the release role");
    }
    const grouped = (name: "ingest" | "api") =>
      config.roles.includes(name) && !config.split.includes(name);
    if (
      grouped("ingest") &&
      grouped("api") &&
      (config.ui || hasAuthSettings(config))
    )
      issue(
        'ui, issuers and proxyAuth need the api role in a workload of its own: it would share one with ingest, whose SDK clients are public; add "api" to split',
      );
  })
  .transform((config) => ({
    ...config,
    // The issuer and release roles always have an origin of their own.
    http: [
      ...config.http,
      ...(["issuer", "release"] as const).filter(
        (name) => config.roles.includes(name) && !config.http.includes(name),
      ),
    ],
    settings: config.roles.includes("release")
      ? {
          ...config.settings,
          release: { ...RELEASE_ROLE_DEFAULTS, ...config.settings.release },
        }
      : config.settings,
  }));
export type Config = z.input<typeof configSchema>;
export type Resolved = z.output<typeof configSchema>;

/** Kubernetes objects named after the stack: `<release>-<role>` must stay a DNS label. */
/** Where the archive image bakes the DuckDB extensions; keep in step with `IMAGE_EXTENSION_DIRECTORY` of archive-iceberg (a test checks). */
export const ARCHIVE_EXTENSION_DIRECTORY = "/opt/errtraq/duckdb-extensions";
/** Where the chart mounts the audience-bound ServiceAccount token of the generic web identity mode. */
export const WEB_IDENTITY_TOKEN_DIRECTORY = "/var/run/secrets/errtraq/aws";
export const WEB_IDENTITY_TOKEN_FILE = `${WEB_IDENTITY_TOKEN_DIRECTORY}/token`;
const AWS_HOST = /(?:^|\.)amazonaws\.com(?:\.cn)?$/;
const STATIC_KEY_ENV =
  /(^|_)(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|HMAC)(_|$)/;
const recordOf = (value: unknown): Record<string, unknown> =>
  isObject(value) ? value : {};

/**
 * K-D6: on Kubernetes the archive workload reaches the object store and the catalog through the
 * cluster's workload identity only. This refuses every archive selection that would need a static
 * credential in a Secret, and the engine settings the archive image cannot honor, with the reason.
 * It reads the selection's config structurally (a platform imports no adapter).
 */
export function kubernetesArchiveProblem(archive: {
  id: string;
  config: unknown;
  authorization?: string;
}): string | undefined {
  const k = "Kubernetes archive (K-D6, workload identity only)";
  if (archive.id !== "archive-iceberg")
    return `${k}: ${archive.id} cannot run on Kubernetes; use icebergArchive (the DuckDB engine over an Iceberg REST catalog)`;
  if (archive.authorization !== "workload-identity")
    return `${k}: select the archive with icebergArchive(config, { workloadIdentity: true }); the pods' cloud identity is the only authorization`;
  const config = recordOf(archive.config);
  const catalog = recordOf(config.catalog);
  const engine = recordOf(config.engine);
  const s3 = recordOf(engine.s3);
  const auth = recordOf(catalog.auth);
  const authType = auth.type ?? "none";
  if (authType === "bearer" || authType === "oauth2")
    return `${k}: catalog.auth ${String(authType)} needs a token or client secret kept in a Secret; use sigv4 (S3 Tables) or an unauthenticated in-cluster catalog reachable only through the NetworkPolicy`;
  if (authType !== "none" && authType !== "sigv4")
    return `${k}: unsupported catalog.auth ${String(authType)}`;
  for (const key of [
    "accessKeyIdSecret",
    "secretAccessKeySecret",
    "sessionTokenSecret",
  ])
    if (s3[key] !== undefined)
      return `${k}: engine.s3.${key} names a static object-store credential; remove it, the pod's identity supplies the credentials`;
  if (typeof s3.endpoint === "string") {
    const host = s3.endpoint.replace(/:\d+$/, "");
    if (!AWS_HOST.test(host))
      return `${k}: engine.s3.endpoint ${host} is not an AWS endpoint; S3-compatible services and the GCS interoperability API (HMAC keys) need static keys, which are not supported`;
  }
  const uris = [catalog.uri, catalog.warehouse].filter(
    (item): item is string => typeof item === "string",
  );
  if (
    uris.some((item) => /^gs:\/\//.test(item) || /googleapis\.com/.test(item))
  )
    return `${k}: GCS is not supported: the DuckDB engine reaches object stores through the S3 API, and GCS accepts that only with HMAC keys`;
  if (engine.catalogType === "s3_tables" && authType !== "sigv4")
    return `${k}: the s3_tables catalog type needs sigv4 auth`;
  if (engine.extensionMode !== "preinstalled")
    return `${k}: set engine.extensionMode "preinstalled": the pod has no write access to install extensions and the image bakes them`;
  if (engine.extensionDirectory !== ARCHIVE_EXTENSION_DIRECTORY)
    return `${k}: set engine.extensionDirectory ${ARCHIVE_EXTENSION_DIRECTORY}, where the archive image bakes the extensions`;
  return undefined;
}

export const manifest: PlatformManifest = {
  id: "kubernetes",
  kind: "platform",
  configSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
  runtime: "node",
  compute: "long-lived",
  maxStackNameLength: MAX_STACK_NAME_LENGTH,
  stackNameStartsWithLetter: true,
  // No `writable-filesystem` (a pod has /tmp only, and replicas do not share a volume) and no
  // `shared-process-state` (every role scales to several replicas): every backing service is external.
  provides: ["long-lived-process"],
  // A pod receives exactly the env entries and Secret references its role needs; there is no
  // per-resource policy document to write, and the whole resource is reachable by that pod (K-D8:
  // presence semantics, as on Cloudflare). A queue without a credential (queue-nats `auth: none`)
  // proves a role's use of it by its `env` stream binding, which `presenceBindingKinds` admits.
  authorization: "bindings",
  bindingAuthorization: "presence",
  presenceBindingKinds: ["env"],
  // NATS physical queue names (`shared`, `ingest`, `archive_project`, ...) are literals: there is
  // no infrastructure module whose output could name them, so they are not output references.
  literalQueueNamePattern: "^[A-Za-z][A-Za-z0-9_]{0,62}$",
  valueSecrets: "external",
  bindingKinds: ["env", "secret"],
  secretReference: {
    pattern: "^[A-Z][A-Z0-9_]{0,62}$",
    description:
      "the name of a Secret key delivered as an environment variable: upper case letters, digits and underscores, starting with a letter",
  },
  configReferenceKinds: ["env", "variable"],
  deliversConfigBindings: true,
  deliversIngestRateLimit: true,
  // Redeliveries let the consumer acknowledge a missing claim a few times before dead-lettering.
  minQueueDlqAttempts: CONSUMER_MAX_MISSING_ATTEMPTS,
  // K-D6: the archive role is a workload of its own and reaches its object store and catalog only
  // through a workload identity (`archiveProblem` refuses every static-credential form).
  supportsArchive: true,
  dedicatedArchiveRole: true,
  workloadIdentity: true,
  archiveProblem: kubernetesArchiveProblem,
  // The archive role runs the DuckDB engine: memory for a batch, and the time one worker run may
  // take (it sizes the lease and the termination grace period).
  archiveRoleSettings: { memoryMb: 1024, timeoutSec: 300 },
  supportsAlerts: true,
  // The issuer is its own Deployment, Service and host; its signer is a Secret (signer-secret) or
  // an existing cloud KMS key reached with the pod's workload identity.
  supportsIssuer: true,
  // R2b: the release role is its own Deployment, Service and optional host; its blob write grant
  // is the bundle store's (see the grant note at `RELEASE_ROLE_DEFAULTS`).
  supportsRelease: true,
  notifierRoleSettings: {},
  reservedBindings: [
    LOG_LEVEL_ENV,
    INGEST_RATE_LIMIT_ENV,
    PUBLIC_INGEST_URL_ENV,
    PUBLIC_API_URL_ENV,
    RELEASE_URL_ENV,
    AUTH_CONFIG_ENV,
    ISSUER_CONFIG_ENV,
    ISSUER_TLS_ENV,
    API_CORS_ORIGINS_ENV,
    UI_DIR_ENV,
    PORT_ENV,
    HOST_ENV,
    BOOTSTRAP_SECRET_ENV,
    BOOTSTRAP_ORG_ENV,
    BOOTSTRAP_PROJECT_ENV,
    SECRETS_DIR_ENV,
    "KUBERNETES_*",
  ],
};

export const WORKLOAD_DEFAULTS = {
  /** Pods of a role whose autoscaling is off and which sets no `replicas`. */
  replicas: 1,
  minReplicas: 2,
  maxReplicas: 10,
  targetCPUUtilizationPercentage: 70,
  maxUnavailable: 1,
  requests: { cpu: "100m", memory: "256Mi" },
  httpGraceSec: 30,
  workerGraceSec: 60,
  jobGraceSec: 30,
} as const;
const AUTOSCALED_ROLES: readonly FunctionRole[] = [
  "ingest",
  "api",
  "consumer",
  "issuer",
  "release",
];

const envName = /^[A-Z][A-Z0-9_]{0,62}$/;
/**
 * `proxyAuth.secret` of the delivered sign-in settings: `env:<NAME>`, the name of the environment
 * variable a `secretKeyRef` fills in the API and release pods. The secret itself is never in the
 * settings, the values file or the ConfigMap; the pod substitutes it at start-up (`env.ts`).
 */
export const PROXY_SECRET_REFERENCE = /^env:([A-Z][A-Z0-9_]{0,62})$/;
/** The stack's unsigned proxy settings, if it has them. */
function unsignedProxy(config: {
  proxyAuth?: unknown;
}): Record<string, unknown> | undefined {
  return isObject(config.proxyAuth) && config.proxyAuth.kind === "unsigned"
    ? config.proxyAuth
    : undefined;
}
/**
 * The Secret key (and environment variable) that holds the shared secret of unsigned identity
 * headers: the name of the `variable(...)` or `env(...)` reference in `proxyAuth.secret`.
 */
export function proxySecretName(
  config: { proxyAuth?: unknown },
  variables?: StackConfig["variables"],
): string | undefined {
  const ref = unsignedProxy(config)?.secret;
  if (isEnvRef(ref)) return envName.test(ref.name) ? ref.name : undefined;
  if (isVariableRef(ref)) return secretIdentifier(ref, variables);
  return undefined;
}
/** The sign-in settings as delivered: the shared secret of unsigned headers becomes `env:<NAME>`. */
function deliveredAuthSettings(
  config: Resolved,
  variables: StackConfig["variables"],
): string {
  const raw = rawAuthSettings(config);
  const name = proxySecretName(config, variables);
  if (name !== undefined && isObject(raw.proxy))
    raw.proxy = { ...raw.proxy, secret: `env:${name}` };
  return JSON.stringify(raw);
}
function literalEnv(name: string, value: InfraValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (isInfraRef(value))
    throw new Error(
      `Binding ${name} is a reference the Kubernetes platform cannot render into a values file`,
    );
  return JSON.stringify(value);
}
/**
 * A deferred config reference (`env()` or `variable()` inside an adapter config) is delivered as
 * `ERRTRAQ_CONFIG_*`. Its value comes from the stack's variable default or the reference's
 * default; otherwise the values file leaves it empty and the chart refuses to render until the
 * operator sets it.
 */
function configReferenceValue(
  value: InfraValue,
  variables: StackConfig["variables"],
): string {
  if (!isConfigBindingRef(value)) return "";
  const source = value.source;
  if (isVariableRef(source)) {
    const fallback = variables?.[source.name]?.default;
    return fallback === undefined ? "" : literalEnv(source.name, fallback);
  }
  return isEnvRef(source) ? (source.defaultValue ?? "") : "";
}
/**
 * The name a secret reference stands for: a literal, or the stack variable's default (else its
 * own name). Undefined when that is not an env-style name.
 */
function secretIdentifier(
  value: InfraValue,
  variables: StackConfig["variables"],
): string | undefined {
  let name: string | undefined;
  if (typeof value === "string") name = value;
  else if (isVariableRef(value)) {
    const fallback = variables?.[value.name]?.default;
    name = typeof fallback === "string" ? fallback : value.name;
  }
  return name !== undefined && envName.test(name) ? name : undefined;
}
/**
 * The scheduled jobs of a cluster and the role that runs each. `archive-planner` needs an archive,
 * `erasure-worker` a subject index; `project-delete` runs everywhere. With an archive the planner, `retention` and `erasure-worker`
 * run on the `archive` role (its engine, lease and grants live only there, as on Lambda); without
 * one `cron` runs `retention`, the event and statistics sweep (as on standalone).
 */
export function hostedCronJobs(
  stack: Pick<StackConfig, "subjectIndex"> & { archive?: unknown },
): { name: string; schedule: string; role: "cron" | "archive" }[] {
  return CRON_JOBS.filter((job) => {
    if (job.name === "archive-planner") return !!stack.archive;
    if (job.name === "erasure-worker") return !!stack.subjectIndex;
    return true;
  }).map((job) => ({
    name: job.name,
    schedule: job.schedule,
    role: cronJobRole(job, !!stack.archive) as "cron" | "archive",
  }));
}

export interface WorkloadInputs {
  roles: FunctionRole[];
  http: FunctionRole[];
  command: string[];
  port: number | null;
  replicas: number;
  autoscaling: {
    enabled: boolean;
    minReplicas: number;
    maxReplicas: number;
    targetCPUUtilizationPercentage: number;
  };
  pdb: { enabled: boolean; maxUnavailable: number };
  resources: {
    requests: Record<string, string>;
    limits: Record<string, string>;
  };
  terminationGracePeriodSeconds: number;
  architecture?: "amd64" | "arm64";
  env: Record<string, string>;
  secrets: string[];
  /** `archive`: the workload runs from the archive image (DuckDB and its extensions). */
  imageVariant?: "archive";
  /**
   * The workload reaches cloud storage through a workload identity (K-D6): the chart then needs
   * `workloadIdentity.<workload>` and renders the account annotations and, in the generic mode,
   * the audience-bound token. Set for the `archive` role and for the API of a stack with an archive.
   */
  workloadIdentity?: true;
  /** Scratch space of `/tmp` where the default is too small (the DuckDB engine spills and keeps its home there). */
  tmpSizeLimit?: string;
}

/** Roles that read the erasure peppers and the suppression secret (core's `SUBJECT_SECRET_ROLES`). */
const SUBJECT_SECRET_ROLES: readonly FunctionRole[] = [
  "api",
  "consumer",
  "record",
  "archive",
];
/**
 * Stack-level secrets a function reads through the secret source: the alert channel references
 * on the notifier, and the suppression secret and peppers on the roles that build the subject
 * runtime. Core reports these only for function compute, so the platform derives them here.
 */
function stackSecretReads(
  fn: Pick<DeploymentFunction, "roles">,
  stack: Pick<StackConfig, "subjectIndex" | "alerts">,
): { identifier: string; note: string }[] {
  const reads: { identifier: string; note: string }[] = [];
  if (fn.roles.includes("notifier"))
    for (const [name, channel] of Object.entries(
      stack.alerts?.channels ?? {},
    )) {
      reads.push({ identifier: channel.urlRef, note: `alerts.${name}.url` });
      if (channel.signingSecretRef)
        reads.push({
          identifier: channel.signingSecretRef,
          note: `alerts.${name}.signing`,
        });
    }
  const subjects = stack.subjectIndex;
  if (
    subjects &&
    fn.roles.some(
      (role) => SUBJECT_SECRET_ROLES.includes(role) || role === "cron",
    )
  ) {
    reads.push({
      identifier: subjects.suppressionSecretId,
      note: "subjectIndex.suppression",
    });
    for (const pepper of subjects.peppers)
      reads.push({
        identifier: pepper.secretId,
        note: `subjectIndex.pepper.${pepper.id}`,
      });
  }
  return reads;
}

/** Scratch of the archive workloads' `/tmp`: DuckDB's home directory and spill files live there. */
export const ARCHIVE_TMP_SIZE_LIMIT = "1Gi";

function workloadInputs(
  fn: DeploymentFunction<RoleSettings>,
  config: Resolved,
  stack: Pick<
    StackConfig,
    "variables" | "subjectIndex" | "alerts" | "archive"
  > & { uiShellTemplate?: string },
): { workload: WorkloadInputs; secretNotes: Record<string, string> } {
  const s = fn.settings;
  const http = fn.http.filter((name) => fn.roles.includes(name));
  const worker = fn.roles.some((item) =>
    ["consumer", "record", "notifier", "archive", "release"].includes(item),
  );
  const env: Record<string, string> = {};
  for (const item of fn.envBindings)
    env[item.binding.name] = isConfigBindingRef(item.binding.value)
      ? configReferenceValue(item.binding.value, stack.variables)
      : literalEnv(item.binding.name, item.binding.value);
  env[LOG_LEVEL_ENV] = config.logLevel;
  if (http.includes("ingest"))
    env[INGEST_RATE_LIMIT_ENV] =
      config.rateLimit === null ? "disabled" : String(config.rateLimit);
  const publicIngest = publicIngestUrl(config);
  if (publicIngest && (http.includes("api") || fn.roles.includes("bootstrap")))
    env[PUBLIC_INGEST_URL_ENV] = publicIngest;
  const publicApi = publicApiUrl(config);
  if (publicApi && (http.includes("api") || fn.roles.includes("notifier")))
    env[PUBLIC_API_URL_ENV] = publicApi;
  if (http.includes("api")) {
    const release = releaseUrl(config);
    if (release) env[RELEASE_URL_ENV] = release;
    // The API refuses release-surface writes whenever the stack deploys the role.
    if (hasAuthSettings(config))
      env[AUTH_CONFIG_ENV] = deliveredAuthSettings(config, stack.variables);
    if (config.apiCorsOrigins)
      env[API_CORS_ORIGINS_ENV] = JSON.stringify(config.apiCorsOrigins);
    if (config.ui) {
      env[UI_DIR_ENV] = UI_IMAGE_DIRECTORY;
      // Rendered here, once: the pod sends it as it is.
      if (stack.uiShellTemplate !== undefined)
        env[UI_SHELL_ENV] = renderUiShell(
          stack.uiShellTemplate,
          resolveUiConfig(uiConfigOf(config)),
        ).html;
    }
  }
  // The release role authenticates with the same sign-in settings as the API.
  if (http.includes("release") && hasAuthSettings(config))
    env[AUTH_CONFIG_ENV] = deliveredAuthSettings(config, stack.variables);
  if (fn.roles.includes("issuer")) {
    const { policy, tls } = splitIssuerSettings(
      config.tokenIssuer as Record<string, unknown>,
    );
    env[ISSUER_CONFIG_ENV] = JSON.stringify(
      deliveredIssuerConfig({ ...config, tokenIssuer: policy }),
    );
    if (tls !== undefined)
      env[ISSUER_TLS_ENV] = JSON.stringify({
        certFile: `${ISSUER_TLS_DIRECTORY}/tls.crt`,
        keyFile: `${ISSUER_TLS_DIRECTORY}/tls.key`,
        ...((tls as IssuerTlsSettings).clientCa
          ? { clientCaFile: `${ISSUER_CLIENT_CA_DIRECTORY}/ca.crt` }
          : {}),
      });
  }
  if (fn.roles.includes("bootstrap")) {
    env[BOOTSTRAP_ORG_ENV] = config.bootstrap.orgSlug;
    env[BOOTSTRAP_PROJECT_ENV] = config.bootstrap.projectSlug;
    env[BOOTSTRAP_SECRET_ENV] =
      config.bootstrap.secretName ?? "errtraq-bootstrap";
  }
  const secretNotes: Record<string, string> = {};
  // The shared secret of unsigned identity headers reaches only the workloads that verify it (the
  // ones that got the sign-in settings above), as a Secret key and never as a literal.
  const proxySecret = proxySecretName(config, stack.variables);
  if (proxySecret !== undefined && env[AUTH_CONFIG_ENV] !== undefined) {
    if (env[proxySecret] !== undefined)
      throw new Error(
        `proxyAuth.secret names ${proxySecret}, which is also an environment entry of ${fn.id}`,
      );
    secretNotes[proxySecret] =
      "proxyAuth.secret: shared secret of the identity headers";
  }
  for (const item of fn.secretBindings) {
    const { binding } = item;
    if (binding.secretDelivery === "value") {
      // The pod receives the secret itself as `binding.name`.
      if (!envName.test(binding.name))
        throw new Error(`Secret binding ${binding.name} is not an env name`);
      secretNotes[binding.name] = binding.purpose;
      continue;
    }
    // Identifier delivery: the binding carries the name of the secret, which the platform's
    // secret source reads from the environment (or the mounted directory).
    const identifier = secretIdentifier(binding.value, stack.variables);
    if (identifier === undefined)
      throw new Error(
        `Secret binding ${binding.name} must name its secret with upper case letters, digits and underscores on Kubernetes (a stack variable or a literal)`,
      );
    env[binding.name] = identifier;
    secretNotes[identifier] = binding.purpose;
  }
  // Stack-level secrets (erasure peppers, channel secrets) and identifier-delivered adapter
  // secrets are read through the secret source by identifier; on a cluster the identifier is the
  // Secret key and the env name.
  for (const item of fn.secretReads) {
    const identifier = secretIdentifier(item.identifier, stack.variables);
    if (identifier === undefined)
      throw new Error(
        `Secret identifier for ${item.bindingName} must be a name of upper case letters, digits and underscores on Kubernetes`,
      );
    if (manifest.reservedBindings.includes(identifier))
      throw new Error(`Secret name ${identifier} is reserved by the platform`);
    secretNotes[identifier] ??= item.bindingName;
  }
  for (const read of stackSecretReads(fn, stack)) {
    const identifier = secretIdentifier(read.identifier, stack.variables);
    if (identifier === undefined)
      throw new Error(
        `Secret reference ${read.note} must be a name of upper case letters, digits and underscores on Kubernetes`,
      );
    secretNotes[identifier] ??= read.note;
  }
  const secrets = Object.keys(secretNotes).sort();
  const archiveRole = fn.roles.includes("archive");
  if (archiveRole)
    // K-D6: no static object-store credential reaches the archive pod, under any name.
    for (const name of [...secrets, ...Object.keys(env)])
      if (STATIC_KEY_ENV.test(name) || /^AWS_/.test(name))
        throw new Error(
          `The archive workload ${fn.id} would receive ${name}, a static credential: Kubernetes archive workloads use a workload identity only (K-D6). Give the blob selection withholdKeysFrom: ["archive"] (existingS3Blob) and remove other keys`,
        );
  const identity = archiveRole || (fn.roles.includes("api") && !!stack.archive);
  const scaled = fn.roles.some((item) => AUTOSCALED_ROLES.includes(item));
  const a = s.autoscaling ?? {};
  const enabled = a.enabled ?? scaled;
  const minReplicas = a.minReplicas ?? WORKLOAD_DEFAULTS.minReplicas;
  const baseline = enabled
    ? minReplicas
    : (s.replicas ?? WORKLOAD_DEFAULTS.replicas);
  const limitMemory =
    s.resources?.limits?.memory ??
    (s.memoryMb ? `${s.memoryMb}Mi` : undefined) ??
    "512Mi";
  const requests: Record<string, string> = {
    ...WORKLOAD_DEFAULTS.requests,
    ...s.resources?.requests,
  };
  const limits: Record<string, string> = {
    memory: limitMemory,
    ...(s.resources?.limits?.cpu ? { cpu: s.resources.limits.cpu } : {}),
  };
  return {
    secretNotes,
    workload: {
      roles: fn.roles,
      http,
      command: ["node", `/app/${fn.id}/index.mjs`],
      port: http.length ? DEFAULT_PORT : null,
      replicas: s.replicas ?? WORKLOAD_DEFAULTS.replicas,
      autoscaling: {
        enabled,
        minReplicas,
        maxReplicas:
          a.maxReplicas ?? Math.max(minReplicas, WORKLOAD_DEFAULTS.maxReplicas),
        targetCPUUtilizationPercentage:
          a.targetCPUUtilizationPercentage ??
          WORKLOAD_DEFAULTS.targetCPUUtilizationPercentage,
      },
      pdb: {
        enabled: (s.pdb?.enabled ?? true) && baseline >= 2,
        maxUnavailable:
          s.pdb?.maxUnavailable ?? WORKLOAD_DEFAULTS.maxUnavailable,
      },
      resources: { requests, limits },
      terminationGracePeriodSeconds:
        s.terminationGracePeriodSeconds ??
        (worker
          ? Math.max(WORKLOAD_DEFAULTS.workerGraceSec, (s.timeoutSec ?? 0) + 30)
          : WORKLOAD_DEFAULTS.httpGraceSec),
      ...(s.architecture
        ? { architecture: s.architecture === "x86_64" ? "amd64" : "arm64" }
        : {}),
      env,
      secrets,
      ...(identity
        ? {
            imageVariant: "archive" as const,
            workloadIdentity: true as const,
          }
        : {}),
      ...(archiveRole ? { tmpSizeLimit: ARCHIVE_TMP_SIZE_LIMIT } : {}),
    } as WorkloadInputs,
  };
}

/** The public ingest URL: configured, or derived from the exposure's first ingest host. */
export function publicIngestUrl(config: Resolved): string | undefined {
  if (config.publicIngestUrl) return config.publicIngestUrl;
  const e = config.exposure;
  const host = e?.host ?? e?.ingestHost;
  return host ? `${e?.tlsSecretName ? "https" : "http"}://${host}` : undefined;
}
/**
 * The origin the API names when it refuses a release-surface write: configured, or derived from
 * `exposure.releaseHost` (same scheme rule as the other hosts), or none.
 */
export function releaseUrl(config: Resolved): string | undefined {
  if (!config.roles.includes("release")) return undefined;
  if (config.releaseUrl) return config.releaseUrl;
  const e = config.exposure;
  return e?.releaseHost
    ? `${e.tlsSecretName ? "https" : "http"}://${e.releaseHost}`
    : undefined;
}
export function publicApiUrl(config: Resolved): string | undefined {
  if (config.publicApiUrl) return config.publicApiUrl;
  const e = config.exposure;
  const host = e?.host ?? e?.apiHost;
  return host ? `${e?.tlsSecretName ? "https" : "http"}://${host}` : undefined;
}

/** Secret keys the operator must provide, with the workloads that receive each. */
export interface RequiredSecret {
  name: string;
  purpose: string;
  workloads: string[];
}

export const infra: InfraDescriptor<Config, RoleSettings> = {
  // The chart is `infra/helm/errtraq`; this descriptor is the contract of its values file.
  module: { provider: "local", component: "errtraq", outputs: {} },
  inputs: (input, deployment): Record<string, InfraValue> =>
    valuesInputs(input, deployment, {}),
  bindings: [],
  capabilities: {},
  resources: {},
};

/**
 * The values tree of the chart for a stack: plain data only, never a secret value. Used by the
 * descriptor and by the generator (which also supplies the stack-level facts the view lacks).
 */
export function valuesInputs(
  input: Config,
  deployment: DeploymentView<RoleSettings>,
  stack: Pick<
    StackConfig,
    "variables" | "subjectIndex" | "archive" | "alerts"
  > & {
    name?: string;
    /** The build's unrendered `ui/site/index.html`; without it no shell is rendered. */
    uiShellTemplate?: string;
  },
): Record<string, InfraValue> {
  const config = configSchema.parse(input);
  const workloads: Record<string, InfraValue> = {};
  const secrets: Record<string, RequiredSecret> = {};
  const note = (fnId: string, notes: Record<string, string>): void => {
    for (const [name, purpose] of Object.entries(notes)) {
      const entry = secrets[name] ?? { name, purpose, workloads: [] };
      secrets[name] = entry;
      entry.workloads.push(fnId);
    }
  };
  let bootstrap: InfraValue = { enabled: false };
  for (const fn of deployment.functions) {
    if (fn.roles.includes("notifier") && fn.roles.length > 1)
      throw new Error(
        `The notifier role must be in split: ${fn.id} would give the hot paths the notifier's egress and channel secrets (list notifier in roles and split)`,
      );
    const { workload, secretNotes } = workloadInputs(
      fn as DeploymentFunction<RoleSettings>,
      config,
      stack,
    );
    note(fn.id, secretNotes);
    if (fn.roles.includes("bootstrap")) {
      bootstrap = {
        enabled: true,
        workload: fn.id,
        command: [...workload.command, BOOTSTRAP_FLAG],
        env: workload.env,
        secrets: workload.secrets,
        resources: workload.resources,
        ...(workload.architecture
          ? { architecture: workload.architecture }
          : {}),
      };
      continue;
    }
    workloads[fn.id] = workload as unknown as InfraValue;
  }
  // Each job runs in the workload that hosts its role: `cron`, or the `archive` workload for the
  // planner, `retention` and `erasure-worker` of a stack with an archive.
  const cronJobs: Record<string, InfraValue> = {};
  for (const job of hostedCronJobs(stack)) {
    const host = deployment.functions.find((fn) => fn.roles.includes(job.role));
    if (!host || !workloads[host.id]) continue;
    cronJobs[job.name] = {
      workload: host.id,
      schedule: job.schedule,
      command: [
        ...(workloads[host.id] as unknown as WorkloadInputs).command,
        JOB_FLAG,
        job.name,
      ],
    };
  }
  return {
    ...(stack.name === undefined ? {} : { stackName: stack.name }),
    image: {
      repository: config.image,
      digest: config.imageDigest ?? "",
    },
    ...(config.archiveImage
      ? {
          archiveImage: {
            repository: config.archiveImage,
            digest: config.archiveImageDigest ?? "",
          },
        }
      : {}),
    workloads,
    cronJobs,
    bootstrap,
    secrets: {
      mode: "existingSecret",
      required: Object.values(secrets)
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .map((item) => ({
          name: item.name,
          purpose: item.purpose,
          workloads: [...new Set(item.workloads)].sort(),
        })),
    },
    ...(config.exposure ? { exposure: exposureInputs(config) } : {}),
    // Forgeable identity headers are trusted only from the named proxy pods: the chart refuses to
    // render without a NetworkPolicy whose ingress peers each select pods.
    ...(unsignedProxy(config) ? { networkPolicy: { trustedProxy: true } } : {}),
    ...issuerValues(config),
  };
}

/** The chart's `issuer.tls` switch: the generated part only; the Secret names are the operator's. */
function issuerValues(config: Resolved): Record<string, InfraValue> {
  const tls =
    config.tokenIssuer === undefined
      ? undefined
      : splitIssuerSettings(config.tokenIssuer).tls;
  if (tls === undefined) return {};
  const settings = tls as IssuerTlsSettings;
  return {
    issuer: {
      tls: {
        enabled: true,
        clientCa: { enabled: settings.clientCa === true },
        ...(settings.expose ? { expose: settings.expose } : {}),
      },
    },
  };
}

function exposureInputs(config: Resolved): InfraValue {
  const e = config.exposure;
  if (!e) return null;
  const ingestHost = (e.host ?? e.ingestHost) as string;
  const apiHost = (e.host ?? e.apiHost) as string;
  return {
    kind: e.kind,
    ...(e.className ? { className: e.className } : {}),
    ...(e.tlsSecretName ? { tlsSecretName: e.tlsSecretName } : {}),
    ...(e.parentRefs ? { parentRefs: e.parentRefs as InfraValue } : {}),
    // The UI lives at `/` of the API host; on a shared host that route must be named.
    uiAtRoot: config.ui !== undefined,
    hosts: {
      ...(config.http.includes("ingest") ? { ingest: ingestHost } : {}),
      ...(config.http.includes("api") ? { api: apiHost } : {}),
      ...(e.issuerHost ? { issuer: e.issuerHost } : {}),
      ...(e.releaseHost ? { release: e.releaseHost } : {}),
    },
  };
}

export function kubernetes(config: Config): PlatformSelection {
  return {
    manifest,
    infra,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/errtraq-platform-kubernetes",
  };
}
