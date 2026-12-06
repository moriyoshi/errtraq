import { copyFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";
import { demoBase, devWithoutCsp, resolve } from "./vite.shared.ts";

const base = demoBase();
// The UI calls `${VITE_ERRTRAQ_API_BASE}/api/0/...`; the page's shim hands those to the backend.
process.env.VITE_ERRTRAQ_API_BASE ??= base.replace(/\/+$/, "");

/** Static hosts serve `404.html` for unknown paths: the SPA shell answers deep links of the UI. */
function spaFallback(): Plugin {
  return {
    name: "errtraq-demo-spa-fallback",
    apply: "build",
    closeBundle() {
      const dir = resolvePath(import.meta.dirname, "dist/app");
      copyFileSync(`${dir}/index.html`, `${dir}/404.html`);
    },
  };
}

/** The Errtraq UI as a page of the demo: `packages/ui` source, base `<demo base>app/`. */
export default defineConfig({
  root: resolvePath(import.meta.dirname, "app"),
  base: `${base}app/`,
  plugins: [solid(), devWithoutCsp(), spaFallback()],
  resolve,
  build: {
    target: "es2022",
    sourcemap: false,
    outDir: resolvePath(import.meta.dirname, "dist/app"),
    emptyOutDir: true,
  },
  server: { fs: { allow: ["../.."] } },
});
