import {
  assertSignerListed,
  type Logger,
  type PublicKeyTokenSigner,
  parseDeliveredIssuerConfig,
} from "@moriyoshi/errtraq-core/runtime";
import {
  createIssuerApp,
  type IssuerAppOptions,
} from "@moriyoshi/errtraq-http";

export interface IssuerHandlerOptions {
  /** The stack's signer (a Secret key, or Cloud KMS reached with the pod's identity). */
  signer: PublicKeyTokenSigner;
  /** The delivered `ERRTRAQ_ISSUER_CONFIG` value. */
  config: string | undefined;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  /** Seconds since the epoch. */
  now?: () => number;
  /**
   * The verified client certificate of the connection (design section 4.4.1), from the TLS socket
   * the issuer terminates itself; never from a header. Without it an mTLS client refuses to start.
   */
  peerCertificate?: IssuerAppOptions["peerCertificate"];
}

/**
 * The Web `fetch` handler of the `issuer` workload: the token issuer app (a token endpoint, the
 * signer's JWKS and the RFC 8414 metadata) on the workload's own origin. It needs no store, queue,
 * blob or KV adapter and serves no internal route. A malformed or missing configuration, or a
 * signer the API's `errtraq` issuer entry does not list, fails at initialization: the pod exits
 * and the kubelet restarts it with backoff, and `/ready` is never true.
 */
export function createIssuerHandler(
  options: IssuerHandlerOptions,
): (request: Request, env?: unknown) => Promise<Response> {
  const delivered = parseDeliveredIssuerConfig(options.config);
  assertSignerListed(options.signer, delivered.apiKeyIds);
  const app = createIssuerApp({
    settings: delivered.settings,
    signer: options.signer,
    issuer: delivered.issuer,
    audience: delivered.audience,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.peerCertificate
      ? { peerCertificate: options.peerCertificate }
      : {}),
  });
  return async (request, env) => app.fetch(request, env);
}
