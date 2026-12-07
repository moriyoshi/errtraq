/**
 * The web UI's settings and its shell (UI_BUILD_ERGONOMICS_PLAN.md, section 4b). The published UI
 * is one prebuilt `dist/` whose `index.html` carries two placeholders: a JSON data block the app
 * reads at start, and the CSP `connect-src` list. The shell is rendered once, by whatever holds the
 * values (Terraform's `ui-shell` module, the Helm values `infra generate` writes, the standalone
 * process at start), and every server sends the bytes it is given. Plain data and pure functions.
 */
import { checkHttpsUrl } from "./auth-settings.js";
import { isEnvRef, isOutputRef, isVariableRef } from "./stack-model.js";

/** The document in `<script type="application/json" id="errtraq-config">`. */
export interface UiSettings {
  auth: "token" | "proxy";
  /** Single sign-on in token mode (Authorization Code with PKCE). */
  oidc?: UiOidcSettings;
  /** Proxy mode: where "Sign out" goes (the proxy's own sign-out URL). */
  proxyLogoutUrl?: string;
  /** The API's origin when the UI is served from another one; absent means same origin. */
  apiBase?: string;
  /** Extra origins the page may call (a provider's token endpoint host, such as Cognito's). */
  connectSrc?: string[];
}
export interface UiOidcSettings {
  issuer: string;
  clientId: string;
  /** Space-separated; the UI asks for `openid email profile` when absent. */
  scopes?: string;
  /** Which token the UI sends as the Bearer token; `access` when absent. */
  token?: "access" | "id";
}
/**
 * The settings as a stack states them, before rendering: values may be config references, and the
 * built-in sign-in is `signin` (its issuer is `<publicUrl>/signin`, which a renderer forms, since
 * `publicUrl` may be a Terraform variable). The Terraform module `ui-shell` takes this shape.
 */
export interface UiConfig<V = string> {
  auth: "token" | "proxy";
  oidc?: {
    issuer: V;
    clientId: V;
    scopes?: string;
    token?: "access" | "id";
  };
  signin?: { publicUrl: V; clientId: string };
  proxyLogoutUrl?: V;
  connectSrc?: V[];
}

/** Environment variable that carries the rendered shell to a server (Lambda, Cloud Run, Workers). */
export const UI_SHELL_ENV = "ERRTRAQ_UI_SHELL";
/** A JSON string, so the unrendered data block is still valid JSON. */
export const UI_CONFIG_PLACEHOLDER = '"__ERRTRAQ_CONFIG__"';
/** The placeholder with its leading space: an empty list leaves `connect-src 'self'`. */
export const UI_CONNECT_SRC_PLACEHOLDER = " __ERRTRAQ_CONNECT_SRC__";
export const DEFAULT_UI_SETTINGS: UiSettings = { auth: "token" };
const MAX_CONNECT_SRC = 10;

/** The platform `ui` block's settings that reach the browser (beside the platform's own options). */
export interface UiBlock {
  /** A UI built elsewhere (a fork); absent, the installed `@moriyoshi/errtraq-ui` package's `dist/`. */
  directory?: string;
  oidc?: {
    issuer: unknown;
    clientId: unknown;
    scopes?: string;
    token?: string;
  };
  proxyLogoutUrl?: unknown;
  connectSrc?: unknown[];
}

const isReference = (value: unknown) =>
  isEnvRef(value) || isVariableRef(value) || isOutputRef(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The UI settings a platform config implies: `proxyAuth` means proxy mode; `tokenIssuer.signin`
 * the built-in sign-in; `ui.oidc` another provider; none of them a pasted JWT. References pass
 * through untouched. Call `uiConfigProblem` first: this assumes a valid combination.
 */
export function uiConfigOf(config: {
  ui?: UiBlock;
  proxyAuth?: unknown;
  tokenIssuer?: unknown;
}): UiConfig<unknown> {
  const ui = config.ui ?? {};
  if (config.proxyAuth !== undefined)
    return {
      auth: "proxy",
      ...(ui.proxyLogoutUrl === undefined
        ? {}
        : { proxyLogoutUrl: ui.proxyLogoutUrl }),
      ...(ui.connectSrc ? { connectSrc: ui.connectSrc } : {}),
    };
  const signin = isRecord(config.tokenIssuer)
    ? config.tokenIssuer.signin
    : undefined;
  return {
    auth: "token",
    ...(isRecord(signin) && isRecord(config.tokenIssuer)
      ? {
          signin: {
            publicUrl: config.tokenIssuer.publicUrl,
            clientId: String(signin.clientId),
          },
        }
      : {}),
    ...(ui.oidc
      ? {
          oidc: {
            issuer: ui.oidc.issuer,
            clientId: ui.oidc.clientId,
            ...(ui.oidc.scopes === undefined ? {} : { scopes: ui.oidc.scopes }),
            ...(ui.oidc.token === undefined
              ? {}
              : { token: ui.oidc.token as "access" | "id" }),
          },
        }
      : {}),
    ...(ui.connectSrc ? { connectSrc: ui.connectSrc } : {}),
  };
}

/** Literal issuer URLs among a platform's `issuers` and `oidc`, or undefined when one is a reference. */
function literalIssuers(config: {
  issuers?: unknown;
  oidc?: unknown;
}): string[] | undefined {
  const entries = [
    ...(Array.isArray(config.issuers) ? config.issuers : []),
    ...(config.oidc === undefined ? [] : [config.oidc]),
  ];
  const found: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || entry.issuer === undefined) continue;
    if (typeof entry.issuer !== "string") return undefined;
    found.push(entry.issuer);
  }
  return found;
}

/**
 * The first problem with a platform's UI settings, or undefined. The combinations that would build
 * a UI that cannot sign in are refused here, at validation, instead of as a 401 in the browser.
 */
export function uiConfigProblem(config: {
  ui?: UiBlock;
  proxyAuth?: unknown;
  tokenIssuer?: unknown;
  issuers?: unknown;
  oidc?: unknown;
}): string | undefined {
  const ui = config.ui;
  if (!ui) return undefined;
  const proxy = config.proxyAuth !== undefined;
  const signin =
    isRecord(config.tokenIssuer) && config.tokenIssuer.signin !== undefined;
  if (ui.oidc && proxy)
    return "ui.oidc cannot be combined with proxyAuth: behind an identity-aware proxy the UI has no sign-in of its own";
  if (ui.oidc && signin)
    return "ui.oidc cannot be combined with tokenIssuer.signin: the UI signs in through the built-in sign-in already";
  if (ui.proxyLogoutUrl !== undefined && !proxy)
    return "ui.proxyLogoutUrl needs proxyAuth: only a UI behind an identity-aware proxy signs out through the proxy";
  const urls: [string, unknown][] = [
    ...(ui.oidc
      ? [["ui.oidc.issuer", ui.oidc.issuer] as [string, unknown]]
      : []),
    ...(ui.proxyLogoutUrl === undefined
      ? []
      : [["ui.proxyLogoutUrl", ui.proxyLogoutUrl] as [string, unknown]]),
    ...(ui.connectSrc ?? []).map(
      (value, index) => [`ui.connectSrc.${index}`, value] as [string, unknown],
    ),
  ];
  try {
    for (const [at, value] of urls)
      if (!isReference(value)) checkHttpsUrl(String(value), at);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if ((ui.connectSrc?.length ?? 0) > MAX_CONNECT_SRC)
    return `ui.connectSrc lists at most ${MAX_CONNECT_SRC} origins`;
  if (ui.oidc && typeof ui.oidc.issuer === "string") {
    const issuers = literalIssuers(config);
    if (issuers && !issuers.includes(ui.oidc.issuer))
      return `ui.oidc.issuer ${ui.oidc.issuer} is not in issuers: the API would refuse the tokens the UI signs in with`;
  }
  return undefined;
}

/** The final settings of a config whose values are all literal (`signin` becomes `oidc`). */
export function resolveUiConfig(config: UiConfig<unknown>): UiSettings {
  const text = (value: unknown, at: string): string => {
    if (typeof value !== "string")
      throw new Error(
        `${at} must be a literal here (a reference is rendered by Terraform on the cloud platforms)`,
      );
    return value;
  };
  const oidc = config.signin
    ? {
        issuer: `${text(config.signin.publicUrl, "tokenIssuer.publicUrl").replace(/\/$/, "")}/signin`,
        clientId: config.signin.clientId,
      }
    : config.oidc
      ? {
          issuer: text(config.oidc.issuer, "ui.oidc.issuer"),
          clientId: text(config.oidc.clientId, "ui.oidc.clientId"),
          ...(config.oidc.scopes === undefined
            ? {}
            : { scopes: config.oidc.scopes }),
          ...(config.oidc.token === undefined
            ? {}
            : { token: config.oidc.token }),
        }
      : undefined;
  return {
    auth: config.auth,
    ...(oidc ? { oidc } : {}),
    ...(config.proxyLogoutUrl === undefined
      ? {}
      : {
          proxyLogoutUrl: text(config.proxyLogoutUrl, "ui.proxyLogoutUrl"),
        }),
    ...(config.connectSrc
      ? {
          connectSrc: config.connectSrc.map((value, index) =>
            text(value, `ui.connectSrc.${index}`),
          ),
        }
      : {}),
  };
}

/**
 * JSON as Terraform's `jsonencode` and Go's `encoding/json` write it: keys sorted, no whitespace,
 * and `<`, `>`, `&`, U+2028 and U+2029 escaped, so the text can never close the `<script>` element
 * and both renderers produce the same bytes.
 */
export function canonicalUiJson(value: unknown): string {
  const sorted = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(sorted)
      : isRecord(item)
        ? Object.fromEntries(
            Object.keys(item)
              .filter((key) => item[key] !== undefined)
              .sort()
              .map((key) => [key, sorted(item[key])]),
          )
        : item;
  return JSON.stringify(sorted(value)).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Origins the page's `connect-src` lists besides `'self'`: the scheme and authority of the API base,
 * the OIDC issuer and every `connectSrc` entry, lowercased, in that order, without repeats. A value
 * that is not an absolute http(s) URL (a same-origin path such as `/demo`) adds nothing. The
 * Terraform module computes the same list with the same pattern.
 */
export function uiConnectSources(settings: UiSettings): string[] {
  const origins: string[] = [];
  for (const value of [
    settings.apiBase,
    settings.oidc?.issuer,
    ...(settings.connectSrc ?? []),
  ]) {
    const origin = /^https?:\/\/[^/?#]+/i.exec(value ?? "")?.[0]?.toLowerCase();
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/**
 * Fill a UI shell's placeholders. A shell without them (a UI built with its settings compiled in)
 * is returned unchanged with `rendered: false`, so a caller can say the stack's settings were not
 * applied.
 */
export function renderUiShell(
  template: string,
  settings: UiSettings,
): { html: string; rendered: boolean } {
  if (
    !template.includes(UI_CONFIG_PLACEHOLDER) ||
    !template.includes(UI_CONNECT_SRC_PLACEHOLDER)
  )
    return { html: template, rendered: false };
  // split/join, not replace(): the JSON may contain `$&` and the other replacement patterns.
  const html = template
    .split(UI_CONFIG_PLACEHOLDER)
    .join(canonicalUiJson(settings))
    .split(UI_CONNECT_SRC_PLACEHOLDER)
    .join(
      uiConnectSources(settings)
        .map((origin) => ` ${origin}`)
        .join(""),
    );
  return { html, rendered: true };
}

/** Upper bound of the unrendered shell (`@moriyoshi/errtraq-ui`'s `dist/index.html`); a test pins it. */
export const UI_SHELL_TEMPLATE_BYTES = 900;

/**
 * The rendered shell's size in bytes, for an environment budget (Lambda's 4 KB). A reference counts
 * as a URL of `referenceBytes`, since its value is unknown until Terraform renders it.
 */
export function uiShellBytes(
  config: UiConfig<unknown>,
  referenceBytes = 256,
): number {
  const stand = `https://${"x".repeat(Math.max(1, referenceBytes - 8))}`;
  const literal = (value: unknown) =>
    typeof value === "string" ? value : stand;
  const settings = resolveUiConfig({
    ...config,
    ...(config.signin
      ? {
          signin: {
            publicUrl: literal(config.signin.publicUrl),
            clientId: config.signin.clientId,
          },
        }
      : {}),
    ...(config.oidc
      ? {
          oidc: {
            ...config.oidc,
            issuer: literal(config.oidc.issuer),
            clientId: literal(config.oidc.clientId),
          },
        }
      : {}),
    ...(config.proxyLogoutUrl === undefined
      ? {}
      : { proxyLogoutUrl: literal(config.proxyLogoutUrl) }),
    ...(config.connectSrc
      ? { connectSrc: config.connectSrc.map(literal) }
      : {}),
  });
  const placeholders = `${UI_CONFIG_PLACEHOLDER}${UI_CONNECT_SRC_PLACEHOLDER}`;
  return (
    UI_SHELL_TEMPLATE_BYTES -
    placeholders.length +
    new TextEncoder().encode(renderUiShell(placeholders, settings).html).length
  );
}
