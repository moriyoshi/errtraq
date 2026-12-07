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
/**
 * The UI handler of a directory (the image's `ERRTRAQ_UI_DIR`). `shell` is the rendered
 * `index.html` the deployment delivered (ERRTRAQ_UI_SHELL); it is sent as it is.
 */
export async function createDirectoryUiHandler(
  directory: string,
  shell: string | undefined,
): Promise<UiHandler> {
  const reader = await directoryUiReader(directory);
  if (shell === undefined)
    throw new Error(
      `ERRTRAQ_UI_SHELL is not set: the web UI's shell is rendered by the deployment (Terraform's cloud-run-app ui_config)`,
    );
  return createUiHandler(reader, { shell });
}
