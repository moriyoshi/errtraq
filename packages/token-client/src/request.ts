/** What the two ways of asking the issuer (a signed JWT, an AWS IAM identity) share: the POST, the parse, the cache. */

/** Fraction of a token's lifetime after which `tokenSource` fetches a new one. */
export const DEFAULT_REFRESH_FRACTION = 0.8;

export interface IssuedToken {
  accessToken: string;
  /** Lifetime the issuer granted, in seconds. */
  expiresIn: number;
  /** Milliseconds since the epoch when the token stops working (as seen by this clock). */
  expiresAt: number;
  scope: string[];
}

/** The issuer refused the request, or answered something that is not a token. Never carries the assertion. */
export class TokenRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** OAuth `error` code such as `invalid_client`, when the issuer sent one. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "TokenRequestError";
  }
}

export function checkTokenUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("tokenUrl must be a URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new TypeError(
      "tokenUrl must be an HTTPS URL (plain HTTP only for localhost)",
    );
  if (url.username || url.password || url.hash)
    throw new TypeError("tokenUrl must not carry credentials or a fragment");
}

/** POST `client_credentials` with the given client-authentication fields and parse the answer. */
export async function requestToken(
  options: {
    tokenUrl: string;
    scope?: string | readonly string[];
    fetch?: typeof fetch;
    now?: () => number;
  },
  authFields: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Promise<IssuedToken> {
  const now = options.now ?? Date.now;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    ...authFields,
  });
  const scope = Array.isArray(options.scope)
    ? options.scope.join(" ")
    : (options.scope as string | undefined);
  if (scope) body.set("scope", scope);
  const sentAt = now();
  const response = await (options.fetch ?? fetch)(options.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      ...extraHeaders,
    },
    body,
    // Not "error": workerd throws a TypeError for it. A redirect is refused below as not ok.
    redirect: "manual",
  });
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      payload = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: reported below by status.
  }
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : undefined;
    const detail =
      typeof payload.error_description === "string"
        ? `: ${payload.error_description}`
        : "";
    throw new TokenRequestError(
      `The token issuer answered ${response.status}${code ? ` ${code}` : ""}${detail}`,
      response.status,
      code,
    );
  }
  const { access_token: token, token_type: type, expires_in: life } = payload;
  if (
    typeof token !== "string" ||
    !token ||
    typeof type !== "string" ||
    type.toLowerCase() !== "bearer" ||
    typeof life !== "number" ||
    !Number.isFinite(life) ||
    life <= 0
  )
    throw new TokenRequestError(
      "The token issuer's answer is not a bearer token",
      response.status,
    );
  return {
    accessToken: token,
    expiresIn: life,
    expiresAt: sentAt + life * 1000,
    scope:
      typeof payload.scope === "string"
        ? payload.scope.split(" ").filter(Boolean)
        : [],
  };
}

/** Caching, refreshing, single-flight wrapper around a fetcher (see `tokenSource`). */
export function cachingTokenSource(
  fetchToken: () => Promise<IssuedToken>,
  options: { refreshFraction?: number; now?: () => number },
): () => Promise<string> {
  const now = options.now ?? Date.now;
  const fraction = options.refreshFraction ?? DEFAULT_REFRESH_FRACTION;
  if (!(fraction > 0 && fraction < 1))
    throw new RangeError("refreshFraction must be between 0 and 1");
  let current: (IssuedToken & { refreshAt: number }) | undefined;
  let inflight: Promise<IssuedToken & { refreshAt: number }> | undefined;
  return async () => {
    if (current && now() < current.refreshAt) return current.accessToken;
    inflight ??= fetchToken()
      .then((issued) => {
        const refreshAt =
          issued.expiresAt - issued.expiresIn * 1000 * (1 - fraction);
        current = { ...issued, refreshAt };
        return current;
      })
      .finally(() => {
        inflight = undefined;
      });
    try {
      return (await inflight).accessToken;
    } catch (error) {
      if (current && now() < current.expiresAt) return current.accessToken;
      throw error;
    }
  };
}
