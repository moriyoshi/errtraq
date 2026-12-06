import { defaultClientConditions, type Plugin } from "vite";

/** Where the demo is served: `/demo/` by default, `DEMO_BASE` overrides it (with a trailing slash). */
export function demoBase(): string {
  const base = process.env.DEMO_BASE ?? "/demo/";
  if (!base.startsWith("/") || !base.endsWith("/"))
    throw new Error(`DEMO_BASE must start and end with a slash: ${base}`);
  return base;
}

/**
 * The workspace packages resolve to their sources through the `development` export condition, so
 * the demo builds without building the packages first (the CI docs job has no `pnpm build`).
 */
export const resolve = {
  conditions: [...defaultClientConditions, "development"],
};

/**
 * Every page carries a strict Content-Security-Policy `<meta>`. The dev server needs inline
 * scripts (HMR, the Solid refresh preamble), so it drops the tag; builds keep it.
 */
export function devWithoutCsp(): Plugin {
  let serving = false;
  return {
    name: "errtraq-demo-csp",
    configResolved(config) {
      serving = config.command === "serve";
    },
    transformIndexHtml(html) {
      return serving
        ? html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, "")
        : html;
    },
  };
}
