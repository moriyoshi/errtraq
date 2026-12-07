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
  type Metadata = {
    contentHash?: string;
    encodings?: Partial<Record<"br" | "gzip", { contentHash?: string }>>;
  };
  const metadata = new Map<string, Metadata>();
  try {
    const manifest = JSON.parse(
      await readFile(join(root, ".errtraq-ui-manifest.json"), "utf8"),
    ) as { version?: number; assets?: (Metadata & { path: string })[] };
    if (manifest.version === 2 && Array.isArray(manifest.assets))
      for (const asset of manifest.assets)
        if (typeof asset.path === "string") metadata.set(asset.path, asset);
  } catch {
    /* A raw directory or old build serves identity. */
  }
  return {
    async read(path, encoding) {
      const entry = metadata.get(path);
      const variant = encoding ? entry?.encodings?.[encoding] : undefined;
      if (encoding && !variant) return undefined;
      const filename = encoding
        ? `${path}.${encoding === "gzip" ? "gz" : "br"}`
        : path;
      const real = await realpath(join(root, ...filename.split("/"))).catch(
        () => undefined,
      );
      if (!real?.startsWith(`${root}${sep}`)) return undefined;
      if (!(await stat(real).catch(() => undefined))?.isFile())
        return undefined;
      const body = await readFile(real).catch(() => undefined);
      const contentHash = encoding ? variant?.contentHash : entry?.contentHash;
      return (
        body && {
          body,
          size: body.byteLength,
          ...(contentHash ? { contentHash } : {}),
        }
      );
    },
  };
}
/** The response for a request, or `undefined` when the UI does not serve this path. */
export type UiHandler = (c: Context) => Promise<Response | undefined>;
/**
 * Serve a directory of built UI assets (rules: `createUiHandler` of `@moriyoshi/errtraq-http`).
 * `render` turns its `index.html` into the shell served in its place, once, here.
 */
export async function createUiHandler(
  directory: string,
  options: { render?: (template: string) => string } = {},
): Promise<UiHandler> {
  const reader = await directoryUiReader(directory);
  const template = options.render && (await reader.read("index.html"));
  const handle = createHandler(
    reader,
    template && options.render
      ? { shell: options.render(new TextDecoder().decode(template.body)) }
      : {},
  );
  return (c) => handle(c.req.raw);
}
