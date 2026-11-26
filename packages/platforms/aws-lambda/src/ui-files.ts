import { readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  createUiHandler,
  type UiFileReader,
  type UiHandler,
} from "@moriyoshi/errtraq-http";

/**
 * Read the UI from a directory. Paths never leave it: a symbolic link that resolves outside is
 * refused. Throws when the directory is missing or has no `index.html`. (The standalone platform
 * carries the same reader, since platforms do not import each other; the shared cases live in
 * packages/testing `uiFileReaderContract`.)
 */
export async function directoryUiReader(
  directory: string,
): Promise<UiFileReader> {
  const root = await realpath(directory).catch(() => undefined);
  if (!root || !(await stat(root)).isDirectory())
    throw new Error(`UI directory ${directory} is not a directory`);
  if (!(await stat(join(root, "index.html")).catch(() => undefined))?.isFile())
    throw new Error(`UI directory ${directory} has no index.html`);
  return {
    async read(path) {
      const real = await realpath(join(root, ...path.split("/"))).catch(
        () => undefined,
      );
      if (!real?.startsWith(`${root}${sep}`)) return undefined;
      if (!(await stat(real).catch(() => undefined))?.isFile())
        return undefined;
      const body = await readFile(real).catch(() => undefined);
      return body && { body, size: body.byteLength };
    },
  };
}
/** The UI handler of a directory bundled with Lambda. */
export async function createDirectoryUiHandler(
  directory: string,
): Promise<UiHandler> {
  return createUiHandler(await directoryUiReader(directory), { gzip: true });
}
