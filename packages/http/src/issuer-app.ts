import {
  type Logger,
  MTLS_AUTH_METHODS,
  mintErrtraqJwt,
  type PublicKeyTokenSigner,
  parseScopeParameter,
  resolveTokenGrant,
  type TokenIssuerSettings,
} from "@moriyoshi/errtraq-core/runtime";
import { Hono } from "hono";
import {
  authenticatorsFor,
  type ClientAuthenticator,
  type ClientAuthResult,
} from "./client-auth.js";
import type { ClientCertificate } from "./client-cert-auth.js";
import { createSigninApp } from "./signin-app.js";

/** Largest form body the token endpoint reads. */
const MAX_BODY_BYTES = 8 * 1024;
const FORM = "application/x-www-form-urlencoded";

export interface IssuerAppOptions {
  settings: TokenIssuerSettings;
  /** Signs the issued tokens; its public key is what the API's `errtraq` issuer lists. */
  signer: PublicKeyTokenSigner;
  /** `iss` of issued tokens: `errtraq:<stack name>`, equal to the API's errtraq issuer. */
  issuer: string;
  /** `aud` of issued tokens: the API's errtraq issuer's audience. */
  audience: string;
  /** Defaults to what the settings' client entries call for. */
  authenticators?: readonly ClientAuthenticator[];
  /** Reaches STS for the `aws-iam` method and GitHub for the sign-in; replaced in tests. */
  fetch?: typeof fetch;
  /**
   * The mTLS source (design section 4.4.1): the verified client certificate of this request, taken
   * from the TLS layer or the edge that terminated it (`env` is Hono's per-request environment).
   * Never derived from a header. Required when a client uses an mTLS method, which otherwise
   * fails at initialization.
   */
  peerCertificate?: (
    request: Request,
    env: unknown,
  ) => ClientCertificate | undefined;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  /** Seconds since the epoch. */
  now?: () => number;
}

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" } as const;

function oauthError(
  status: 400 | 401 | 405 | 500,
  error: string,
  description?: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      error,
      ...(description ? { error_description: description } : {}),
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...NO_STORE,
        ...extra,
      },
    },
  );
}

/** The request body as UTF-8 text, or undefined when it is larger than the limit. */
async function boundedText(request: Request): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function payloadClaim(token: string, name: string): string | undefined {
  try {
    const segment = token.split(".")[1] ?? "";
    const json = JSON.parse(
      atob(segment.replaceAll("-", "+").replaceAll("_", "/")),
    ) as Record<string, unknown>;
    const value = json[name];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The token issuer (design sections 6 to 8): an OAuth 2.0 token endpoint for machine clients
 * (`client_credentials` with `private_key_jwt`), the signer's JWKS and RFC 8414 metadata. Web
 * standard APIs only. No CORS, cookies, redirects or HTML: browsers are not clients (decision D8:
 * a single-page app's own backend calls this and hands the token on). The one exception is the
 * opt-in GitHub sign-in for the web UI (decision D14), confined to its own routes under `/signin`.
 *
 * The `issuer` role on Lambda, Cloud Run, Cloudflare and Kubernetes mounts this same app on its own
 * origin; standalone serves it on its own listener.
 */
export function createIssuerApp(options: IssuerAppOptions): Hono {
  const { settings, signer, logger } = options;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const tokenEndpoint = `${settings.publicUrl}/token`;
  const authenticators =
    options.authenticators ??
    authenticatorsFor(settings, options.fetch ? { fetch: options.fetch } : {});
  const clients = new Map(
    settings.clients.map((client) => [client.id, client]),
  );
  const mtlsClient = settings.clients.find((client) =>
    (MTLS_AUTH_METHODS as readonly string[]).includes(client.auth.method),
  );
  if (mtlsClient && !options.peerCertificate)
    throw new Error(
      `Client ${mtlsClient.id} uses ${mtlsClient.auth.method}, but this platform supplies no verified client certificate (a forwarded certificate header is never trusted)`,
    );
  const methods = authenticators.flatMap((a) =>
    a.method === "client_secret"
      ? ["client_secret_basic", "client_secret_post"]
      : [a.method],
  );

  const app = new Hono({ strict: false });
  // Every answer, errors included, must stay out of caches.
  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(NO_STORE))
      if (!c.res.headers.has(name)) c.header(name, value);
  });

  app.post("/token", async (c) => {
    const refused = (
      status: 400 | 401,
      error: string,
      reason: string,
      description?: string,
    ) => {
      logger?.warn("Token request refused", { error, reason });
      // RFC 6749 5.2: a failed Authorization header attempt is a 401 that names the scheme.
      const basic = /^basic(?:\s|$)/i.test(c.req.header("authorization") ?? "");
      return oauthError(
        status,
        error,
        description,
        status === 401 && basic
          ? { "www-authenticate": 'Basic realm="token"' }
          : {},
      );
    };
    const type = (c.req.header("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (type !== FORM)
      return refused(400, "invalid_request", "content type", `Use ${FORM}`);
    const text = await boundedText(c.req.raw);
    if (text === undefined)
      return refused(400, "invalid_request", "body too large");
    const params = new URLSearchParams(text);
    const names = new Set<string>();
    params.forEach((_value, name) => {
      names.add(name);
    });
    for (const name of names)
      if (params.getAll(name).length > 1)
        return refused(
          400,
          "invalid_request",
          "repeated parameter",
          "A parameter must not be repeated",
        );
    if (!params.has("grant_type"))
      return refused(
        400,
        "invalid_request",
        "missing grant_type",
        "grant_type is required",
      );
    if (params.get("grant_type") !== "client_credentials")
      return refused(
        400,
        "unsupported_grant_type",
        "grant type",
        "Only client_credentials is supported",
      );

    const clientCertificate = options.peerCertificate?.(c.req.raw, c.env);
    const request = {
      params,
      headers: c.req.raw.headers,
      tokenEndpoint,
      now: now(),
      ...(clientCertificate ? { clientCertificate } : {}),
    };
    const applying = authenticators.filter((a) => a.applies(request));
    // RFC 6749 2.3: one authentication method per request.
    if (applying.length > 1)
      return refused(
        400,
        "invalid_request",
        "several client authentication methods",
        "Use exactly one client authentication method",
      );
    const authenticator = applying[0];
    if (!authenticator)
      return refused(
        401,
        "invalid_client",
        "no client authentication",
        "Client authentication failed",
      );
    let result: ClientAuthResult;
    try {
      result = await authenticator.authenticate(request);
    } catch (error) {
      logger?.error("Client authentication failed unexpectedly", {
        method: authenticator.method,
        error: String(error),
      });
      return oauthError(500, "server_error");
    }
    if (!result.ok)
      return result.error === "invalid_request"
        ? refused(400, "invalid_request", result.reason, "Malformed request")
        : refused(
            401,
            "invalid_client",
            result.reason,
            "Client authentication failed",
          );
    const client = clients.get(result.clientId);
    // A proof for a client registered with another method does not count.
    if (!client || client.auth.method !== authenticator.method)
      return refused(
        401,
        "invalid_client",
        "client not registered for method",
        "Client authentication failed",
      );

    const grant = resolveTokenGrant(
      settings,
      client,
      parseScopeParameter(params.get("scope")),
    );
    if (!grant.ok) {
      logger?.warn("Token request refused", {
        error: grant.error,
        client: client.id,
      });
      return oauthError(400, grant.error, grant.description);
    }
    let token: string;
    const issuedAt = now();
    try {
      token = await mintErrtraqJwt({
        signer,
        issuer: options.issuer,
        audience: options.audience,
        org: grant.org,
        scopes: grant.scopes,
        ttlSec: grant.lifetimeSec,
        subject: `client:${client.id}`,
        now: issuedAt,
      });
    } catch (error) {
      logger?.error("Token signing failed", { error: String(error) });
      return oauthError(500, "server_error");
    }
    // The audit line: who, what, how long. Never the assertion or the token.
    logger?.info("Token issued", {
      client: client.id,
      method: result.evidence.method,
      org: grant.org,
      scope: grant.scopes.join(" "),
      lifetimeSec: grant.lifetimeSec,
      expiresAt: issuedAt + grant.lifetimeSec,
      tokenId: payloadClaim(token, "jti"),
      assertionId: result.evidence.jti,
      ...(result.evidence.principal
        ? { principal: result.evidence.principal }
        : {}),
      ...(result.evidence.certificate
        ? { certificate: result.evidence.certificate }
        : {}),
    });
    return c.json({
      access_token: token,
      token_type: "Bearer",
      expires_in: grant.lifetimeSec,
      scope: grant.scopes.join(" "),
    });
  });
  app.all("/token", () =>
    oauthError(405, "invalid_request", "Use POST", { allow: "POST" }),
  );

  app.get("/.well-known/jwks.json", (c) => {
    c.header("cache-control", "public, max-age=300");
    return c.json({ keys: [signer.publicJwk] });
  });
  app.get("/.well-known/oauth-authorization-server", (c) => {
    c.header("cache-control", "public, max-age=300");
    return c.json({
      issuer: settings.publicUrl,
      token_endpoint: tokenEndpoint,
      jwks_uri: `${settings.publicUrl}/.well-known/jwks.json`,
      grant_types_supported: ["client_credentials"],
      token_endpoint_auth_methods_supported: methods,
      token_endpoint_auth_signing_alg_values_supported: ["ES256"],
      // Issued tokens are bearer tokens: no `cnf` `x5t#S256` binding (design section 4.4.1).
      ...(methods.some((m) =>
        (MTLS_AUTH_METHODS as readonly string[]).includes(m),
      )
        ? { tls_client_certificate_bound_access_tokens: false }
        : {}),
    });
  });
  if (settings.signin)
    app.route(
      "/signin",
      createSigninApp({
        settings: settings.signin,
        publicUrl: settings.publicUrl,
        signer,
        issuer: options.issuer,
        audience: options.audience,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(logger ? { logger } : {}),
        now,
      }),
    );
  // Nothing else is served: no UI, no health detail beyond liveness.
  app.get("/health", (c) => c.json({ status: "ok" }));
  return app;
}
