import {
  type GitHubSigninSettings,
  type GoogleSigninSettings,
  type SigninIdentity,
  type SigninProvider,
  type SigninRule,
  type SigninSettings,
  signinMemberships,
} from "@moriyoshi/errtraq-core/runtime";
import { JwksKeySource, verifyJwt } from "./jwt.js";

/**
 * The providers behind the sign-in (GITHUB_SIGNIN_PLAN.md section 3.6): where the browser goes to
 * sign in, and how the callback turns the provider's code into an identity. The provider's tokens
 * stay inside `complete`.
 */
export interface Upstream {
  /** For messages: "GitHub" or "Google". */
  label: string;
  /** The provider's sign-in page for this round trip. */
  authorize(request: {
    redirectUri: string;
    state: string;
    /** S256 challenge of the issuer's own PKCE verifier. */
    challenge: string;
    /** The issuer's own nonce for the provider's ID token. */
    nonce: string;
  }): Promise<URL>;
  /** Exchange the code and read the user. Throws `UpstreamError` on any provider failure. */
  complete(request: {
    code: string;
    verifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<SigninIdentity>;
}

/** A failure at the provider; its message is a class for the log, never a token or a body. */
export class UpstreamError extends Error {}

const TIMEOUT_MS = 10_000;
const str = (value: unknown) => (typeof value === "string" ? value : undefined);

function caller(fetcher: typeof fetch) {
  return async (url: string, init: RequestInit = {}) => {
    try {
      return await fetcher(url, {
        ...init,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new UpstreamError("unreachable");
    }
  };
}
async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new UpstreamError("malformed response");
  }
}
const form = (values: Record<string, string>) => ({
  method: "POST",
  headers: {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
    "user-agent": "errtraq",
  },
  body: new URLSearchParams(values).toString(),
});

export function gitHubUpstream(
  settings: GitHubSigninSettings,
  rules: readonly SigninRule[],
  fetcher: typeof fetch,
): Upstream {
  const call = caller(fetcher);
  const api = async (token: string, path: string) =>
    call(`${settings.apiUrl}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "errtraq",
      },
    });
  /** Active membership: 200 with `state: "active"`; 404 and 403 (not a member, app blocked) are no. */
  const active = async (token: string, path: string) => {
    const response = await api(token, path);
    if (response.status === 404 || response.status === 403) {
      await response.body?.cancel();
      return false;
    }
    if (!response.ok) throw new UpstreamError(`membership ${response.status}`);
    const body = await json(response);
    return (
      !!body &&
      typeof body === "object" &&
      (body as { state?: unknown }).state === "active"
    );
  };
  const wanted = signinMemberships(rules);
  return {
    label: "GitHub",
    async authorize({ redirectUri, state, challenge }) {
      const target = new URL(`${settings.baseUrl}/login/oauth/authorize`);
      target.searchParams.set("client_id", settings.clientId);
      target.searchParams.set("redirect_uri", redirectUri);
      target.searchParams.set("state", state);
      target.searchParams.set("code_challenge", challenge);
      target.searchParams.set("code_challenge_method", "S256");
      target.searchParams.set("allow_signup", "false");
      return target;
    },
    async complete({ code, verifier, redirectUri }) {
      const response = await call(
        `${settings.baseUrl}/login/oauth/access_token`,
        form({
          client_id: settings.clientId,
          client_secret: settings.clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      );
      if (!response.ok) throw new UpstreamError(`token ${response.status}`);
      const body = await json(response);
      const token = str((body as { access_token?: unknown })?.access_token);
      if (!token) {
        const error = str((body as { error?: unknown })?.error);
        throw new UpstreamError(
          `token refused: ${error?.slice(0, 50) ?? "no access_token"}`,
        );
      }
      const userResponse = await api(token, "/user");
      if (!userResponse.ok)
        throw new UpstreamError(`user ${userResponse.status}`);
      const user = (await json(userResponse)) as Record<string, unknown>;
      const id = user?.id;
      const login = str(user?.login);
      if (typeof id !== "number" || !Number.isSafeInteger(id) || !login)
        throw new UpstreamError("user without id or login");
      const [email, orgs, teams] = await Promise.all([
        (async () => {
          // Without the email permission the call fails; the user simply has no email claim.
          const response = await api(token, "/user/emails");
          if (!response.ok) {
            await response.body?.cancel();
            return undefined;
          }
          const list = await json(response);
          if (!Array.isArray(list)) return undefined;
          const primary = list.find(
            (item) =>
              item &&
              typeof item === "object" &&
              item.primary === true &&
              item.verified === true,
          ) as { email?: unknown } | undefined;
          return str(primary?.email);
        })(),
        Promise.all(
          wanted.orgs.map(async (org) =>
            (await active(
              token,
              `/user/memberships/orgs/${encodeURIComponent(org)}`,
            ))
              ? [org]
              : [],
          ),
        ),
        Promise.all(
          wanted.teams.map(async (team) => {
            const [org = "", slug = ""] = team.split("/");
            return (await active(
              token,
              `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/memberships/${encodeURIComponent(login)}`,
            ))
              ? [team]
              : [];
          }),
        ),
      ]);
      const name = str(user.name);
      return {
        provider: "github",
        id: String(id),
        login,
        ...(name ? { name } : {}),
        ...(email ? { email } : {}),
        orgs: orgs.flat(),
        teams: teams.flat(),
      };
    },
  };
}

interface GoogleEndpoints {
  authorization: string;
  token: string;
  jwks: JwksKeySource;
}

/**
 * Google: an OpenID provider, so the user comes from its ID token, verified against its published
 * keys (the API's own verifier). Endpoints from the discovery document, fetched once.
 */
export function googleUpstream(
  settings: GoogleSigninSettings,
  fetcher: typeof fetch,
  now: () => number = () => Math.floor(Date.now() / 1000),
): Upstream {
  const call = caller(fetcher);
  // Google's ID tokens name the issuer with or without the scheme.
  const issuers = new Set([
    settings.issuer,
    settings.issuer.replace(/^https:\/\//, ""),
  ]);
  let endpoints: Promise<GoogleEndpoints> | undefined;
  const discover = async (): Promise<GoogleEndpoints> => {
    const response = await call(
      `${settings.issuer}/.well-known/openid-configuration`,
    );
    if (!response.ok) throw new UpstreamError(`discovery ${response.status}`);
    const doc = (await json(response)) as Record<string, unknown>;
    const authorization = str(doc?.authorization_endpoint);
    const token = str(doc?.token_endpoint);
    const jwksUri = str(doc?.jwks_uri);
    if (doc?.issuer !== settings.issuer || !authorization || !token || !jwksUri)
      throw new UpstreamError("discovery document");
    return {
      authorization,
      token,
      jwks: new JwksKeySource({ jwksUri, fetch: (u, i) => fetcher(u, i) }),
    };
  };
  const resolved = () => {
    endpoints ??= discover().catch((error) => {
      // A failed discovery is retried by the next sign-in.
      endpoints = undefined;
      throw error;
    });
    return endpoints;
  };
  return {
    label: "Google",
    async authorize({ redirectUri, state, challenge, nonce }) {
      const target = new URL((await resolved()).authorization);
      target.searchParams.set("client_id", settings.clientId);
      target.searchParams.set("redirect_uri", redirectUri);
      target.searchParams.set("response_type", "code");
      target.searchParams.set("scope", "openid email profile");
      target.searchParams.set("state", state);
      target.searchParams.set("nonce", nonce);
      target.searchParams.set("code_challenge", challenge);
      target.searchParams.set("code_challenge_method", "S256");
      return target;
    },
    async complete({ code, verifier, nonce, redirectUri }) {
      const { token, jwks } = await resolved();
      const response = await call(
        token,
        form({
          grant_type: "authorization_code",
          client_id: settings.clientId,
          client_secret: settings.clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      );
      const body = (await json(response)) as Record<string, unknown>;
      const idToken = str(body?.id_token);
      if (!response.ok || !idToken)
        throw new UpstreamError(
          `token ${response.status}: ${str(body?.error)?.slice(0, 50) ?? "no id_token"}`,
        );
      let claims: Record<string, unknown>;
      try {
        claims = (
          await verifyJwt(idToken, jwks, {
            algorithms: ["RS256"],
            audience: settings.clientId,
            now,
          })
        ).claims;
      } catch {
        throw new UpstreamError("ID token verification");
      }
      const sub = str(claims.sub);
      if (!issuers.has(str(claims.iss) ?? "") || claims.nonce !== nonce || !sub)
        throw new UpstreamError("ID token claims");
      const email =
        claims.email_verified === true ? str(claims.email) : undefined;
      const domain = str(claims.hd)?.toLowerCase();
      const name = str(claims.name);
      return {
        provider: "google",
        id: sub,
        ...(name ? { name } : {}),
        ...(email ? { email } : {}),
        ...(domain ? { domain } : {}),
        orgs: [],
        teams: [],
      };
    },
  };
}

/** The providers the settings name, keyed by provider. Never empty for parsed settings. */
export function upstreamsFor(
  settings: SigninSettings,
  fetcher: typeof fetch,
  now?: () => number,
): Partial<Record<SigninProvider, Upstream>> {
  const upstreams: Partial<Record<SigninProvider, Upstream>> = {};
  if (settings.github)
    upstreams.github = gitHubUpstream(settings.github, settings.rules, fetcher);
  if (settings.google)
    upstreams.google = googleUpstream(settings.google, fetcher, now);
  if (!upstreams.github && !upstreams.google)
    throw new Error("The sign-in names no provider");
  return upstreams;
}
