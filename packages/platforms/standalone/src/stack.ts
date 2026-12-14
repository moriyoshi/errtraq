import {
  type AuthSettingsInput,
  authSettingsProblem,
  configReference,
  type InfraDescriptor,
  type PlatformManifest,
  type PlatformSelection,
  tokenIssuerProblem,
  uiBlockFields,
  uiConfigProblem,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

const publicUrl = z
  .string()
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, "Public URL must be an HTTP(S) origin without credentials");
/** An exact CORS origin: scheme, host and optional port, no path; never a wildcard. */
export const corsOrigins = z
  .array(
    z.string().refine((value) => {
      try {
        const url = new URL(value);
        return (
          ["http:", "https:"].includes(url.protocol) && url.origin === value
        );
      } catch {
        return false;
      }
    }, "CORS origin must be an exact HTTP(S) origin without a path"),
  )
  .min(1)
  .max(20);
const isObject = (value: unknown) =>
  !!value && typeof value === "object" && !Array.isArray(value);
/**
 * Where the token issuer's signing key comes from: a private JWK file (0600, resolved against the
 * working directory) or a secret in the platform's secret source. Standalone has no KMS.
 */
const signerSchema = (text: z.ZodType<unknown>) =>
  z.union([
    z.strictObject({ keyFile: text }),
    z.strictObject({ secretId: text }),
  ]);
/** The listener and signer of the issuer; the rest of `tokenIssuer` is the core policy (clients, lifetimes). */
function issuerListenerSchema(references: boolean) {
  const text = references
    ? configReference(z.string().min(1))
    : z.string().min(1);
  const port = z.number().int().min(0).max(65535);
  return z.object({
    host: text.optional(),
    port: (references ? configReference(port) : port).optional(),
    signer: signerSchema(text),
    tls: z
      .strictObject({
        certFile: text,
        keyFile: text,
        clientCaFile: text.optional(),
      })
      .optional(),
  });
}
/** The first problem in `tokenIssuer`, or undefined: shape of the listener and signer, then core policy. */
function tokenIssuerSettingsProblem(
  config: { tokenIssuer?: unknown; issuers?: unknown },
  references: boolean,
): string | undefined {
  if (config.tokenIssuer === undefined) return undefined;
  if (!isObject(config.tokenIssuer)) return "tokenIssuer must be an object";
  const { host, port, signer, tls, ...policy } = config.tokenIssuer as Record<
    string,
    unknown
  >;
  const shape = issuerListenerSchema(references).safeParse({
    host,
    port,
    signer,
    tls,
  });
  if (!shape.success) {
    const issue = shape.error.issues[0];
    return `tokenIssuer.${(issue?.path ?? []).join(".") || "signer"}: ${
      issue?.path[0] === "signer"
        ? "signer must be { keyFile } or { secretId }"
        : issue?.message
    }`;
  }
  const problem = tokenIssuerProblem(
    { tokenIssuer: policy, issuers: config.issuers },
    { resolved: !references, mtls: true },
  );
  if (problem) return problem;
  // mTLS needs the issuer's own TLS listener (design section 4.4.1): the TLS stack is the verifier.
  const methods = new Set(
    (Array.isArray(policy.clients) ? policy.clients : []).map(
      (client) => (client as { auth?: { method?: unknown } })?.auth?.method,
    ),
  );
  const tlsConfig = tls as { clientCaFile?: string } | undefined;
  if (
    (methods.has("tls_client_auth") ||
      methods.has("self_signed_tls_client_auth")) &&
    !tlsConfig
  )
    return "tokenIssuer.tls { certFile, keyFile } is required with an mTLS client: the issuer terminates TLS itself";
  if (methods.has("tls_client_auth") && !tlsConfig?.clientCaFile)
    return "tokenIssuer.tls.clientCaFile is required with a tls_client_auth client: the CA the client certificates chain to";
  if (tlsConfig && !methods.has("tls_client_auth") && tlsConfig.clientCaFile)
    return "tokenIssuer.tls.clientCaFile is only for tls_client_auth clients";
  return undefined;
}
/** Default port of the issuer's own listener. */
export const TOKEN_ISSUER_DEFAULT_PORT = 8788;
const baseConfigSchema = z.strictObject({
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  host: z.string().min(1).default("127.0.0.1"),
  publicUrl: publicUrl.optional(),
  port: z.number().int().min(0).max(65535).default(8787),
  tokenDirectory: z.string().min(1).default(".errtraq"),
  /**
   * Origins allowed to call the API from a browser (a UI served from another origin). Absent
   * means no CORS headers; the UI this process serves itself (`ui`) is same origin.
   */
  apiCorsOrigins: corsOrigins.optional(),
  /**
   * Serve the web UI at `/`: the installed `@moriyoshi/errtraq-ui` (or `directory`, relative to the
   * stack file), with the settings the stack implies (see `uiConfigOf`). The process renders the
   * shell once at start; `ERRTRAQ_UI_DIR` names the files at run time (`errtraq build` copies them
   * into the image, `errtraq dev` points it at the package).
   */
  ui: z.strictObject(uiBlockFields).optional(),
  /**
   * Trusted JWT issuers: external OIDC issuers, CI presets (`github-actions`, `gitlab`), `supabase` and
   * errtraq-signed JWTs (`errtraq`). A token is verified by the issuer its `iss` names, with that
   * issuer's keys and rules only. See `IssuerSettings` in `@moriyoshi/errtraq-core`.
   */
  issuers: z.custom<AuthSettingsInput["issuers"]>(Array.isArray).optional(),
  /** @deprecated Use `issuers`; accepted as a one-element list. */
  oidc: z.custom<AuthSettingsInput["oidc"]>(isObject).optional(),
  /**
   * The token issuer role (TOKEN_ISSUER_DESIGN.md): an OAuth token endpoint for machine clients on
   * its own listener (`host`, `port`, default 8788; `publicUrl` is its own origin and the
   * assertion audience, never the API's). `signer` is `{ keyFile }` or `{ secretId }`; `clients`,
   * `lifetimeSec` (default 12 hours) and `maxLifetimeSec` are described in the auth docs. Needs an
   * `issuers` entry with preset `errtraq` whose `jwks` lists the signer's public key. Off unless set.
   * The function platforms use the stack-level `signer` and the `issuer` role instead.
   */
  tokenIssuer: z.custom<Record<string, unknown>>(isObject).optional(),
  /**
   * A built-in OIDC issuer for local development (`/_dev/oidc/`): the UI's normal sign-in works
   * with no identity provider, and every sign-in is the same fixed local user. Refused unless the
   * server binds to a loopback host with a fixed port; the other platforms do not accept it.
   * `errtraq dev` turns it on itself.
   */
  devIssuer: z.boolean().optional(),
  /**
   * Identity asserted by a proxy in front of this server: a signed assertion header (preset for
   * Google IAP, Cloudflare Access, AWS ALB, Pomerium) or, behind a verified shared secret,
   * plain identity headers. Off unless set.
   */
  proxyAuth: z.custom<AuthSettingsInput["proxy"]>(isObject).optional(),
  rateLimit: z.number().int().positive().nullable().default(60),
  rateWindowSec: z.number().int().positive().default(60),
  roles: z
    .array(z.enum(["ingest", "api", "consumer", "record", "cron", "notifier"]))
    .default(["ingest", "api", "consumer", "cron"]),
  split: z
    .array(z.enum(["ingest", "api", "consumer", "record", "cron"]))
    .max(0)
    .default([]),
  http: z.array(z.enum(["ingest", "api"])).default(["ingest", "api"]),
  /**
   * Run a cron job every N seconds instead of on its UTC schedule (the schedules are hourly, which
   * is too slow for local archive runs and tests). Only the archive and erasure jobs are overridable.
   */
  cronIntervalSec: z
    .partialRecord(
      z.enum(["archive-planner", "retention", "erasure-worker"]),
      z.number().int().positive(),
    )
    .optional(),
  /**
   * Bound on the total life of an archived event in days (counted from receivedAt); each project's
   * `retentionDays` is the hot-tier age and must be smaller. Absent keeps archived events forever.
   */
  archiveRetentionDays: z.number().int().positive().optional(),
  settings: z
    .partialRecord(
      z.enum(["ingest", "api", "consumer", "record", "cron"]),
      z.strictObject({
        memoryMb: z.number().int().positive().optional(),
        timeoutSec: z.number().int().positive().optional(),
        architecture: z.enum(["x86_64", "arm64"]).optional(),
      }),
    )
    .optional(),
});
const portWithReference = configReference(
  z.number().int().min(0).max(65535),
).default(8787);
/** Hosts the development issuer may be served on: this machine only. */
export function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}
/** The reason a development issuer cannot run with this binding, or undefined. */
export function devIssuerProblem(config: {
  host: string;
  port: number;
}): string | undefined {
  if (!isLoopbackHost(config.host))
    return `devIssuer is refused on host ${config.host}: it signs anyone in, so the server must bind to a loopback host (127.0.0.1, localhost or ::1)`;
  if (config.port === 0)
    return "devIssuer needs a fixed port (not 0): its issuer URL names the port";
  return undefined;
}
export const configSchema = baseConfigSchema
  .superRefine((config, ctx) => {
    const problem = authSettingsProblem(config, { resolved: true });
    if (problem) ctx.addIssue({ code: "custom", message: problem });
    const dev = config.devIssuer ? devIssuerProblem(config) : undefined;
    if (dev) ctx.addIssue({ code: "custom", message: dev });
    const issuer = tokenIssuerSettingsProblem(config, false);
    if (issuer) ctx.addIssue({ code: "custom", message: issuer });
    const ui = uiConfigProblem(config);
    if (ui) ctx.addIssue({ code: "custom", message: ui, path: ["ui"] });
  })
  .refine(
    (config) =>
      config.roles.length >= 4 &&
      new Set(config.roles).size === config.roles.length &&
      ["ingest", "api", "consumer", "cron"].every((role) =>
        config.roles.includes(role as "ingest" | "api" | "consumer" | "cron"),
      ),
    { message: "Standalone deploys all roles in one process" },
  )
  .refine(
    (config) => !config.settings || Object.keys(config.settings).length === 0,
    { message: "Standalone does not support function resource settings" },
  );
export type StandaloneConfig = z.input<typeof configSchema>;
const stackConfigSchema = baseConfigSchema
  .extend({
    logLevel: configReference(
      z.enum(["debug", "info", "warn", "error"]),
    ).default("info"),
    host: configReference(z.string().min(1)).default("127.0.0.1"),
    publicUrl: configReference(publicUrl).optional(),
    port: portWithReference,
    tokenDirectory: configReference(z.string().min(1)).default(".errtraq"),
    apiCorsOrigins: configReference(corsOrigins).optional(),
    ui: z.strictObject(uiBlockFields).optional(),
  })
  .superRefine((config, ctx) => {
    const problem = authSettingsProblem(config);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
    const ui = uiConfigProblem(config);
    if (ui) ctx.addIssue({ code: "custom", message: ui, path: ["ui"] });
    const issuer = tokenIssuerSettingsProblem(config, true);
    if (issuer) ctx.addIssue({ code: "custom", message: issuer });
  })
  .refine(
    (config) =>
      config.roles.length >= 4 &&
      new Set(config.roles).size === config.roles.length &&
      ["ingest", "api", "consumer", "cron"].every((role) =>
        config.roles.includes(role as "ingest" | "api" | "consumer" | "cron"),
      ),
    { message: "Standalone deploys all roles in one process" },
  )
  .refine(
    (config) => !config.settings || Object.keys(config.settings).length === 0,
    { message: "Standalone does not support function resource settings" },
  );
type StandaloneStackConfig = z.input<typeof stackConfigSchema>;
export const manifest: PlatformManifest = {
  id: "standalone",
  kind: "platform",
  runtime: "node",
  compute: "long-lived",
  provides: [
    "writable-filesystem",
    "long-lived-process",
    "shared-process-state",
  ],
  authorization: "none",
  bindingKinds: ["env", "secret"],
  // Runtime environment values reach adapters directly and are never emitted as infrastructure.
  valueSecrets: "external",
  // The process's secret source reads the reference as the name of an environment variable.
  secretReference: {
    pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
    description:
      "the name of an environment variable: letters, digits and underscores, not starting with a digit",
  },
  configReferenceKinds: ["env", "variable"],
  reservedBindings: [],
  configSchema: stackConfigSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
  // The one process runs the notifier too (M7b); validation adds the role for a stack with alerts.
  supportsAlerts: true,
};
export const infra: InfraDescriptor<StandaloneStackConfig> = {
  module: { provider: "local", component: "standalone", outputs: {} },
  inputs: () => ({}),
  bindings: [],
  capabilities: {},
  resources: {},
};
export function standalone(
  config: StandaloneStackConfig = {},
): PlatformSelection {
  return {
    manifest,
    infra,
    runtimeModule: "@moriyoshi/errtraq-platform-standalone",
    config,
  };
}
