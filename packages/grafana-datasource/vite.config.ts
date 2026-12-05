import { defineConfig } from "vite";

/**
 * The plugin's browser half as Grafana loads it: one `dist/module.js` with Grafana's shared
 * packages external. Grafana's module loader takes AMD; Vite 8 (Rolldown) writes no AMD, so the
 * module is UMD, whose wrapper registers through Grafana's `define`. JSX is compiled to
 * `React.createElement`, so the module needs only the `react` that Grafana shares.
 */
const SHARED = [
  "react",
  "react-dom",
  "@grafana/data",
  "@grafana/ui",
  "@grafana/runtime",
  "@emotion/css",
  "rxjs",
];

export default defineConfig({
  oxc: {
    jsx: {
      runtime: "classic",
      pragma: "React.createElement",
      pragmaFrag: "React.Fragment",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: true,
    lib: {
      entry: "src/module.ts",
      formats: ["umd"],
      name: "ErrtraqDatasource",
      fileName: () => "module.js",
    },
    rolldownOptions: {
      external: (id) =>
        SHARED.some((name) => id === name || id.startsWith(`${name}/`)),
      // Only the AMD branch of the UMD wrapper runs in Grafana; the browser-global names are unused.
      output: {
        globals: Object.fromEntries(SHARED.map((name) => [name, name])),
      },
    },
  },
});
