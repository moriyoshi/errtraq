import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The prebuilt web UI: static files in `dist/`, with a shell the deployment renders. */
export const UI_PACKAGE = "@moriyoshi/errtraq-ui";

/**
 * The installed UI package's `dist/`, resolved from the project first (with pnpm the CLI's own
 * `node_modules` holds only what it declares), then from the CLI. Missing, it says what to add.
 */
export function locateUiDist(
  cwd: string,
  resolvers: ((specifier: string) => string)[] = [
    (specifier) => createRequire(join(cwd, "package.json")).resolve(specifier),
    (specifier) => createRequire(import.meta.url).resolve(specifier),
  ],
): string {
  for (const resolve of resolvers) {
    try {
      return join(dirname(resolve(`${UI_PACKAGE}/package.json`)), "dist");
    } catch {
      // Not installed there; try the next place.
    }
  }
  throw new Error(
    `The stack serves the web UI, which needs ${UI_PACKAGE} installed beside the CLI, at the CLI's version (pnpm add -D ${UI_PACKAGE}); or set the ui block's directory to a UI built elsewhere`,
  );
}
