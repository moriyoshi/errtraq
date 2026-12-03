import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";
import { connectSources } from "./src/auth/csp.ts";

const apiBase = process.env.VITE_ERRTRAQ_API_BASE ?? "";

/**
 * The CSP `<meta>` lives in index.html. A build fills in `connect-src` with the API base, the OIDC issuer and extra origins;
 * the dev server removes the tag because HMR and the Solid refresh preamble need inline scripts.
 */
function csp(): Plugin {
  let serving = false;
  return {
    name: "errtraq-csp",
    configResolved(config) {
      serving = config.command === "serve";
    },
    transformIndexHtml(html) {
      if (serving)
        return html.replace(
          /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/,
          "",
        );
      const origins = connectSources({
        apiBase,
        oidcIssuer: process.env.VITE_ERRTRAQ_OIDC_ISSUER,
        oidcConnectSrc: process.env.VITE_ERRTRAQ_OIDC_CONNECT_SRC,
      });
      return html
        .replace("__ERRTRAQ_CONNECT_SRC__", origins.join(" "))
        .replace(" ;", ";");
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
    plugins: [solid(), csp()],
    server: { proxy },
    preview: { proxy },
    build: { target: "es2022", sourcemap: false },
  };
});
