import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BuildValueName,
  containsLocalPath,
  deriveDeployment,
  type ResolvedStack,
  selections,
  UI_CONFIG_PLACEHOLDER,
  UI_CONNECT_SRC_PLACEHOLDER,
} from "@moriyoshi/errtraq-core";
import {
  type GenerateLayout,
  generate,
  type ModuleSourceMode,
  validateModuleBase,
  vendorModuleDirectory,
} from "@moriyoshi/errtraq-infra-gen";
import { DEFAULT_LAMBDA_RUNTIME } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { WORKERS_ARTIFACT } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { writeKubernetesRelease } from "@moriyoshi/errtraq-platform-kubernetes/generate";
import type { BuildManifest } from "./build.js";
import { terraformModulesPackage, vendorModules } from "./modules.js";
import {
  UI_BUILD_DIRECTORY,
  UI_SITE_DIRECTORY,
  verifyUiAssets,
  verifyWorkersUiAssets,
} from "./ui-build.js";

/** What a Cloud Run build artifact records (the bundle is an ES module run with Node 22). */
export const CLOUD_RUN_ARTIFACT = { handler: "index.mjs", runtime: "node22" };
async function holds(directory: string, name: string): Promise<boolean> {
  try {
    await lstat(join(directory, name));
    return true;
  } catch {
    return false;
  }
}
async function nearest(
  start: string,
  name: string,
): Promise<string | undefined> {
  let current = start;
  while (true) {
    if (await holds(current, name)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
/** `--root` if given, else the nearest ancestor of the stack file with a pnpm workspace file, then a package.json. */
export async function projectRoot(
  stackFile: string,
  options: { root?: string } = {},
): Promise<string> {
  if (options.root !== undefined) {
    const root = await realpath(resolve(options.root)).catch(() => undefined);
    if (!root || !(await lstat(root)).isDirectory())
      throw new Error("--root must be an existing directory");
    return root;
  }
  const start = dirname(await realpath(resolve(stackFile)));
  const root =
    (await nearest(start, "pnpm-workspace.yaml")) ??
    (await nearest(start, "package.json"));
  if (!root)
    throw new Error(
      "Cannot find the project root (no pnpm-workspace.yaml or package.json above the stack file); pass --root",
    );
  return root;
}
/** True when `root` is the errtraq development workspace (sources resolve through the `development` condition). */
export async function isErrtraqWorkspace(root: string): Promise<boolean> {
  try {
    await lstat(join(root, "pnpm-workspace.yaml"));
    const core = JSON.parse(
      await readFile(join(root, "packages/core/package.json"), "utf8"),
    ) as { name?: unknown };
    return core.name === "@moriyoshi/errtraq-core";
  } catch {
    return false;
  }
}
/** This CLI's version; a release publishes the chart at the same version. */
export async function cliVersion(): Promise<string> {
  // `src/` in the workspace and `dist/` when installed both sit one level below the package root.
  const manifest = JSON.parse(
    await readFile(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    ),
  ) as { version?: unknown };
  if (typeof manifest.version !== "string")
    throw new Error("The CLI's package.json has no version");
  return manifest.version;
}
function inside(repo: string, path: string): boolean {
  const r = relative(repo, path);
  return r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
}
export async function safeDirectory(
  repo: string,
  requested: string,
): Promise<string> {
  const target = resolve(requested);
  if (!inside(repo, target) || target === repo)
    throw new Error("Output directory must be inside the repository");
  let current = target;
  while (true) {
    try {
      const actual = await realpath(current);
      if (!inside(repo, actual))
        throw new Error("Output directory resolves outside the repository");
      break;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
      current = dirname(current);
    }
  }
  await mkdir(target, { recursive: true });
  const actual = await realpath(target);
  if (!inside(repo, actual) || actual !== target)
    throw new Error("Output directory must not traverse symbolic links");
  return target;
}
const markerName = ".errtraq-generated.json";
/** Stands in for a build value under --allow-missing-artifacts (SHA-256 shaped, base64). */
const PLACEHOLDER_SHA256 = `${"A".repeat(43)}=`;
const allowed = new Set([
  "main.tf.json",
  "variables.tf.json",
  "providers.tf.json",
  "outputs.tf.json",
  "terraform.tfvars.json",
  "backend.tf.json",
]);
/** Terraform owns these working files; generation never reads, modifies or deletes them. */
function terraformWorkingFile(name: string): boolean {
  return (
    name === ".terraform" ||
    name === ".terraform.lock.hcl" ||
    name.startsWith("terraform.tfstate") ||
    name.endsWith(".tfplan") ||
    /^crash(?:\..*)?\.log$/.test(name)
  );
}
/** Conservative direct-upload cutoff; AWS describes the 50 MB limit as approximate. */
export function validateLambdaArtifactSize(
  size: number,
  usesS3: boolean,
): void {
  if (!usesS3 && size > 50_000_000)
    throw new Error(
      "Lambda ZIP exceeds the direct upload limit; configure artifactBucket for S3 deployment",
    );
}
/** The path generated Terraform names when `--allow-missing-artifacts` stands in for a build. */
function placeholderArtifact(stack: ResolvedStack, id: string): string {
  return `build/${id}.${stack.platform.manifest.id === "cloudflare" ? "mjs" : "zip"}`;
}
export interface InfraOptions {
  /** `module` writes a child module for the operator's own Terraform configuration (default `root`). */
  layout?: GenerateLayout;
  /** Defaults to `relative` when the modules directory is inside the project root and not in node_modules, else `vendor`. */
  moduleSource?: "relative" | "vendor" | "remote";
  /** Prefix for `remote`, e.g. `git::https://example.com/org/errtraq.git//infra/modules`. */
  moduleBase?: string;
  /** Overrides the modules directory (default: `infra/modules` in this workspace, else the installed package). */
  modulesDirectory?: string;
  /** Overrides the version stamped on vendored or remote modules (default: the terraform-modules package). */
  moduleVersion?: string;
  /** Kubernetes only: `sha256:...` of the pushed image; overrides the stack's `imageDigest`. */
  imageDigest?: string;
  /** Kubernetes with an archive: `sha256:...` of the archive image (Dockerfile.archive). */
  archiveImageDigest?: string;
}
async function resolveModules(
  stack: ResolvedStack,
  repo: string,
  options: InfraOptions,
): Promise<{
  directory: string;
  source: ModuleSourceMode;
  vendored?: { provider: string; component: string }[];
  version?: string;
}> {
  if (options.moduleBase !== undefined && options.moduleSource !== "remote")
    throw new Error("--module-base requires --module-source remote");
  if (options.moduleSource === "remote" && !options.moduleBase)
    throw new Error("--module-source remote requires --module-base");
  const directory =
    options.modulesDirectory ??
    ((await isErrtraqWorkspace(repo))
      ? resolve(repo, "infra/modules")
      : (await terraformModulesPackage()).directory);
  const mode =
    options.moduleSource ??
    (inside(repo, directory) && !directory.split(sep).includes("node_modules")
      ? "relative"
      : "vendor");
  if (mode === "relative") return { directory, source: { mode } };
  const version =
    options.moduleVersion ?? (await terraformModulesPackage()).version;
  if (mode === "remote")
    return {
      directory,
      source: {
        mode,
        base: validateModuleBase(options.moduleBase ?? ""),
        version,
      },
    };
  const vendored = [...selections(stack).values()].flatMap((selection) => {
    if (selection.existing) return [];
    const { provider, component } = selection.infra.module;
    return provider === "local" ? [] : [{ provider, component }];
  });
  return { directory, source: { mode }, vendored, version };
}
export async function generateInfra(
  stack: ResolvedStack,
  repo: string,
  output: string,
  buildDirectory: string,
  allowMissing: boolean,
  infraOptions: InfraOptions = {},
): Promise<string> {
  const view = deriveDeployment(stack);
  if (
    infraOptions.layout === "module" &&
    (stack.platform.manifest.id === "kubernetes" ||
      stack.platform.manifest.id === "standalone")
  )
    throw new Error(
      `--as module applies to Terraform stacks; the ${stack.platform.manifest.id} platform has no Terraform`,
    );
  if (stack.platform.manifest.id === "kubernetes") {
    const target = await safeDirectory(repo, output);
    // The shell is rendered into the values from the UI copy of the build the image holds.
    let uiShellTemplate: string | undefined;
    if ((stack.platform.config as { ui?: unknown }).ui)
      try {
        uiShellTemplate = await readFile(
          join(
            buildDirectory,
            UI_BUILD_DIRECTORY,
            UI_SITE_DIRECTORY,
            "index.html",
          ),
          "utf8",
        );
      } catch {
        if (!allowMissing)
          throw new Error("Missing UI build; run errtraq build first");
        uiShellTemplate = `${UI_CONFIG_PLACEHOLDER}${UI_CONNECT_SRC_PLACEHOLDER}`;
      }
    const written = await writeKubernetesRelease({
      directory: target,
      stack,
      generate: {
        chartVersion: await cliVersion(),
        ...(uiShellTemplate === undefined ? {} : { uiShellTemplate }),
        ...(infraOptions.imageDigest !== undefined
          ? { imageDigest: infraOptions.imageDigest }
          : {}),
        ...(infraOptions.archiveImageDigest !== undefined
          ? { archiveImageDigest: infraOptions.archiveImageDigest }
          : {}),
      },
    });
    const displayTarget = relative(repo, target).split(sep).join("/");
    return `Generated Helm values in ${displayTarget}: ${written.join(", ")}\nNext: see ${displayTarget}/README.md`;
  }
  if (stack.platform.manifest.id === "standalone") {
    const result = generate(stack, {
      outputDirectory: resolve(output),
      modulesDirectory: resolve(repo, "infra/modules"),
      generationEnv: process.env,
      artifactPaths: {},
    });
    if (result.kind !== "not-applicable")
      throw new Error("Expected standalone to have no Terraform");
    return result.reason;
  }
  let manifest: BuildManifest | undefined;
  try {
    manifest = JSON.parse(
      await readFile(join(buildDirectory, "manifest.json"), "utf8"),
    ) as BuildManifest;
  } catch {
    if (!allowMissing)
      throw new Error(
        "Build manifest not found: run errtraq build --stack <file> first",
      );
  }
  if (
    manifest &&
    (manifest.stack !== stack.name ||
      manifest.platform !== stack.platform.manifest.id)
  )
    throw new Error("Build manifest does not match this stack");
  const artifacts: Record<string, string> = {};
  const buildValues: Partial<Record<BuildValueName, string>> = {};
  let placeholders = false;
  for (const fn of view.functions) {
    const artifact = manifest?.artifacts[fn.id];
    if (!artifact) {
      if (!allowMissing)
        throw new Error(
          `Missing build artifact for ${fn.id}; run errtraq build first`,
        );
      artifacts[fn.id] = placeholderArtifact(stack, fn.id);
      placeholders = true;
      continue;
    }
    const full = resolve(repo, artifact.path);
    if (!inside(repo, full))
      throw new Error(`Invalid artifact path for ${fn.id}`);
    let bytes: Buffer;
    try {
      const actual = await realpath(full);
      if (!inside(repo, actual) || actual !== full)
        throw new Error(
          `Artifact path for ${fn.id} must not traverse symbolic links`,
        );
      bytes = await readFile(full);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
      if (!allowMissing)
        throw new Error(
          `Build artifact missing for ${fn.id}; run errtraq build first`,
        );
      artifacts[fn.id] = placeholderArtifact(stack, fn.id);
      placeholders = true;
      continue;
    }
    if (
      createHash("sha256").update(bytes).digest("base64") !==
      artifact.contentHash
    )
      throw new Error(`Build artifact hash mismatch for ${fn.id}`);
    const config = stack.platform.config as {
      handler?: string;
      runtime?: string;
      artifactBucket?: unknown;
    };
    // A container-image bundle is copied into the image, so the ZIP upload limit does not apply.
    if (
      artifact.packaging !== "image" &&
      stack.platform.manifest.id === "aws-lambda"
    )
      validateLambdaArtifactSize(
        bytes.byteLength,
        config.artifactBucket !== undefined,
      );
    const expected =
      stack.platform.manifest.id === "cloud-run"
        ? CLOUD_RUN_ARTIFACT
        : stack.platform.manifest.id === "cloudflare"
          ? WORKERS_ARTIFACT
          : {
              handler: config.handler ?? "index.handler",
              runtime: config.runtime ?? DEFAULT_LAMBDA_RUNTIME,
            };
    if (
      artifact.handler !== expected.handler ||
      artifact.runtime !== expected.runtime
    )
      throw new Error(
        `Build artifact handler or runtime mismatch for ${fn.id}`,
      );
    artifacts[fn.id] = relative(resolve(output), full).split(sep).join("/");
  }
  if (
    (stack.platform.manifest.id === "aws-lambda" ||
      stack.platform.manifest.id === "cloud-run" ||
      stack.platform.manifest.id === "cloudflare") &&
    (stack.platform.config as { ui?: unknown }).ui
  ) {
    // Terraform finds the UI copy as `<build>/ui`, derived from the API function's artifact path.
    const api = view.functions.find((fn) => fn.http.includes("api"));
    const anchor = api && artifacts[api.id];
    if (!manifest?.ui) {
      if (!allowMissing)
        throw new Error("Missing UI build; run errtraq build first");
      // A digest no template has: the plan stops at the shell's check, as it would at the artifacts.
      buildValues["ui-shell-template-sha256"] = PLACEHOLDER_SHA256;
      placeholders = true;
    } else if (!anchor || !api) {
      throw new Error("ui needs the api role exposed over HTTP");
    } else {
      if (
        resolve(dirname(dirname(resolve(output, anchor)))) !==
        resolve(buildDirectory)
      )
        throw new Error(
          "UI build is not next to the function artifacts; run errtraq build first",
        );
      const ui =
        stack.platform.manifest.id === "cloudflare"
          ? await verifyWorkersUiAssets(buildDirectory)
          : await verifyUiAssets(buildDirectory);
      // Terraform renders the shell from the template it reads at plan time; the root pins the
      // hash verified here, so a build replaced after generate stops the plan (ui-shell.tf).
      buildValues["ui-shell-template-sha256"] = ui.assets.find(
        (asset) => asset.path === "index.html",
      )?.contentHash;
    }
  }
  const modules = await resolveModules(stack, repo, infraOptions);
  const result = generate(stack, {
    outputDirectory: resolve(output),
    modulesDirectory: modules.directory,
    moduleSource: modules.source,
    generationEnv: process.env,
    artifactPaths: artifacts,
    buildValues,
    layout: infraOptions.layout ?? "root",
  });
  if (result.kind !== "terraform") return result.reason;
  if (
    Object.values(result.files).some((content) =>
      [repo, homedir()].some((path) => containsLocalPath(content, path)),
    )
  )
    throw new Error("Generated Terraform contains an absolute repository path");
  const target = await safeDirectory(repo, output);
  const entries = await readdir(target);
  let old: string[] = [];
  let hadModules = false;
  if (entries.length) {
    if (!entries.includes(markerName))
      throw new Error(
        "Output directory is not empty and has no generator marker",
      );
    if ((await lstat(join(target, markerName))).isSymbolicLink())
      throw new Error("Refusing symbolic link generator marker");
    let marker: unknown;
    try {
      marker = JSON.parse(await readFile(join(target, markerName), "utf8"));
    } catch {
      throw new Error("Invalid generator marker");
    }
    if (
      !marker ||
      typeof marker !== "object" ||
      !("generator" in marker) ||
      marker.generator !== "errtraq" ||
      !("stack" in marker) ||
      typeof marker.stack !== "string" ||
      !("files" in marker) ||
      !Array.isArray(marker.files) ||
      !marker.files.every(
        (f: unknown) => typeof f === "string" && allowed.has(f),
      ) ||
      ("modules" in marker &&
        marker.modules !== undefined &&
        typeof marker.modules !== "boolean")
    )
      throw new Error("Invalid generator marker");
    if (marker.stack !== stack.name)
      throw new Error(`Output directory belongs to stack ${marker.stack}`);
    old = marker.files;
    hadModules = "modules" in marker && marker.modules === true;
    if (
      entries.some(
        (entry) =>
          entry !== markerName &&
          !old.includes(entry) &&
          !(hadModules && entry === vendorModuleDirectory) &&
          !terraformWorkingFile(entry),
      )
    )
      throw new Error(
        "Output directory contains files not owned by the generator",
      );
  }
  for (const file of old)
    if (!(file in result.files)) await unlink(join(target, file));
  for (const [file, content] of Object.entries(result.files)) {
    if (!allowed.has(file))
      throw new Error(`Unexpected generator file ${file}`);
    const filePath = join(target, file);
    try {
      if ((await lstat(filePath)).isSymbolicLink())
        throw new Error(`Refusing symbolic link ${file}`);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
    }
    await writeFile(filePath, content);
  }
  const modulesTarget = join(target, vendorModuleDirectory);
  if (hadModules) {
    const stat = await lstat(modulesTarget).catch(() => undefined);
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory()))
      throw new Error("Refusing to replace a non-directory modules entry");
    await rm(modulesTarget, { recursive: true, force: true });
  }
  await writeFile(
    join(target, markerName),
    `${JSON.stringify({ generator: "errtraq", stack: stack.name, files: Object.keys(result.files), ...(modules.vendored ? { modules: true } : {}) }, null, 2)}\n`,
  );
  if (modules.vendored && modules.version)
    await vendorModules(
      modules.directory,
      modulesTarget,
      modules.vendored,
      modules.version,
    );
  const displayTarget = relative(repo, target).split(sep).join("/");
  // The hint is run from where the command was, which need not be the project root.
  const fromHere = relative(process.cwd(), target).split(sep).join("/") || ".";
  const quotedTarget = `'${fromHere.replaceAll("'", "'\\''")}'`;
  const warning = placeholders
    ? "\nWarning: artifact paths are placeholders."
    : "";
  if (infraOptions.layout === "module") {
    const providers = Object.entries(stack.providers ?? {});
    const aliases = providers.filter(
      ([key, provider]) => key !== provider.source.split("/").at(-1),
    );
    // What the root would have set and the caller now owns.
    const notes = [
      ...(stack.backend
        ? ["the stack's backend is not written; your configuration's applies"]
        : []),
      ...(providers.some(
        ([, provider]) => Object.keys(provider.tags ?? {}).length,
      )
        ? [
            "provider default tags from the stack are not written; set them on the providers you pass in",
          ]
        : []),
    ];
    return `Generated a Terraform module in ${displayTarget}\nNext: call it from your configuration, e.g.\n  module "errtraq" {\n    source = "<path to ${displayTarget}>"${aliases.length ? `\n    providers = { ${aliases.map(([key, provider]) => `${provider.source.split("/").at(-1)}.${key} = <your provider>`).join(", ")} }` : ""}\n  }${notes.map((note) => `\nNote: ${note}.`).join("")}${warning}`;
  }
  return `Generated Terraform in ${displayTarget}\nNext: cd ${quotedTarget} && terraform init && terraform plan${warning}`;
}
