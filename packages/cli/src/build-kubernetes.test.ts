import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type ResolvedStack, resolveStack } from "@moriyoshi/errtraq-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import stack from "../../../stacks/kubernetes.js";
import archiveStack from "../../../stacks/kubernetes-archive.js";
import { buildStack } from "./build.js";
import { cliVersion, generateInfra } from "./infra.js";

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
  temp = await mkdtemp(resolve(repo, ".agents-workspace/tmp/k8s-build-"));
}, 30000);
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

describe("Kubernetes build", () => {
  it("bundles every function into one image and writes a Dockerfile naming each", async () => {
    const site = resolve(temp, "src/packages/ui/dist");
    await mkdir(resolve(site, "assets"), { recursive: true });
    await writeFile(resolve(site, "index.html"), UI_SHELL);
    await writeFile(resolve(site, "assets/app-1.js"), "export {};");
    const output = resolve(temp, "out");
    const manifest = await buildStack(
      uiFrom(stack, site),
      repo,
      output,
      resolve(temp, "src/stacks/kubernetes.ts"),
    );
    const ids = Object.keys(manifest.artifacts).sort();
    expect(ids).toEqual(
      ["api", "bootstrap", "consumer", "cron", "ingest", "notifier"].sort(),
    );
    expect(manifest.dockerfile).toBe("Dockerfile");
    expect(manifest.ui).toEqual({ directory: "ui", assets: 2 });
    for (const id of ids) {
      expect(manifest.artifacts[id]?.packaging).toBe("image");
      expect(manifest.artifacts[id]?.runtime).toBe("node26");
    }
    const dockerfile = await readFile(resolve(output, "Dockerfile"), "utf8");
    for (const id of ids)
      expect(dockerfile).toContain(
        `COPY --chown=node:node ${id}/index.mjs /app/${id}/index.mjs`,
      );
    expect(dockerfile).toContain("COPY --chown=node:node ui/site /app/ui");
    expect(dockerfile).toContain("USER node");
    // The bundle carries the selected adapters and no other platform's handler.
    const api = await readFile(resolve(output, "api/index.mjs"), "utf8");
    expect(api).toContain("ERRTRAQ_UI_DIR");
    expect(api).not.toContain("errtraq-platform-cloud-run");
    expect(api).not.toContain("@aws-sdk/client-sqs");
    // The selected queue's runtime (NATS JetStream) is in every workload that builds the adapters.
    expect(api).toContain("Errtraq-Topic");
    const consumer = await readFile(
      resolve(output, "consumer/index.mjs"),
      "utf8",
    );
    expect(consumer).toContain("Errtraq-Topic");
    // The README installs the published chart at this CLI's version and says where the DSN is.
    await generateInfra(stack, repo, resolve(temp, "release"), output, false, {
      imageDigest: `sha256:${"a".repeat(64)}`,
    });
    const readme = await readFile(resolve(temp, "release/README.md"), "utf8");
    expect(readme).toContain(
      `oci://ghcr.io/moriyoshi/charts/errtraq --version ${await cliVersion()} `,
    );
    expect(readme).not.toContain("<registry>");
    expect(readme).toContain("GET /api/0/projects/default/default/keys/");
  }, 120000);

  it("builds the archive and the API into an image of their own with DuckDB and baked extensions (K-D6)", async () => {
    const output = resolve(temp, "out-archive");
    const manifest = await buildStack(
      archiveStack,
      repo,
      output,
      resolve(temp, "src/stacks/kubernetes-archive.ts"),
    );
    expect(manifest.dockerfile).toBe("Dockerfile");
    expect(manifest.archiveDockerfile).toBe("Dockerfile.archive");
    const base = await readFile(resolve(output, "Dockerfile"), "utf8");
    const archive = await readFile(
      resolve(output, "Dockerfile.archive"),
      "utf8",
    );
    for (const id of ["ingest", "consumer", "cron", "bootstrap"])
      expect(base).toContain(`${id}/index.mjs`);
    for (const id of ["archive", "api"]) {
      expect(base).not.toContain(`${id}/index.mjs`);
      expect(archive).toContain(
        `COPY --chown=node:node ${id}/index.mjs /app/${id}/index.mjs`,
      );
    }
    // The small image carries neither the engine nor the extensions; the archive one both.
    expect(base).not.toMatch(/duckdb/i);
    expect(archive).toContain("@duckdb/node-api@");
    expect(archive).toContain("duckdb-extensions.mjs install");
    expect(archive).toContain("duckdb-extensions.mjs load");
    expect(archive).toContain("/opt/errtraq/duckdb-extensions");
    expect(archive).toContain("USER node");
    expect(
      await readFile(resolve(output, "duckdb-extensions.mjs"), "utf8"),
    ).toContain("autoinstall_known_extensions");
    // The native binding is external to every bundle; only the two engine workloads import the engine.
    for (const id of ["archive", "api"]) {
      const text = await readFile(resolve(output, `${id}/index.mjs`), "utf8");
      expect(text).toContain("DuckDBInstance");
      expect(text).toContain("@duckdb/node-api");
    }
    for (const id of ["ingest", "consumer", "cron", "bootstrap"]) {
      const text = await readFile(resolve(output, `${id}/index.mjs`), "utf8");
      expect(text).not.toContain("DuckDBInstance");
      expect(text).not.toContain("@duckdb/node-api");
    }
  }, 120000);
});
