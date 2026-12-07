import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";

/**
 * `index.html` carries two placeholders, the `errtraq-config` data block (`"__ERRTRAQ_CONFIG__"`, a JSON string) and the CSP `connect-src`
 * list, which the deployment renders from the stack (`renderUiShell` in `@moriyoshi/errtraq-core`,
 * or Terraform's `ui-shell.tf`). A build leaves them in place. The dev server renders the data block
 * from the contributor's `VITE_ERRTRAQ_*` variables and drops the CSP tag, because HMR and the
 * Solid refresh preamble need inline scripts.
 */
function shell(): Plugin {
  let serving = false;
  let env: Record<string, string | undefined> = {};
  return {
    name: "errtraq-shell",
    configResolved(config) {
      serving = config.command === "serve";
      // The `VITE_*` variables of the environment and of `.env.development`.
      env = config.env;
    },
    transformIndexHtml(html) {
      if (!serving) return html;
      const auth = env.VITE_ERRTRAQ_AUTH?.trim() || "token";
      const settings = {
        auth,
        ...(auth === "token" && env.VITE_ERRTRAQ_OIDC_ISSUER?.trim()
          ? {
              oidc: {
                issuer: env.VITE_ERRTRAQ_OIDC_ISSUER.trim(),
                clientId: env.VITE_ERRTRAQ_OIDC_CLIENT_ID?.trim() ?? "",
                ...(env.VITE_ERRTRAQ_OIDC_SCOPES?.trim()
                  ? { scopes: env.VITE_ERRTRAQ_OIDC_SCOPES.trim() }
                  : {}),
                ...(env.VITE_ERRTRAQ_OIDC_TOKEN?.trim()
                  ? { token: env.VITE_ERRTRAQ_OIDC_TOKEN.trim() }
                  : {}),
              },
            }
          : {}),
        ...(env.VITE_ERRTRAQ_PROXY_LOGOUT_URL?.trim()
          ? { proxyLogoutUrl: env.VITE_ERRTRAQ_PROXY_LOGOUT_URL.trim() }
          : {}),
        ...(env.VITE_ERRTRAQ_API_BASE?.trim()
          ? { apiBase: env.VITE_ERRTRAQ_API_BASE.trim() }
          : {}),
      };
      return html
        .replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, "")
        .replace(
          '"__ERRTRAQ_CONFIG__"',
          JSON.stringify(settings).replace(/</g, "\\u003c"),
        );
    },
  };
}

/** The repository-root file `pnpm dev:local` (`errtraq dev --write-env`) writes. */
const devEnvFile = resolve(import.meta.dirname, "../../.env.local");

export default defineConfig(({ command }) => {
  // Served only, never built: it names a loopback issuer. Variables already set win, and the
  // `VITE_*` ones it adds take precedence over `.env.development`.
  if (command === "serve" && existsSync(devEnvFile))
    process.loadEnvFile(devEnvFile);
  /** Where the dev and preview servers proxy `/api/0` (same-origin deployments). */
  const apiTarget = process.env.ERRTRAQ_API_TARGET ?? "http://127.0.0.1:8787";
  const proxy = {
    "/api/0": { target: apiTarget, changeOrigin: false },
  };
  return {
    plugins: [solid(), shell()],
    server: { proxy },
    preview: { proxy },
    build: { target: "es2022", sourcemap: false },
  };
});
