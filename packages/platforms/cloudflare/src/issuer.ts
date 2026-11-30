import {
  assertSignerListed,
  type Logger,
  type PublicKeyTokenSigner,
  parseDeliveredIssuerConfig,
} from "@moriyoshi/errtraq-core/runtime";
import { createIssuerApp } from "@moriyoshi/errtraq-http";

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
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return async (request) => app.fetch(request);
}
