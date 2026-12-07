import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import solid from "vite-plugin-solid";
// Tooling, not the app: the preview server renders the shell the way `errtraq dev` does.
import { renderUiShell, type UiSettings } from "../core/src/ui-settings.ts";

/**
 * The settings the dev and preview servers render into the shell: the contributor's
 * `VITE_ERRTRAQ_*` variables (the environment, `.env.local` from `errtraq dev --write-env`, and
 * `.env.development`, which points at the development issuer of `errtraq dev`).
 */
function devSettings(env: Record<string, string | undefined>): UiSettings {
  const auth = env.VITE_ERRTRAQ_AUTH?.trim() === "proxy" ? "proxy" : "token";
  const issuer = env.VITE_ERRTRAQ_OIDC_ISSUER?.trim();
  const scopes = env.VITE_ERRTRAQ_OIDC_SCOPES?.trim();
  const token = env.VITE_ERRTRAQ_OIDC_TOKEN?.trim();
  const proxyLogoutUrl = env.VITE_ERRTRAQ_PROXY_LOGOUT_URL?.trim();
  const apiBase = env.VITE_ERRTRAQ_API_BASE?.trim();
  return {
    auth,
    ...(auth === "token" && issuer
      ? {
          oidc: {
            issuer,
            clientId: env.VITE_ERRTRAQ_OIDC_CLIENT_ID?.trim() ?? "",
            ...(scopes ? { scopes } : {}),
            ...(token === "id" || token === "access" ? { token } : {}),
          },
        }
      : {}),
    ...(proxyLogoutUrl ? { proxyLogoutUrl } : {}),
    ...(apiBase ? { apiBase } : {}),
  };
}

/**
 * `index.html` carries two placeholders, the `errtraq-config` data block (`"__ERRTRAQ_CONFIG__"`, a
 * JSON string) and the CSP `connect-src` list, which the deployment renders from the stack
 * (`renderUiShell` in `@moriyoshi/errtraq-core`, or Terraform's `ui-shell.tf`). A build leaves
 * them in place.
 *
 * - `vite dev` renders the data block from `devSettings` and drops the CSP tag, because HMR and
 *   the Solid refresh preamble need inline scripts.
 * - `vite preview` serves `dist/` with the shell rendered by `renderUiShell` from the same
 *   settings, production CSP included, as `errtraq dev` would serve it. A `dist/` whose shell is
 *   already rendered (the e2e variants) is served as it is.
 */
function shell(): Plugin {
  let settings: UiSettings = { auth: "token" };
  let outDir = "dist";
  return {
    name: "errtraq-shell",
    configResolved(config) {
      // Development settings for both servers: preview runs in production mode, which would
      // skip `.env.development`. Variables already in the environment win.
      settings = devSettings(
        loadEnv("development", config.envDir || config.root, "VITE_"),
      );
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: "pre",
      handler(html, context) {
        // Only the dev server transforms the page; a build keeps the placeholders.
        if (!context.server) return html;
        return html
          .replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, "")
          .replace(
            '"__ERRTRAQ_CONFIG__"',
            JSON.stringify(settings).replace(/</g, "\\u003c"),
          );
      },
    },
    configurePreviewServer(server) {
      // Ahead of Vite's static files and SPA fallback: the shell for `/`, `/index.html` and
      // navigations (HTML wanted, no file extension, not the API).
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        const shellPath =
          path === "/" ||
          path === "/index.html" ||
          (!/\.[^/]*$/.test(path) &&
            !path.startsWith("/api/") &&
            (req.headers.accept ?? "").includes("text/html"));
        if (!shellPath || (req.method !== "GET" && req.method !== "HEAD"))
          return next();
        let template: string;
        try {
          template = readFileSync(join(outDir, "index.html"), "utf8");
        } catch {
          return next();
        }
        const { html, rendered } = renderUiShell(template, settings);
        if (!rendered) return next();
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("cache-control", "no-cache");
        res.end(req.method === "HEAD" ? undefined : html);
      });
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
