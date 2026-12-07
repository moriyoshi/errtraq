import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The `errtraq` program of the CLI installed in the project around `start` (the nearest
 * `node_modules/@moriyoshi/errtraq-cli`, walking up), or undefined when there is none.
 */
export function projectCli(
  start: string,
): { directory: string; bin: string } | undefined {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    const manifest = join(
      directory,
      "node_modules/@moriyoshi/errtraq-cli/package.json",
    );
    if (existsSync(manifest)) {
      const root = realpathSync(dirname(manifest));
      const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as {
        bin?: string | Record<string, string>;
      };
      const program = typeof bin === "string" ? bin : bin?.errtraq;
      return program
        ? { directory: root, bin: join(root, program) }
        : undefined;
    }
    if (dirname(directory) === directory) return undefined;
  }
}
