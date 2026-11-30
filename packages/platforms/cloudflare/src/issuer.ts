import {
  assertSignerListed,
  type Logger,
  type PublicKeyTokenSigner,
  parseDeliveredIssuerConfig,
} from "@moriyoshi/errtraq-core/runtime";
import {
  type ClientCertificate,
  createIssuerApp,
  normalizeThumbprint,
} from "@moriyoshi/errtraq-http";

/**
 * The client certificate as Cloudflare's edge reports it (`request.cf.tlsClientAuth`, filled by the
 * edge from the TLS handshake; a client cannot set it, unlike a header). `certVerified` must be
 * `SUCCESS` and the certificate not revoked for the chain to count as verified. The edge exposes no
 * SANs, so SAN entries never match here. Documented fields:
 * https://developers.cloudflare.com/ssl/client-certificates/client-certificate-variables/
 */
export function cloudflareClientCertificate(
  request: Request,
): ClientCertificate | undefined {
  const auth = (request as { cf?: { tlsClientAuth?: Record<string, unknown> } })
    .cf?.tlsClientAuth;
  if (auth?.certPresented !== "1" || !auth) return undefined;
  const text = (key: string) =>
    typeof auth[key] === "string" && auth[key]
      ? (auth[key] as string)
      : undefined;
  const fingerprint = text("certFingerprintSHA256");
  if (!fingerprint) return undefined;
  const seconds = (key: string) => {
    const value = text(key);
    const ms = value === undefined ? Number.NaN : Date.parse(value);
    return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
  };
  const notBefore = seconds("certNotBefore");
  const notAfter = seconds("certNotAfter");
  const subjectDn = text("certSubjectDNRFC2253");
  const issuerDn = text("certIssuerDNRFC2253");
  return {
    chainVerified: auth.certVerified === "SUCCESS" && auth.certRevoked !== "1",
    ...(subjectDn ? { subjectDn } : {}),
    ...(issuerDn ? { issuerDn } : {}),
    fingerprintSha256: normalizeThumbprint(fingerprint),
    ...(notBefore === undefined ? {} : { notBefore }),
    ...(notAfter === undefined ? {} : { notAfter }),
  };
}

export interface IssuerFetchOptions {
  signer: PublicKeyTokenSigner;
  /** The delivered `ERRTRAQ_ISSUER_CONFIG` value. */
  config: string | undefined;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  /** Seconds since the epoch. */
  now?: () => number;
}

/**
 * The fetch handler of the issuer Worker: the token issuer app on its own route. The Worker has no
 * D1, R2 or queue binding, and its only secret is the signing key (`signer-secret`). A malformed or
 * missing configuration fails at initialization, before a request is served.
 */
export function createIssuerFetch(
  options: IssuerFetchOptions,
): (request: Request) => Promise<Response> {
  const delivered = parseDeliveredIssuerConfig(options.config);
  // A literal key set in the API's errtraq entry must list this signer (module outputs cannot drift).
  assertSignerListed(options.signer, delivered.apiKeyIds);
  const app = createIssuerApp({
    settings: delivered.settings,
    signer: options.signer,
    issuer: delivered.issuer,
    audience: delivered.audience,
    peerCertificate: cloudflareClientCertificate,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return async (request) => app.fetch(request);
}
