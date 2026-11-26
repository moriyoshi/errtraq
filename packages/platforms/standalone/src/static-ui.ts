import { readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  createUiHandler as createHandler,
  type UiFileReader,
} from "@moriyoshi/errtraq-http";
import type { Context } from "hono";

/**
 * Read the UI from a directory. Paths never leave it: a symbolic link that resolves outside is
 * refused. Throws when the directory is missing or has no `index.html`. (The Cloud Run platform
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
/** The response for a request, or `undefined` when the UI does not serve this path. */
export type UiHandler = (c: Context) => Promise<Response | undefined>;
/** Serve a directory of built UI assets (rules: `createUiHandler` of `@moriyoshi/errtraq-http`). */
export async function createUiHandler(directory: string): Promise<UiHandler> {
  const handle = createHandler(await directoryUiReader(directory));
  return (c) => handle(c.req.raw);
}
