import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bundles the KV probe for a run: `<out>/lambda/index.mjs` (handler `index.handler`, zip it for
 * Lambda) and `<out>/job/index.mjs` with a Dockerfile for a Cloud Run job. The output directory
 * must be under `.agents-workspace/tmp` (git-ignored). esbuild comes from the CLI package, which
 * bundles the functions the same way.
 *
 *   node scripts/kv-verify/bundle.mjs .agents-workspace/tmp/kv-run/probe
 */
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const out = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !out.startsWith(join(repo, ".agents-workspace", "tmp")))
  throw new Error("Give an output directory under .agents-workspace/tmp");
const { build } = await import(
  createRequire(join(repo, "packages/cli/package.json")).resolve("esbuild")
);
await rm(out, { recursive: true, force: true });
for (const [name, entry] of [
  ["lambda", "lambda.mjs"],
  ["job", "job.mjs"],
]) {
  await mkdir(join(out, name), { recursive: true });
  await build({
    entryPoints: [join(here, entry)],
    outfile: join(out, name, "index.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    conditions: ["development"],
    // node-redis and its dependencies are CommonJS and call require() for Node builtins.
    banner: {
      js: 'import{createRequire as __probeCreateRequire}from"node:module";const require=__probeCreateRequire(import.meta.url);',
    },
    logLevel: "warning",
  });
}
await writeFile(
  join(out, "job", "Dockerfile"),
  [
    "# Pin the base image by digest before the run (docker buildx imagetools inspect node:22-slim).",
    "ARG NODE_IMAGE=node:22-slim",
    "FROM $NODE_IMAGE",
    "WORKDIR /probe",
    "COPY index.mjs .",
    "USER node",
    'ENTRYPOINT ["node", "index.mjs"]',
    "",
  ].join("\n"),
);
console.log(`bundled into ${out}`);
