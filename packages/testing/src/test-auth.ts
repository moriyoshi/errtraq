import type { AuthSettings } from "@moriyoshi/errtraq-core";
import {
  type ErrtraqKeyPair,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
} from "@moriyoshi/errtraq-core";

/** Seconds since the epoch at the default `FakeClock` start. */
export const TEST_NOW = Date.parse("2024-01-01T00:00:00.000Z") / 1000;
/** The fixed issuer string the test deployments trust. */
export const TEST_ISSUER = "errtraq:test";

export interface TestAuth {
  /** Pass as the API's `auth` setting. */
  settings: AuthSettings;
  keys: ErrtraqKeyPair;
  /**
   * An errtraq-signed JWT for `org`. `now` is seconds since the epoch and should match the clock
   * the API under test runs on; the default lifetime is 12 hours.
   */
  mint(
    org: string,
    scopes?: readonly string[],
    options?: { now?: number; ttlSec?: number; subject?: string },
  ): Promise<string>;
  /** `{ authorization: "Bearer <jwt>" }` for `org` with the given scopes. */
  headers(
    org: string,
    scopes?: readonly string[],
    options?: { now?: number },
  ): Promise<{ authorization: string }>;
}

/** An `errtraq` issuer over a fresh key pair, and a minter for it: the auth every API test uses. */
export async function createTestAuth(
  options: { now?: number; issuer?: string; notBefore?: number } = {},
): Promise<TestAuth> {
  const keys = await generateErrtraqKeyPair();
  const issuer = options.issuer ?? TEST_ISSUER;
  const defaultNow = options.now ?? TEST_NOW;
  const mint: TestAuth["mint"] = (org, scopes, mintOptions = {}) =>
    mintErrtraqJwt({
      privateJwk: keys.privateJwk,
      issuer,
      org,
      ...(scopes ? { scopes } : {}),
      now: mintOptions.now ?? defaultNow,
      ttlSec: mintOptions.ttlSec ?? 12 * 3600,
      ...(mintOptions.subject ? { subject: mintOptions.subject } : {}),
    });
  return {
    keys,
    settings: {
      issuers: [
        {
          preset: "errtraq",
          issuer,
          audience: "errtraq",
          jwks: keys.publicJwks,
          algorithms: ["ES256"],
          ...(options.notBefore ? { notBefore: options.notBefore } : {}),
        },
      ],
    },
    mint,
    headers: async (org, scopes, mintOptions) => ({
      authorization: `Bearer ${await mint(org, scopes, mintOptions)}`,
    }),
  };
}
