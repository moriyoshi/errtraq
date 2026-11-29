import {
  lstat,
  mkdir,
  readdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { ResolvedStack } from "@moriyoshi/errtraq-core";
import {
  generateKubernetes,
  type KubernetesGenerateOptions,
} from "./values.js";

export const MARKER_FILE = ".errtraq-generated.json";
/**
 * Write `values.generated.yaml` and `README.md` into `directory` (which the caller has checked
 * lies inside the repository), with the conventions of the other generated roots: a marker file,
 * no overwrite of foreign files, no symbolic links, files of an earlier run that this run does not
 * produce are removed. Never writes templates or a secret value. Returns the files written.
 */
export async function writeKubernetesRelease(options: {
  directory: string;
  stack: ResolvedStack;
  generate?: KubernetesGenerateOptions;
}): Promise<string[]> {
  const { directory, stack } = options;
  const { files } = generateKubernetes(stack, options.generate);
  await mkdir(directory, { recursive: true });
  const entries = await readdir(directory);
  let previous: string[] = [];
  if (entries.length) {
    if (!entries.includes(MARKER_FILE))
      throw new Error(
        "Output directory is not empty and has no generator marker",
      );
    if ((await lstat(join(directory, MARKER_FILE))).isSymbolicLink())
      throw new Error("Refusing symbolic link generator marker");
    let marker: unknown;
    try {
      marker = JSON.parse(await readFile(join(directory, MARKER_FILE), "utf8"));
    } catch {
      throw new Error("Invalid generator marker");
    }
    const value = marker as {
      generator?: unknown;
      platform?: unknown;
      stack?: unknown;
      files?: unknown;
    };
    if (
      value?.generator !== "errtraq" ||
      value.platform !== "kubernetes" ||
      typeof value.stack !== "string" ||
      !Array.isArray(value.files) ||
      !value.files.every((file) => typeof file === "string" && file in files)
    )
      throw new Error("Invalid generator marker");
    if (value.stack !== stack.name)
      throw new Error(`Output directory belongs to stack ${value.stack}`);
    previous = value.files as string[];
    if (
      entries.some(
        (entry) => entry !== MARKER_FILE && !previous.includes(entry),
      )
    )
      throw new Error(
        "Output directory contains files not owned by the generator",
      );
  }
  for (const file of previous)
    if (!(file in files)) await unlink(join(directory, file));
  for (const [file, content] of Object.entries(files)) {
    try {
      if ((await lstat(join(directory, file))).isSymbolicLink())
        throw new Error(`Refusing symbolic link ${file}`);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
    }
    await writeFile(join(directory, file), content);
  }
  const names = Object.keys(files).sort();
  await writeFile(
    join(directory, MARKER_FILE),
    `${JSON.stringify({ generator: "errtraq", platform: "kubernetes", stack: stack.name, files: names }, null, 2)}\n`,
  );
  return names;
}
