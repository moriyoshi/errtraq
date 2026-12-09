import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import {
  containsLocalPath,
  type ResolvedStack,
  resolveStack,
} from "@moriyoshi/errtraq-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import loaded from "../../../stacks/cloudflare.js";
import bootstrap from "../../../stacks/cloudflare-bootstrap.js";
import hyperdriveStack from "../../../stacks/cloudflare-hyperdrive.js";
import issuerStack from "../../../stacks/cloudflare-issuer.js";
import releaseStack from "../../../stacks/cloudflare-release.js";
import uiStack from "../../../stacks/cloudflare-ui.js";
import { buildStack } from "./build.js";
import { generateInfra } from "./infra.js";
import { formatValidation } from "./validation.js";

/** An unrendered UI shell: the two placeholders the deployment fills. */
const UI_SHELL =
  '<!doctype html><meta content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>';
/** The stack with its UI taken from `directory`, a stand-in for the installed package. */
function uiFrom(stack: ResolvedStack, directory: string): ResolvedStack {
  const config = stack.platform.config as { ui?: object };
  return resolveStack({
    ...Object.fromEntries(Object.entries(stack)),
    platform: {
      ...stack.platform,
      config: { ...config, ui: { ...config.ui, directory } },
    },
  } as ResolvedStack);
}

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
  it("builds a Worker that holds a Hyperdrive binding as a nodejs_compat bundle", async () => {
    const output = resolve(temp, "cf-hyperdrive");
    const manifest = await buildStack(
      hyperdriveStack,
      repo,
      output,
      resolve(repo, "stacks/cloudflare-hyperdrive.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
    ]);
    for (const id of Object.keys(manifest.artifacts)) {
      const bundle = await readFile(resolve(output, id, "index.mjs"), "utf8");
      // Node built-ins stay external for the runtime's nodejs_compat flag; `require` is made at load.
      expect(bundle, id).toMatch(/from\s*"node:module"/);
      expect(bundle, id).toContain("ERRTRAQ_STORE_HYPERDRIVE");
      expect(bundle, id).toContain("disableEval");
      expect(bundle, id).not.toContain("import.meta.url");
      expect(containsLocalPath(bundle, repo), id).toBe(false);
      // The D1 and the Node-only MySQL runtime modules are not part of it.
      expect(bundle, id).not.toContain("ERRTRAQ_MYSQL_SECRET");
    }
  }, 120000);
  it("builds the issuer Worker with the signer and the token endpoint only", async () => {
    const output = resolve(temp, "cf-issuer");
    const manifest = await buildStack(
      issuerStack,
      repo,
      output,
      resolve(repo, "stacks/cloudflare-issuer.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "issuer",
    ]);
    const bundle = await readFile(resolve(output, "issuer/index.mjs"), "utf8");
    expect(bundle).not.toMatch(/from\s*"node:/);
    expect(bundle).toContain("ERRTRAQ_ISSUER_CONFIG");
    expect(bundle).toContain("ERRTRAQ_SIGNER_JWK");
    // No D1, R2 or queue adapter: the Worker's plan holds the signer alone. (The shared Worker
    // handler module still carries the ingest and API apps; nothing builds them without adapters.)
    expect(bundle).not.toContain("ERRTRAQ_STORE_D1");
    expect(bundle).not.toContain("ERRTRAQ_BLOB_R2");
    expect(containsLocalPath(bundle, repo)).toBe(false);
    for (const id of ["api", "ingest", "consumer", "cron"]) {
      const other = await readFile(resolve(output, id, "index.mjs"), "utf8");
      // Only the issuer Worker's plan names the signer's secret binding.
      expect(other, id).not.toContain("ERRTRAQ_SIGNER_JWK");
    }
  }, 60000);
  it("builds the release Worker with createReleaseApp's inputs and the API with releaseElsewhere (R2b)", async () => {
    const output = resolve(temp, "cf-release");
    const manifest = await buildStack(
      releaseStack,
      repo,
      output,
      resolve(repo, "stacks/cloudflare-release.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "release",
    ]);
    const bundle = await readFile(resolve(output, "release/index.mjs"), "utf8");
    expect(bundle).not.toMatch(/from\s*"node:/);
    expect(bundle).toContain("ERRTRAQ_STORE_D1");
    expect(bundle).toContain("ERRTRAQ_BLOB_R2");
    expect(bundle).toMatch(/roles:\["release"\],http:\["release"\]/);
    // The plan of every Worker records that the stack deploys the role, so the API refuses writes.
    expect(bundle).toMatch(/release:(!0|true)/);
    const api = await readFile(resolve(output, "api/index.mjs"), "utf8");
    expect(api).toMatch(/release:(!0|true)/);
    expect(api).toMatch(/roles:\["api"\],http:\["api"\]/);
    expect(containsLocalPath(bundle, repo)).toBe(false);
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
  it("copies the UI for the Workers upload without precompressed variants or the runtime manifest", async () => {
    const site = resolve(temp, "ui-src/packages/ui/dist");
    await mkdir(resolve(site, "assets"), { recursive: true });
    await writeFile(resolve(site, "index.html"), UI_SHELL);
    // Large and repetitive: the build writes .br and .gz copies for the other platforms.
    await writeFile(
      resolve(site, "assets/app-1.js"),
      "export const a = 1;\n".repeat(400),
    );
    const build = resolve(temp, "cf-ui-build");
    const manifest = await buildStack(
      uiFrom(uiStack, site),
      repo,
      build,
      resolve(temp, "ui-src/stacks/cloudflare-ui.ts"),
    );
    expect(manifest.ui).toEqual({ directory: "ui", assets: 2 });
    expect((await readdir(resolve(build, "ui/site/assets"))).sort()).toEqual([
      "app-1.js",
      "app-1.js.br",
      "app-1.js.gz",
    ]);
    const files = async (directory: string) =>
      (await readdir(directory, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) =>
          resolve(entry.parentPath, entry.name).slice(directory.length + 1),
        )
        .sort();
    expect(await files(resolve(build, "ui/workers"))).toEqual([
      "assets/app-1.js",
      "index.html",
    ]);
    expect(
      await readFile(resolve(build, "ui/workers/assets/app-1.js"), "utf8"),
    ).toBe("export const a = 1;\n".repeat(400));
    // Only the API bundle is built for the UI stack's API Worker; nothing in it serves files.
    expect(
      await readFile(resolve(build, "api/index.mjs"), "utf8"),
    ).not.toContain("ERRTRAQ_UI_DIR");
    const out = resolve(temp, "cf-ui-infra");
    await generateInfra(uiStack, repo, out, build, false);
    const main = JSON.parse(
      await readFile(resolve(out, "main.tf.json"), "utf8"),
    );
    const functions = main.module.platform.functions;
    // The module finds <build>/ui/workers from the API artifact: ../cf-ui-build/api/index.mjs.
    expect(functions.api.artifact).toBe("../cf-ui-build/api/index.mjs");
    expect(functions.api.assets.run_worker_first).toEqual([
      "/",
      "/index.html",
      "/api",
      "/api/*",
      "/_errtraq/*",
    ]);
    expect(functions.ingest.assets).toBeUndefined();
    // Terraform renders the shell from the settings the stack implies (ui-shell.tf).
    expect(main.module.platform.ui_config).toEqual({ auth: "proxy" });
    expect(main.module.platform.api_cors_origins).toEqual([
      "https://ui.example.com",
    ]);
    // A changed or missing upload file is caught before Terraform is generated.
    await writeFile(resolve(build, "ui/workers/assets/app-1.js"), "tampered");
    await expect(
      generateInfra(
        uiStack,
        repo,
        resolve(temp, "cf-ui-infra-2"),
        build,
        false,
      ),
    ).rejects.toThrow(/UI Workers asset hash mismatch/);
    await rm(resolve(build, "ui/workers/assets/app-1.js"));
    await expect(
      generateInfra(
        uiStack,
        repo,
        resolve(temp, "cf-ui-infra-3"),
        build,
        false,
      ),
    ).rejects.toThrow(/do not match the UI manifest/);
  }, 90000);
  it("requires the UI build when the stack serves one", async () => {
    const build = resolve(temp, "cf-ui-missing");
    await mkdir(build, { recursive: true });
    await expect(
      generateInfra(
        uiStack,
        repo,
        resolve(temp, "cf-ui-missing-out"),
        build,
        false,
      ),
    ).rejects.toThrow(/Build manifest not found|Missing UI build/);
  }, 30000);
});
