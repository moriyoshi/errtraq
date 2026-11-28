import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { containsLocalPath } from "@moriyoshi/errtraq-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import loaded from "../../../stacks/cloudflare.js";
import bootstrap from "../../../stacks/cloudflare-bootstrap.js";
import { buildStack } from "./build.js";
import { generateInfra } from "./infra.js";
import { formatValidation } from "./validation.js";

const repo = process.cwd();
let temp: string;
beforeAll(async () => {
  await mkdir(resolve(repo, ".agents-workspace/tmp"), { recursive: true });
  temp = await mkdtemp(resolve(repo, ".agents-workspace/tmp/m6g-build-"));
}, 30000);
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

describe("Cloudflare build", () => {
  it("reports that a binding delivers whole-resource access", () => {
    const report = formatValidation(loaded);
    expect(report).toContain("Selection platform: cloudflare");
    expect(report.match(/Whole-resource access/g)).toHaveLength(4);
    expect(report).toContain("ERRTRAQ_STORE_D1");
    // Names only: no binding value (a database id, a bucket name) is rendered.
    expect(report).not.toMatch(/database_id|bucket_name/);
  });
  it("builds one ES module per Worker, with no Node entry points or local paths", async () => {
    const output = resolve(temp, "cf");
    const manifest = await buildStack(
      bootstrap,
      repo,
      output,
      resolve(repo, "stacks/cloudflare-bootstrap.ts"),
    );
    expect(manifest.platform).toBe("cloudflare");
    expect(manifest.dockerfile).toBeUndefined();
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "bootstrap",
      "consumer",
      "cron",
      "ingest",
    ]);
    for (const [id, artifact] of Object.entries(manifest.artifacts)) {
      expect(artifact).toMatchObject({
        handler: "index.mjs",
        runtime: "workerd",
      });
      expect(artifact.packaging).toBeUndefined();
      const bundle = await readFile(resolve(output, id, "index.mjs"), "utf8");
      // Workers run no Node builtins and no CommonJS shim: the bundle is a plain ES module.
      expect(bundle).not.toMatch(/from\s*"node:/);
      expect(bundle).not.toContain("createRequire");
      expect(bundle).toMatch(/export\s*\{[^}]*as default/);
      expect(containsLocalPath(bundle, repo)).toBe(false);
    }
    // Only the bootstrap Worker carries the bootstrap routes; the others carry no token handling.
    expect(
      await readFile(resolve(output, "bootstrap/index.mjs"), "utf8"),
    ).toContain("ERRTRAQ_BOOTSTRAP_TOKEN");
    expect(await readdir(output)).not.toContain("bundle.zip");
  }, 60000);
  it("generates Terraform that uploads each bundle by its relative path", async () => {
    const build = resolve(temp, "cf-infra-build");
    const out = resolve(temp, "cf-infra");
    await buildStack(
      loaded,
      repo,
      build,
      resolve(repo, "stacks/cloudflare.ts"),
    );
    const message = await generateInfra(loaded, repo, out, build, false);
    expect(message).toContain("Generated Terraform");
    const main = JSON.parse(
      await readFile(resolve(out, "main.tf.json"), "utf8"),
    );
    const functions = main.module.platform.functions;
    expect(Object.keys(functions).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
    ]);
    // Relative to the generated root, where Terraform runs.
    for (const [id, fn] of Object.entries<{ artifact: string }>(functions))
      expect(fn.artifact).toBe(`../cf-infra-build/${id}/index.mjs`);
  }, 60000);
  it("rejects a build whose artifact does not match the platform", async () => {
    const build = resolve(temp, "cf-tamper");
    const { writeFile } = await import("node:fs/promises");
    await buildStack(
      loaded,
      repo,
      build,
      resolve(repo, "stacks/cloudflare.ts"),
    );
    const path = resolve(build, "ingest/index.mjs");
    await writeFile(path, `${await readFile(path, "utf8")}\n// tampered\n`);
    await expect(
      generateInfra(loaded, repo, resolve(temp, "cf-tamper-out"), build, false),
    ).rejects.toThrow("Build artifact hash mismatch for ingest");
  }, 60000);
});
