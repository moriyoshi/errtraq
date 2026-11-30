import {
  assertSignerListed,
  type Logger,
  type PublicKeyTokenSigner,
  parseDeliveredIssuerConfig,
} from "@moriyoshi/errtraq-core/runtime";
import { createIssuerApp } from "@moriyoshi/errtraq-http";

export interface IssuerHandlerOptions {
  /** The stack's signer (Cloud KMS or secret); the only thing this service holds besides its settings. */
  signer: PublicKeyTokenSigner;
  /** The delivered `ERRTRAQ_ISSUER_CONFIG` value. */
  config: string | undefined;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  /** Seconds since the epoch. */
  now?: () => number;
}

/**
 * The Web `fetch` handler of the `issuer` service: the token issuer app (a token endpoint, the
 * signer's JWKS and the RFC 8414 metadata) on its own URL. It needs no store, queue, blob or KV
 * adapter and serves no internal route (no push, cron or bootstrap). A malformed or missing
 * configuration fails at initialization, before a request can be served.
 */
export function createIssuerHandler(
  options: IssuerHandlerOptions,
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
