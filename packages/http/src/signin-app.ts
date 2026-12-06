import {
  base64Url,
  importSealingKey,
  type Logger,
  type PublicKeyTokenSigner,
  resolveSignin,
  type SigninIdentity,
  type SigninProvider,
  type SigninSettings,
  seal,
  signinProviders,
  signJwtWithSigner,
  unseal,
} from "@moriyoshi/errtraq-core/runtime";
import { Hono } from "hono";
import { UpstreamError, upstreamsFor } from "./signin-upstream.js";

/**
 * The web UI's sign-in (GITHUB_SIGNIN_PLAN.md): a minimal OpenID provider mounted at
 * `{publicUrl}/signin` that signs the user in with GitHub, Google or either (a chooser page when both are configured), applies the
 * `signin.rules`, and issues an Errtraq access token (the API's `errtraq` issuer) and an ID token
 * for the UI's `nonce` check.
 *
 * Stateless: the UI's request crosses the provider round trip sealed in the provider's `state`,
 * bound to the browser by a cookie, and the authorization code is a sealed, PKCE-bound value that
 * lives 60 s. The provider's tokens are used inside the callback and dropped. Web standard APIs only.
 */

/** Path of the UI's sign-in callback (`CALLBACK_PATH` in the UI). */
export const SIGNIN_UI_CALLBACK_PATH = "/auth/callback";
export const SIGNIN_COOKIE = "__Host-errtraq-signin";
const STATE_TTL_SEC = 600;
const CODE_TTL_SEC = 60;
const MAX_FIELD = 2048;
const MAX_BODY = 8 * 1024;
const B64URL = /^[A-Za-z0-9_-]+$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const PURPOSE_STATE = "errtraq-signin-state";
const PURPOSE_CODE = "errtraq-signin-code";

export interface SigninAppOptions {
  settings: SigninSettings;
  /** The issuer's origin; the provider's issuer is `{publicUrl}/signin`. */
  publicUrl: string;
  signer: PublicKeyTokenSigner;
  /** `iss` and `aud` of the access token: the API's errtraq issuer entry. */
  issuer: string;
  audience: string;
  /** Reaches the provider; replaced in tests. */
  fetch?: typeof fetch;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  /** Seconds since the epoch. */
  now?: () => number;
}

function randomText(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function s256(value: string): Promise<string> {
  return base64Url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  );
}
/** Plain-text error page: reached by a browser redirect, never a script, and never redirected on. */
const page = (status: 400 | 502, message: string) =>
  new Response(`${message}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
const tokenError = (error: string, status = 400) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
function cookieValue(header: string | undefined, name: string) {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}
const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const CHOOSER_STYLE = `body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,sans-serif;background:#f6f7f9;color:#1b1f24}main{box-sizing:border-box;width:100%;max-width:22rem;margin:1rem;padding:2rem;border-radius:.75rem;background:#fff;box-shadow:0 1px 3px #0003}h1{margin:0 0 1.5rem;font-size:1.25rem}a{display:block;margin:.75rem 0 0;padding:.65rem 1rem;border:1px solid #c5cad1;border-radius:.5rem;text-align:center;text-decoration:none;color:inherit;font-weight:600}a:hover,a:focus-visible{background:#eef0f3}@media(prefers-color-scheme:dark){body{background:#14171a;color:#e8eaed}main{background:#1e2227}a{border-color:#4a5058}a:hover,a:focus-visible{background:#2a3036}}`;
let chooserStyleHash: Promise<string> | undefined;
const styleHash = () => {
  chooserStyleHash ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(CHOOSER_STYLE))
    .then((digest) => {
      let binary = "";
      for (const byte of new Uint8Array(digest))
        binary += String.fromCharCode(byte);
      return btoa(binary);
    });
  return chooserStyleHash;
};

/** The issuer-hosted provider chooser: links only, no script, one hashed style block. */
async function chooserPage(choices: { label: string; href: string }[]) {
  const buttons = choices
    .map(
      ({ label, href }) =>
        `<a href="${escapeHtml(href)}">Continue with ${escapeHtml(label)}</a>`,
    )
    .join("");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Sign in to Errtraq</title><style>${CHOOSER_STYLE}</style></head><body><main><h1>Sign in to Errtraq</h1>${buttons}</main></body></html>`,
    {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src 'sha256-${await styleHash()}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    },
  );
}
const str = (value: unknown) => (typeof value === "string" ? value : undefined);

export function createSigninApp(options: SigninAppOptions): Hono {
  const { settings, signer, logger } = options;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const fetcher = options.fetch ?? fetch;
  const issuer = `${options.publicUrl}/signin`;
  const upstreamCallback = `${issuer}/callback`;
  const providers = signinProviders(settings);
  const redirectUris = new Set(
    settings.uiOrigins.map((origin) => `${origin}${SIGNIN_UI_CALLBACK_PATH}`),
  );
  const origins = new Set(settings.uiOrigins);
  const upstreams = upstreamsFor(settings, fetcher, now);
  // Imported on first use: the settings parser has already checked its shape.
  let sealingKey: Promise<CryptoKey> | undefined;
  const key = () => {
    sealingKey ??= importSealingKey(settings.sealingKey);
    return sealingKey;
  };

  const app = new Hono({ strict: false });
  // The UI fetches discovery and the token endpoint from its own origin; nothing is credentialed.
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && origins.has(origin);
    if (c.req.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: allowed
          ? {
              "access-control-allow-origin": origin,
              "access-control-allow-methods": "GET, POST",
              "access-control-allow-headers": "content-type",
              "access-control-max-age": "600",
              vary: "origin",
            }
          : { vary: "origin" },
      });
    await next();
    if (allowed) {
      c.header("access-control-allow-origin", origin);
      c.header("vary", "origin");
    }
  });

  app.get("/.well-known/openid-configuration", (c) => {
    c.header("cache-control", "public, max-age=300");
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${options.publicUrl}/.well-known/jwks.json`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["ES256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openid", "profile", "email"],
      claims_supported: ["sub", "name", "email", "preferred_username"],
      // An Errtraq extension: the UI's sign-in page shows one button per provider and passes its
      // id as the `provider` hint, so the issuer's own chooser is skipped.
      errtraq_signin_providers: providers.map((id) => ({
        id,
        label: upstreams[id]?.label ?? id,
      })),
    });
  });

  app.get("/authorize", async (c) => {
    const q = (name: string) => {
      const value = c.req.query(name);
      return value !== undefined && value.length <= MAX_FIELD
        ? value
        : undefined;
    };
    // Until both are valid nothing is redirected: an error page, never an open redirect.
    const redirectUri = q("redirect_uri");
    if (!redirectUri || !redirectUris.has(redirectUri))
      return page(400, "invalid redirect_uri");
    if (q("client_id") !== settings.clientId)
      return page(400, "invalid client_id");
    const state = q("state");
    const echo: Record<string, string> = state === undefined ? {} : { state };
    const back = (params: Record<string, string>) => {
      const url = new URL(redirectUri);
      for (const [name, value] of Object.entries({ ...params, ...echo }))
        url.searchParams.set(name, value);
      return c.redirect(url.toString(), 302);
    };
    if (q("response_type") !== "code")
      return back({ error: "unsupported_response_type" });
    const challenge = q("code_challenge");
    if (
      q("code_challenge_method") !== "S256" ||
      !challenge ||
      !B64URL.test(challenge) ||
      challenge.length !== 43
    )
      return back({
        error: "invalid_request",
        error_description: "PKCE with S256 is required",
      });
    const nonce = q("nonce");
    // The provider: the only one, or the one named by `provider` (the chooser's links and an
    // optional hint), which must be configured. With two and none named, the chooser decides.
    const hint = q("provider");
    const chosen =
      providers.length === 1
        ? (providers[0] as SigninProvider)
        : providers.find((p) => p === hint);
    const upstream = chosen ? upstreams[chosen] : undefined;
    if (!chosen || !upstream) {
      // Each link re-enters this handler with the request as validated here plus `provider`, so
      // the whole check runs again; the page carries no sealed value and no state of its own.
      const request = new URLSearchParams();
      for (const name of [
        "client_id",
        "redirect_uri",
        "response_type",
        "code_challenge",
        "code_challenge_method",
        "state",
        "nonce",
      ] as const) {
        const value = q(name);
        if (value !== undefined) request.set(name, value);
      }
      return chooserPage(
        providers.map((p) => {
          const next = new URLSearchParams(request);
          next.set("provider", p);
          return {
            label: upstreams[p]?.label ?? p,
            href: `${issuer}/authorize?${next.toString()}`,
          };
        }),
      );
    }
    const binding = randomText();
    // The issuer's own PKCE pair and nonce for the provider, kept inside the sealed state.
    const verifier = randomText();
    const upstreamNonce = randomText(16);
    const sealed = await seal(
      await key(),
      PURPOSE_STATE,
      {
        r: redirectUri,
        c: challenge,
        ...(state === undefined ? {} : { s: state }),
        ...(nonce === undefined ? {} : { n: nonce }),
        b: await s256(binding),
        v: verifier,
        un: upstreamNonce,
        p: chosen,
      },
      now() + STATE_TTL_SEC,
    );
    let target: URL;
    try {
      target = await upstream.authorize({
        redirectUri: upstreamCallback,
        state: sealed,
        challenge: await s256(verifier),
        nonce: upstreamNonce,
      });
    } catch (error) {
      logger?.error(`Sign-in failed at ${upstream.label}`, {
        reason: error instanceof UpstreamError ? error.message : "unexpected",
      });
      return back({
        error: "temporarily_unavailable",
        error_description: `${upstream.label} could not be reached`,
      });
    }
    // Lax: the browser must send it on the provider's top-level redirect back.
    c.header(
      "set-cookie",
      `${SIGNIN_COOKIE}=${binding}; Path=/; Max-Age=${STATE_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`,
    );
    return c.redirect(target.toString(), 302);
  });

  app.get("/callback", async (c) => {
    const opened = await unseal(
      await key(),
      PURPOSE_STATE,
      c.req.query("state") ?? "",
      now(),
    );
    const binding = cookieValue(c.req.header("cookie"), SIGNIN_COOKIE);
    c.header(
      "set-cookie",
      `${SIGNIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    );
    const redirectUri = str(opened?.r);
    // A state without a provider predates the chooser: it can only mean the sole provider.
    const provider =
      str(opened?.p) ?? (providers.length === 1 ? providers[0] : "");
    const upstream = (providers as string[]).includes(provider ?? "")
      ? upstreams[provider as SigninProvider]
      : undefined;
    if (
      !opened ||
      !upstream ||
      !redirectUri ||
      !redirectUris.has(redirectUri) ||
      !binding ||
      (await s256(binding)) !== opened.b
    ) {
      logger?.warn("Sign-in refused", { reason: "state or browser binding" });
      return page(
        400,
        "This sign-in link is invalid or has expired. Start again from the sign-in page.",
      );
    }
    const back = (params: Record<string, string>) => {
      const url = new URL(redirectUri);
      const state = str(opened.s);
      for (const [name, value] of Object.entries({
        ...params,
        ...(state === undefined ? {} : { state }),
      }))
        url.searchParams.set(name, value);
      return c.redirect(url.toString(), 302);
    };
    const upstreamError = c.req.query("error");
    if (upstreamError) {
      logger?.warn("Sign-in refused", {
        reason: upstream.label,
        error: upstreamError.slice(0, 100),
      });
      return back({
        error: "access_denied",
        error_description: `${upstream.label} did not sign you in`,
      });
    }
    const code = c.req.query("code");
    if (!code || code.length > MAX_FIELD)
      return back({ error: "invalid_request" });
    let identity: SigninIdentity;
    try {
      identity = await upstream.complete({
        code,
        verifier: str(opened.v) ?? "",
        nonce: str(opened.un) ?? "",
        redirectUri: upstreamCallback,
      });
    } catch (error) {
      logger?.error(`Sign-in failed at ${upstream.label}`, {
        reason: error instanceof UpstreamError ? error.message : "unexpected",
      });
      return back({
        error: "temporarily_unavailable",
        error_description: `${upstream.label} could not sign you in`,
      });
    }
    const grant = resolveSignin(settings.rules, identity);
    if (!grant.ok) {
      logger?.warn("Sign-in refused", {
        reason: grant.reason,
        sub: `${identity.provider}:${identity.id}`,
        ...(identity.login ? { login: identity.login } : {}),
      });
      return back({
        error: "access_denied",
        error_description:
          grant.reason === "two_orgs"
            ? `Your ${upstream.label} account matches rules for two organizations`
            : `Your ${upstream.label} account has no access to Errtraq`,
      });
    }
    const sealedCode = await seal(
      await key(),
      PURPOSE_CODE,
      {
        r: redirectUri,
        c: opened.c,
        ...(opened.n === undefined ? {} : { n: opened.n }),
        sub: `${identity.provider}:${identity.id}`,
        ...(identity.login ? { login: identity.login } : {}),
        ...(identity.name ? { name: identity.name } : {}),
        ...(identity.email ? { email: identity.email } : {}),
        org: grant.org,
        scopes: grant.scopes,
        rules: grant.rules,
      },
      now() + CODE_TTL_SEC,
    );
    return back({ code: sealedCode });
  });

  app.post("/token", async (c) => {
    if (
      !/^application\/x-www-form-urlencoded/i.test(
        c.req.header("content-type") ?? "",
      )
    )
      return tokenError("invalid_request");
    const text = await c.req.text();
    if (text.length > MAX_BODY) return tokenError("invalid_request");
    const form = new URLSearchParams(text);
    if (form.get("grant_type") !== "authorization_code")
      return tokenError("unsupported_grant_type");
    const opened = await unseal(
      await key(),
      PURPOSE_CODE,
      form.get("code") ?? "",
      now(),
    );
    const verifier = form.get("code_verifier") ?? "";
    if (
      !opened ||
      form.get("client_id") !== settings.clientId ||
      form.get("redirect_uri") !== opened.r ||
      !VERIFIER.test(verifier) ||
      (await s256(verifier)) !== opened.c
    ) {
      logger?.warn("Sign-in token refused", { reason: "invalid_grant" });
      return tokenError("invalid_grant");
    }
    const at = now();
    const exp = at + settings.lifetimeSec;
    const subject = str(opened.sub) ?? "";
    const profile = {
      ...(opened.login === undefined
        ? {}
        : { preferred_username: opened.login }),
      ...(opened.name === undefined ? {} : { name: opened.name }),
      ...(opened.email === undefined
        ? {}
        : { email: opened.email, email_verified: true }),
    };
    const scopes = opened.scopes as string[];
    let accessToken: string;
    let idToken: string;
    const jti = crypto.randomUUID();
    try {
      accessToken = await signJwtWithSigner(signer, {
        iss: options.issuer,
        aud: options.audience,
        sub: subject,
        org: opened.org,
        scope: scopes.join(" "),
        iat: at,
        exp,
        jti,
        ...profile,
      });
      idToken = await signJwtWithSigner(signer, {
        iss: issuer,
        aud: settings.clientId,
        sub: subject,
        ...(opened.n === undefined ? {} : { nonce: opened.n }),
        iat: at,
        exp,
        ...profile,
      });
    } catch (error) {
      logger?.error("Sign-in token signing failed", { error: String(error) });
      return tokenError("server_error", 500);
    }
    // The audit line: who, by which rules, what, how long. Never a code or a token.
    logger?.info("Sign-in token issued", {
      sub: subject,
      ...(opened.login === undefined ? {} : { login: opened.login }),
      rules: opened.rules,
      org: opened.org,
      scope: scopes.join(" "),
      lifetimeSec: settings.lifetimeSec,
      expiresAt: exp,
      tokenId: jti,
    });
    return c.json({
      access_token: accessToken,
      id_token: idToken,
      token_type: "Bearer",
      expires_in: settings.lifetimeSec,
      scope: "openid profile email",
    });
  });
  app.all("/token", () => tokenError("invalid_request", 405));
  return app;
}
