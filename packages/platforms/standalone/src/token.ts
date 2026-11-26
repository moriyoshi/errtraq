import { constants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type ErrtraqPrivateJwk,
  generateErrtraqKeyPair,
  parseErrtraqPrivateJwk,
} from "@moriyoshi/errtraq-core";

/**
 * Keys of the development issuers, kept in the `tokenDirectory` so sign-ins and minted tokens
 * survive a restart. The directory is private (0700) and the key files are 0600; the files are
 * development material only and never used by a deployed stack.
 */

async function readPrivate(
  path: string,
): Promise<ErrtraqPrivateJwk | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const jwk = parseErrtraqPrivateJwk(
        JSON.parse(await file.readFile("utf8")),
      );
      await chmod(path, 0o600);
      return jwk;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** Write through a private temporary file, so a reader never sees a half-written key. */
async function writePrivate(
  path: string,
  jwk: ErrtraqPrivateJwk,
): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const file = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(`${JSON.stringify(jwk)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** The ES256 private key stored as `<directory>/<name>`, created on first use. */
export async function devKey(
  directory: string,
  name: string,
): Promise<ErrtraqPrivateJwk> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  const existing = await readPrivate(path);
  if (existing) return existing;
  const { privateJwk } = await generateErrtraqKeyPair();
  await writePrivate(path, privateJwk);
  return (await readPrivate(path)) ?? privateJwk;
}
