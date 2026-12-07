/**
 * The UI's settings, read once from the JSON data block of `index.html`
 * (`<script type="application/json" id="errtraq-config">`). The deployment renders that block from
 * the stack; an unrendered shell (the placeholder) or no block means the defaults: token mode with
 * a pasted JWT, same-origin API.
 */

export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  scopes: string;
  /** Which token to send as the Bearer token. */
  tokenKind: "access" | "id";
}
export type AuthMode = "token" | "proxy";

export interface UiConfig {
  authMode: AuthMode;
  /** `null` without single sign-on: token login by pasting a JWT. */
  oidc: OidcClientConfig | null;
  /** Where "Log out" goes in proxy mode (the proxy's own sign-out URL); optional. */
  proxyLogoutUrl: string | undefined;
  /** The API's origin when it is not this page's; empty means same origin (`/api/0/...`). */
  apiBase: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, at: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(`errtraq-config: ${at} must be a non-empty string`);
  return value.trim();
};

/** Parse the data block's text; throws on a document the UI cannot run with. */
export function parseUiConfig(source: string | null | undefined): UiConfig {
  const raw = source?.trim();
  const document: unknown =
    !raw || raw === '"__ERRTRAQ_CONFIG__"' ? {} : JSON.parse(raw);
  if (!isRecord(document))
    throw new Error("errtraq-config must be a JSON object");
  const mode = document.auth ?? "token";
  if (mode !== "token" && mode !== "proxy")
    throw new Error("errtraq-config: auth must be token or proxy");
  let oidc: OidcClientConfig | null = null;
  if (document.oidc !== undefined && mode === "token") {
    if (!isRecord(document.oidc))
      throw new Error("errtraq-config: oidc must be an object");
    const issuer = text(document.oidc.issuer, "oidc.issuer");
    const clientId = text(document.oidc.clientId, "oidc.clientId");
    if (!issuer || !clientId)
      throw new Error("errtraq-config: oidc needs issuer and clientId");
    const kind = document.oidc.token ?? "access";
    if (kind !== "access" && kind !== "id")
      throw new Error("errtraq-config: oidc.token must be access or id");
    oidc = {
      issuer,
      clientId,
      scopes:
        text(document.oidc.scopes, "oidc.scopes") ?? "openid email profile",
      tokenKind: kind,
    };
  }
  return {
    authMode: mode,
    oidc,
    proxyLogoutUrl:
      mode === "proxy"
        ? text(document.proxyLogoutUrl, "proxyLogoutUrl")
        : undefined,
    apiBase: (text(document.apiBase, "apiBase") ?? "").replace(/\/+$/, ""),
  };
}

export const uiConfig: UiConfig = parseUiConfig(
  typeof document === "undefined"
    ? undefined
    : document.getElementById("errtraq-config")?.textContent,
);
export const authMode: AuthMode = uiConfig.authMode;
export const oidcConfig: OidcClientConfig | null = uiConfig.oidc;
export const proxyLogoutUrl: string | undefined = uiConfig.proxyLogoutUrl;
