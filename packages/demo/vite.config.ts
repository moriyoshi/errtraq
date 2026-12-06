import { resolve as resolvePath } from "node:path";
import { defineConfig } from "vite";
import { demoBase, devWithoutCsp, resolve } from "./vite.shared.ts";

/**
 * The shell page (`/demo/`) and the sample app (`/demo/shop/`). The Errtraq UI is a second build
 * (`vite.app.config.ts`) because it needs its own base (`/demo/app/`) and the Solid plugin.
 */
export default defineConfig({
  base: demoBase(),
  plugins: [devWithoutCsp()],
  resolve,
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolvePath(import.meta.dirname, "index.html"),
        shop: resolvePath(import.meta.dirname, "shop/index.html"),
      },
    },
  },
  server: { fs: { allow: ["../.."] } },
});
