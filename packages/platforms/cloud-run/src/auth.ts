import {
  CLOUD_PLATFORM_SCOPE,
  type Fetch,
  GcpTokenVerificationError,
  MetadataTokenSource,
  type TokenSource,
  verifyGoogleIdToken,
} from "@moriyoshi/errtraq-gcp-auth";

/**
 * OAuth scope of a Cloud SQL IAM login token. TO VERIFY (G8): that the metadata server issues it
 * for the function's service account on Cloud Run, and whether `cloud-platform` would also do.
 */
export const SQL_LOGIN_SCOPE =
  "https://www.googleapis.com/auth/sqlservice.login";

type Headers =
  | globalThis.Headers
  | Readonly<Record<string, string | undefined>>;
export function bearerToken(headers: Headers): string | undefined {
  const value =
    headers instanceof globalThis.Headers
      ? headers.get("authorization")
      : (headers.authorization ??
        Object.entries(headers).find(
          ([name]) => name.toLowerCase() === "authorization",
        )?.[1]);
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(value ?? "");
  return match?.[1];
}

export interface OidcVerifierOptions {
  /** The audience the platform module put on the push subscription or Scheduler job. */
  audience: string | undefined;
  /** The invoker identity; omitted only for the operator route, where Cloud Run IAM decides. */
  email?: string | undefined;
  /** Require `email` to be set, so a missing binding fails closed. */
  requireEmail?: boolean;
  verify?: typeof verifyGoogleIdToken;
  logger?: {
    warn(message: string, fields?: Record<string, unknown>): void;
    debug?(message: string): void;
  };
  logPushTokenAge?: boolean;
}
/**
 * Verify a Google-signed ID token from the `Authorization` header (signature, issuer, audience,
 * expiry and, when configured, the invoker service account). Fails closed: a missing audience or
 * email binding rejects every request. The reason is logged without the token.
 */
export function createOidcVerifier(
  options: OidcVerifierOptions,
): (headers: Headers) => Promise<boolean> {
  const verify = options.verify ?? verifyGoogleIdToken;
  return async (headers) => {
    const token = bearerToken(headers);
    if (
      !token ||
      !options.audience ||
      (options.requireEmail && !options.email)
    ) {
      options.logger?.warn("OIDC verification rejected a request", {
        reason: !token ? "missing token" : "missing binding",
      });
      return false;
    }
    try {
      const claims = await verify(token, {
        audience: options.audience,
        ...(options.email ? { email: options.email } : {}),
      });
      if (options.logPushTokenAge) {
        const rawAge =
          typeof claims.iat === "number" && Number.isFinite(claims.iat)
            ? Math.floor(Date.now() / 1000 - claims.iat)
            : null;
        const age =
          rawAge !== null && rawAge >= -60 && rawAge <= 31536000
            ? rawAge
            : null;
        options.logger?.debug?.(
          `Pub/Sub push token verification ${JSON.stringify({ ageSeconds: age, audienceMatch: true })};`,
        );
      }
      return true;
    } catch (error) {
      if (!(error instanceof GcpTokenVerificationError)) throw error;
      options.logger?.warn("OIDC verification rejected a request", {
        reason: error.message,
      });
      return false;
    }
  };
}

export interface GcpRuntimeAuth {
  tokens: TokenSource;
  accessToken(): Promise<string>;
  /** Cloud SQL IAM login token (scope `sqlservice.login`). */
  sqlAccessToken(): Promise<string>;
  serviceAccountEmail(): Promise<string>;
}
/**
 * Credentials of a Cloud Run instance: the metadata server only. `GOOGLE_APPLICATION_CREDENTIALS`
 * is never read here (a key file does not belong on Cloud Run); `GCE_METADATA_HOST` is honoured
 * for emulators.
 */
export function createGcpRuntimeAuth(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher?: Fetch,
): GcpRuntimeAuth {
  const tokens = new MetadataTokenSource({
    host: environment.GCE_METADATA_HOST,
    fetch: fetcher,
  });
  return {
    tokens,
    accessToken: () => tokens.getAccessToken([CLOUD_PLATFORM_SCOPE]),
    sqlAccessToken: () => tokens.getAccessToken([SQL_LOGIN_SCOPE]),
    serviceAccountEmail: () => tokens.serviceAccountEmail(),
  };
}

/**
 * Auth over a token source that is not the metadata server (the operator CLI): Cloud SQL logins
 * and database users need the service account email, which only a service account has.
 */
export function gcpAuthFromTokens(
  tokens: TokenSource,
  email?: string,
): GcpRuntimeAuth {
  return {
    tokens,
    accessToken: () => tokens.getAccessToken([CLOUD_PLATFORM_SCOPE]),
    sqlAccessToken: () => tokens.getAccessToken([SQL_LOGIN_SCOPE]),
    serviceAccountEmail: async () => {
      if (!email) throw new Error("No service account email");
      return email;
    },
  };
}
/**
 * Host bindings (never configuration) for the GCP adapters: the token sources they declare as
 * TODO(G5) inputs. `blob-gcs` resolves the metadata server itself, so it needs none.
 *
 * `environment` supplies what the platform module itself sets, which no adapter declares:
 * `ERRTRAQ_POSTGRES_GRANT_USERS` (the IAM database users of every function, on the bootstrap
 * service only; `ERRTRAQ_MYSQL_GRANT_USERS` for MySQL) and `ERRTRAQ_POSTGRES_GRANT_ROLES` (the store roles each of them hosts, which
 * decide the table privileges it gets). The runtime delivers declared bindings only, so without this the owner granted
 * no one (G8 run 2: every role but bootstrap got `permission denied for table`).
 */
export function gcpHostBindings(
  auth: GcpRuntimeAuth,
  verifyPush: (request: { headers: Headers }) => Promise<boolean>,
  environment: Readonly<Record<string, string | undefined>> = {},
): (selection: {
  path: string;
  id: string;
  kind: string;
}) => Record<string, unknown> {
  return (selection) => {
    switch (selection.id) {
      case "store-firestore":
      case "kv-firestore":
        return { accessToken: auth.accessToken };
      // The `tcp` transport with `auth: { kind: "gcp-iam" }` (Memorystore) reads it; the rest
      // transport and a URL secret ignore it. `memorystoreKv` (kv-redis/memorystore/stack) uses it.
      case "kv-redis":
        return { accessToken: auth.accessToken };
      case "queue-pubsub":
        return { accessToken: auth.accessToken, verifyPush };
      // The archive on Lakekeeper: an ID token for the private catalog (audience = its service
      // URL) and the role's own access token for the warehouse bucket, both from the metadata
      // server (cached, renewed ahead of expiry).
      case "archive-iceberg-gcs":
        return {
          googleIdToken: (audience: string) => auth.tokens.getIdToken(audience),
          googleAccessToken: (scopes?: readonly string[]) =>
            auth.tokens.getAccessToken(scopes ?? [CLOUD_PLATFORM_SCOPE]),
        };
      case "postgres": {
        // RDS mode ignores these; Cloud SQL IAM mode reads them.
        const grantUsers = environment.ERRTRAQ_POSTGRES_GRANT_USERS;
        const grantRoles = environment.ERRTRAQ_POSTGRES_GRANT_ROLES;
        return {
          accessToken: auth.sqlAccessToken,
          serviceAccountEmail: auth.serviceAccountEmail,
          ...(grantUsers ? { ERRTRAQ_POSTGRES_GRANT_USERS: grantUsers } : {}),
          ...(grantRoles ? { ERRTRAQ_POSTGRES_GRANT_ROLES: grantRoles } : {}),
        };
      }
      // Cloud SQL for MySQL IAM mode reads the same host bindings under its own setting names.
      case "mysql": {
        const grantUsers = environment.ERRTRAQ_MYSQL_GRANT_USERS;
        const grantRoles = environment.ERRTRAQ_MYSQL_GRANT_ROLES;
        return {
          accessToken: auth.sqlAccessToken,
          serviceAccountEmail: auth.serviceAccountEmail,
          ...(grantUsers ? { ERRTRAQ_MYSQL_GRANT_USERS: grantUsers } : {}),
          ...(grantRoles ? { ERRTRAQ_MYSQL_GRANT_ROLES: grantRoles } : {}),
        };
      }
      default:
        return {};
    }
  };
}
