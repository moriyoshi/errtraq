import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Pinned Winterbaume server release (tag winterbaume-server-v0.2.11).
export const version = "0.2.11";
export const tag = `winterbaume-server-v${version}`;
export const commit = "a2cfe55250d027f2f13cba1749451cc08f1ec6b9";
export const sourceSha256 =
  "e99b8943417408d186cbd60b4cc2af5c475dc3c6bb059072bf4b8dd63d96512e";
// SHA-256 of the prebuilt release assets, keyed by target triple. Hosts without
// an entry build source.tar.gz instead. Add a triple only after verifying the
// asset against the release's published .sha256 file.
export const assets = {
  "aarch64-apple-darwin": {
    sha256: "e54b0992b9f78015a923b7c838586799a361e4bc70126e724baea21f5c3d5c46",
  },
};
export const releaseBase = `https://github.com/moriyoshi/winterbaume/releases/download/${tag}`;
export const base = resolve(
  ".agents-workspace/tmp",
  `winterbaume-server-v${version}`,
);

export function hostTriple() {
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  const os = {
    darwin: "apple-darwin",
    linux: "unknown-linux-gnu",
  }[process.platform];
  return arch && os ? `${arch}-${os}` : undefined;
}

export function prebuiltBinary(triple = hostTriple()) {
  return resolve(
    base,
    "bin",
    `winterbaume-server-${triple}`,
    "winterbaume-server",
  );
}
export const builtBinary = resolve(base, "target/debug/winterbaume-server");

// ERRTRAQ_WINTERBAUME_BINARY wins; otherwise the installed prebuilt or built binary.
export function defaultBinary() {
  if (process.env.ERRTRAQ_WINTERBAUME_BINARY)
    return process.env.ERRTRAQ_WINTERBAUME_BINARY;
  const prebuilt = prebuiltBinary();
  return existsSync(prebuilt) ? prebuilt : builtBinary;
}
