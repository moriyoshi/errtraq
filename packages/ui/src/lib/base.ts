/**
 * The path the app is served under (Vite's `base`), without a trailing slash: `""` at the root,
 * `"/demo/app"` for a build with `--base /demo/app/`. A relative or empty base means the root.
 */
export function basePathOf(base: string | undefined): string {
  if (!base?.startsWith("/")) return "";
  return base.replace(/\/+$/, "");
}

export const appBase: string = basePathOf(import.meta.env.BASE_URL);
