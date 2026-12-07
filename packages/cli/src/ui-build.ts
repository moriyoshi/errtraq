import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { extname, join, posix } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import {
  UI_CONFIG_PLACEHOLDER,
  UI_CONNECT_SRC_PLACEHOLDER,
} from "@moriyoshi/errtraq-core";

/** One file of the built web UI, as Terraform uploads it (an `aws_s3_object`). */
export interface UiAsset {
  /** POSIX path relative to the site root, no leading slash. */
  path: string;
  contentType: string;
  cacheControl: string;
  /** Base64 SHA-256 of the file bytes, like the Lambda artifacts' `contentHash`. */
  contentHash: string;
  size: number;
  encodings?: Partial<
    Record<"br" | "gzip", { size: number; contentHash: string }>
  >;
}
/** `ui/manifest.json` in the build output: what Terraform reads, with the files under `ui/site/`. */
export interface UiManifest {
  version: 1 | 2;
  assets: UiAsset[];
}
/** Directory of the UI inside a build output, and the file tree and manifest inside it. */
export const UI_BUILD_DIRECTORY = "ui";
export const UI_SITE_DIRECTORY = "site";
export const UI_MANIFEST_FILE = "manifest.json";
/**
 * The files Terraform uploads as Workers static assets: the identity copy of every manifest file
 * and nothing else (no `.br` / `.gz` variants, no runtime manifest: Cloudflare compresses at the
 * edge, and an uploaded variant would be a public asset of its own).
 */
export const UI_WORKERS_DIRECTORY = "workers";
export const UI_RUNTIME_MANIFEST = ".errtraq-ui-manifest.json";
/** Hashed build output (`assets/*`) never changes under one name; everything else is revalidated. */
export const UI_IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
export const UI_REVALIDATE_CACHE = "no-cache";
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};
const MAX_ASSETS = 2000;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._~@+=,-]*$/;

export function uiContentType(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}
export function uiCacheControl(path: string): string {
  return path.startsWith("assets/") ? UI_IMMUTABLE_CACHE : UI_REVALIDATE_CACHE;
}
async function collect(root: string, prefix: string[]): Promise<string[]> {
  const found: string[] = [];
  const directory = join(root, ...prefix);
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  )) {
    const parts = [...prefix, entry.name];
    if (!SAFE_SEGMENT.test(entry.name))
      throw new Error(`UI file name is not portable: ${parts.join("/")}`);
    if (entry.isSymbolicLink())
      throw new Error(
        `UI directory contains a symbolic link: ${parts.join("/")}`,
      );
    if (entry.isDirectory()) found.push(...(await collect(root, parts)));
    else if (entry.isFile()) found.push(parts.join("/"));
    else
      throw new Error(
        `UI directory contains a special file: ${parts.join("/")}`,
      );
  }
  return found;
}
/**
 * Copy a built UI (`packages/ui/dist`) into `<output>/ui/site` and write `<output>/ui/manifest.json`.
 * The copy is the build input: Terraform and the standalone container read it, never the source
 * directory. Symbolic links, special files and non-portable names are refused.
 */
export async function buildUiAssets(
  source: string,
  output: string,
): Promise<UiManifest> {
  const root = await realpath(source).catch(() => undefined);
  if (!root || !(await lstat(root)).isDirectory())
    throw new Error(`UI directory ${source} does not exist; build it first`);
  if (!(await lstat(join(root, "index.html")).catch(() => undefined))?.isFile())
    throw new Error(`UI directory ${source} has no index.html; build it first`);
  const shell = await readFile(join(root, "index.html"), "utf8");
  // Each placeholder exactly once, as ui-shell.tf requires of the template it renders.
  if (
    shell.split(UI_CONFIG_PLACEHOLDER).length !== 2 ||
    shell.split(UI_CONNECT_SRC_PLACEHOLDER).length !== 2
  )
    throw new Error(
      `UI directory ${source} has an index.html without the settings placeholders the deployment renders, each exactly once; build it from @moriyoshi/errtraq-ui at the CLI's version`,
    );
  const files = await collect(root, []);
  if (files.some((path) => /\.(?:br|gz)$/i.test(path)))
    throw new Error(
      "UI source must not contain .br or .gz files: these names are reserved for generated variants",
    );
  if (files.length > MAX_ASSETS)
    throw new Error(`UI directory has more than ${MAX_ASSETS} files`);
  const target = join(output, UI_BUILD_DIRECTORY);
  await rm(target, { recursive: true, force: true });
  const assets: UiAsset[] = [];
  for (const path of files) {
    const bytes = await readFile(join(root, ...path.split("/")));
    const destination = join(target, UI_SITE_DIRECTORY, ...path.split("/"));
    await mkdir(join(destination, ".."), { recursive: true });
    await writeFile(destination, bytes);
    const contentType = uiContentType(path);
    const encodings: NonNullable<UiAsset["encodings"]> = {};
    if (
      bytes.length >= 1024 &&
      /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg\+xml)/.test(
        contentType,
      )
    ) {
      const variants = {
        br: brotliCompressSync(bytes, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
        }),
        gzip: gzipSync(bytes, { level: 9 }),
      };
      for (const encoding of ["br", "gzip"] as const) {
        const compressed = variants[encoding];
        if (compressed.length <= bytes.length * 0.95) {
          await writeFile(
            `${destination}.${encoding === "gzip" ? "gz" : "br"}`,
            compressed,
          );
          encodings[encoding] = {
            size: compressed.length,
            contentHash: createHash("sha256")
              .update(compressed)
              .digest("base64"),
          };
        }
      }
    }
    assets.push({
      path,
      contentType,
      cacheControl: uiCacheControl(path),
      contentHash: createHash("sha256").update(bytes).digest("base64"),
      size: bytes.byteLength,
      ...(Object.keys(encodings).length ? { encodings } : {}),
    });
  }
  const manifest: UiManifest = { version: 2, assets };
  await writeFile(
    join(target, UI_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(
    join(target, UI_SITE_DIRECTORY, UI_RUNTIME_MANIFEST),
    `${JSON.stringify(manifest)}\n`,
  );
  return manifest;
}
/** Re-check a built UI before Terraform is generated: every file is present and matches its hash. */
export async function verifyUiAssets(
  buildDirectory: string,
): Promise<UiManifest> {
  const base = join(buildDirectory, UI_BUILD_DIRECTORY);
  let manifest: UiManifest;
  try {
    manifest = JSON.parse(await readFile(join(base, UI_MANIFEST_FILE), "utf8"));
  } catch {
    throw new Error(
      "UI build manifest not found: run errtraq build --stack <file> first",
    );
  }
  if (![1, 2].includes(manifest.version) || !Array.isArray(manifest.assets))
    throw new Error("Invalid UI build manifest");
  if (!manifest.assets.some((asset) => asset.path === "index.html"))
    throw new Error("UI build manifest has no index.html");
  for (const asset of manifest.assets) {
    if (
      typeof asset.path !== "string" ||
      posix.normalize(asset.path) !== asset.path ||
      asset.path.startsWith("/") ||
      asset.path.startsWith("../") ||
      asset.path.includes("\\") ||
      asset.path.split("/").some((part) => !SAFE_SEGMENT.test(part))
    )
      throw new Error(`Invalid UI asset path: ${String(asset.path)}`);
    const file = join(base, UI_SITE_DIRECTORY, ...asset.path.split("/"));
    let bytes: Buffer;
    try {
      const stat = await lstat(file);
      if (!stat.isFile())
        throw new Error(`UI asset ${asset.path} is not a regular file`);
      bytes = await readFile(file);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("UI asset"))
        throw error;
      throw new Error(
        `UI asset missing: ${asset.path}; run errtraq build first`,
      );
    }
    if (
      bytes.length !== asset.size ||
      createHash("sha256").update(bytes).digest("base64") !== asset.contentHash
    )
      throw new Error(`UI asset hash mismatch: ${asset.path}`);
    if (manifest.version === 2 && asset.encodings) {
      for (const [encoding, meta] of Object.entries(asset.encodings)) {
        if (
          (encoding !== "br" && encoding !== "gzip") ||
          !meta ||
          typeof meta.size !== "number" ||
          typeof meta.contentHash !== "string"
        )
          throw new Error(`Invalid UI asset encoding: ${asset.path}`);
        const variant = `${file}.${encoding === "gzip" ? "gz" : "br"}`;
        const stat = await lstat(variant).catch(() => undefined);
        if (!stat?.isFile())
          throw new Error(`UI asset missing: ${asset.path}.${encoding}`);
        const data = await readFile(variant);
        if (
          data.length !== meta.size ||
          createHash("sha256").update(data).digest("base64") !==
            meta.contentHash
        )
          throw new Error(`UI asset hash mismatch: ${asset.path}.${encoding}`);
      }
    }
  }
  if (manifest.version === 2) {
    const runtime = await readFile(
      join(base, UI_SITE_DIRECTORY, UI_RUNTIME_MANIFEST),
      "utf8",
    ).catch(() => "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(runtime);
    } catch {
      throw new Error("Invalid UI runtime manifest");
    }
    if (JSON.stringify(parsed) !== JSON.stringify(manifest))
      throw new Error("UI runtime manifest mismatch");
  }
  return manifest;
}

/**
 * Copy the uploadable subset of a built UI to `<output>/ui/workers` (see `UI_WORKERS_DIRECTORY`).
 * Run after `buildUiAssets`; it reads the verified `site` copy, never the source directory.
 */
export async function buildWorkersUiAssets(
  output: string,
  manifest: UiManifest,
): Promise<void> {
  const base = join(output, UI_BUILD_DIRECTORY);
  const target = join(base, UI_WORKERS_DIRECTORY);
  await rm(target, { recursive: true, force: true });
  for (const asset of manifest.assets) {
    const destination = join(target, ...asset.path.split("/"));
    await mkdir(join(destination, ".."), { recursive: true });
    await writeFile(
      destination,
      await readFile(join(base, UI_SITE_DIRECTORY, ...asset.path.split("/"))),
    );
  }
}
/** Re-check the Workers upload directory: exactly the manifest files, each matching its hash. */
export async function verifyWorkersUiAssets(
  buildDirectory: string,
): Promise<UiManifest> {
  const manifest = await verifyUiAssets(buildDirectory);
  const root = join(buildDirectory, UI_BUILD_DIRECTORY, UI_WORKERS_DIRECTORY);
  let found: string[];
  try {
    found = await collect(root, []);
  } catch {
    throw new Error("UI Workers assets not found: run errtraq build first");
  }
  const expected = manifest.assets.map((asset) => asset.path).sort();
  if (JSON.stringify(found.sort()) !== JSON.stringify(expected))
    throw new Error(
      "UI Workers assets do not match the UI manifest: run errtraq build first",
    );
  for (const asset of manifest.assets) {
    const bytes = await readFile(join(root, ...asset.path.split("/")));
    if (
      bytes.length !== asset.size ||
      createHash("sha256").update(bytes).digest("base64") !== asset.contentHash
    )
      throw new Error(`UI Workers asset hash mismatch: ${asset.path}`);
  }
  return manifest;
}
