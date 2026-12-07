import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { resolve } from "node:path";
import {
  containsLocalPath,
  type ResolvedStack,
  resolveStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import loaded from "../../../stacks/gcp-firestore.js";
import archiveStack from "../../../stacks/gcp-firestore-archive.js";
import issuerStack from "../../../stacks/gcp-firestore-issuer.js";
import uiStack from "../../../stacks/gcp-firestore-ui.js";
import webStack from "../../../stacks/gcp-firestore-web.js";
import { buildStack, cloudRunDockerfile } from "./build.js";
import { CLOUD_RUN_ARTIFACT, generateInfra } from "./infra.js";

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

vi.hoisted(() => {
  // The example stack has no default project or region; set them before it is imported.
  process.env.ERRTRAQ_GCP_PROJECT = "example-project";
  process.env.ERRTRAQ_GCP_REGION = "europe-west1";
  process.env.ERRTRAQ_GCP_OPERATOR_MEMBER = "user:operator@example.com";
  process.env.ERRTRAQ_GCP_CATALOG_IMAGE = `europe-west1-docker.pkg.dev/example-project/errtraq/lakekeeper-firestore@sha256:${"a".repeat(64)}`;
});
const repo = process.cwd();
let temp: string;
beforeAll(async () => {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(resolve(repo, ".agents-workspace/tmp"), { recursive: true });
  temp = await mkdtemp(resolve(repo, ".agents-workspace/tmp/g5-build-"));
}, 30000);
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});
const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolvePort(address.port)
          : reject(new Error("no port")),
      );
    });
  });

describe("Cloud Run build", () => {
  it("renders a non-root image that selects each bundle by command", () => {
    const dockerfile = cloudRunDockerfile({ functionIds: ["ingest", "api"] });
    expect(dockerfile).toContain("FROM node:26.13.1-bookworm-slim");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain(
      "COPY --chown=node:node ingest/index.mjs /app/ingest/index.mjs",
    );
    expect(dockerfile).toContain("EXPOSE 8080");
    expect(dockerfile).not.toMatch(/^ENTRYPOINT/m);
  });
  it("copies the UI into the image only when the stack serves one", () => {
    const plain = cloudRunDockerfile({ functionIds: ["api"] });
    expect(plain).not.toContain("/app/ui");
    const withUi = cloudRunDockerfile({ functionIds: ["api"], ui: true });
    expect(withUi).toContain("COPY --chown=node:node ui/site /app/ui");
    expect(withUi.indexOf("/app/ui")).toBeLessThan(withUi.indexOf("USER node"));
  });
  it("builds the UI copy and its manifest, and the API bundle reads the UI settings", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const site = resolve(temp, "ui-src/packages/ui/dist");
    await mkdir(resolve(site, "assets"), { recursive: true });
    await writeFile(resolve(site, "index.html"), UI_SHELL);
    await writeFile(resolve(site, "assets/app-1.js"), "export {};");
    const output = resolve(temp, "gcp-ui");
    const manifest = await buildStack(
      uiFrom(uiStack, site),
      repo,
      output,
      resolve(temp, "ui-src/stacks/gcp-firestore-ui.ts"),
    );
    expect(manifest.ui).toEqual({ directory: "ui", assets: 2 });
    const dockerfile = await readFile(resolve(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY --chown=node:node ui/site /app/ui");
    expect(
      await readFile(resolve(output, "ui/site/assets/app-1.js"), "utf8"),
    ).toBe("export {};");
    // Only the bundle of the service that exposes the API reads the UI and sign-in settings.
    expect(await readFile(resolve(output, "api/index.mjs"), "utf8")).toContain(
      "ERRTRAQ_UI_DIR",
    );
    expect(
      await readFile(resolve(output, "ingest/index.mjs"), "utf8"),
    ).not.toContain("ERRTRAQ_UI_DIR");
  }, 60000);
  it("builds the web front into the image, and its bundle serves the UI and forwards /api/0/* with IAP's assertion", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const site = resolve(temp, "web-src/packages/ui/dist");
    await mkdir(resolve(site, "assets"), { recursive: true });
    await writeFile(resolve(site, "index.html"), UI_SHELL);
    await writeFile(resolve(site, "assets/app-1.js"), "export {};");
    const output = resolve(temp, "gcp-web");
    const manifest = await buildStack(
      uiFrom(webStack, site),
      repo,
      output,
      resolve(temp, "web-src/stacks/gcp-firestore-web.ts"),
    );
    expect(manifest.artifacts.web).toMatchObject({ packaging: "image" });
    const dockerfile = await readFile(resolve(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      "COPY --chown=node:node web/index.mjs /app/web/index.mjs",
    );
    expect(dockerfile).toContain("COPY --chown=node:node ui/site /app/ui");
    const bundle = await readFile(resolve(output, "web/index.mjs"), "utf8");
    // The front constructs no adapter: no store, queue or credential code is bundled.
    expect(bundle).not.toContain("firestore.googleapis.com");
    expect(bundle).not.toContain("constructDeployedPlan");
    expect(containsLocalPath(bundle, repo)).toBe(false);

    // A stand-in API service that echoes what it receives.
    const seen: { url?: string; assertion?: string } = {};
    const api = createHttpServer((request, response) => {
      seen.url = request.url;
      seen.assertion = String(request.headers["x-goog-iap-jwt-assertion"]);
      response.setHeader("content-type", "application/json");
      response.end('[{"slug":"errtraq"}]');
    });
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    const apiAddress = api.address();
    const port = await freePort();
    const child = spawn(process.execPath, [resolve(output, "web/index.mjs")], {
      env: {
        PORT: String(port),
        ERRTRAQ_HOST: "127.0.0.1",
        ERRTRAQ_UI_DIR: resolve(output, "ui/site"),
        // As Terraform renders it (ui-shell.tf); the front sends it as it is.
        ERRTRAQ_UI_SHELL: "<!doctype html><title>web</title>",
        ERRTRAQ_WEB_API_URL: `http://127.0.0.1:${typeof apiAddress === "object" && apiAddress ? apiAddress.port : 0}`,
        PATH: process.env.PATH ?? "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      let health = 0;
      for (let attempt = 0; attempt < 50 && !health; attempt++) {
        try {
          health = (await fetch(`http://127.0.0.1:${port}/_errtraq/health`))
            .status;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(health).toBe(200);
      const page = await fetch(
        `http://127.0.0.1:${port}/organizations/errtraq/issues/`,
        { headers: { accept: "text/html" } },
      );
      expect(await page.text()).toContain("<title>web</title>");
      const listed = await fetch(
        `http://127.0.0.1:${port}/api/0/organizations/?cursor=0:100:0`,
        { headers: { "x-goog-iap-jwt-assertion": "signed-by-iap" } },
      );
      expect(await listed.json()).toEqual([{ slug: "errtraq" }]);
      expect(seen).toEqual({
        url: "/api/0/organizations/?cursor=0:100:0",
        assertion: "signed-by-iap",
      });
    } finally {
      child.kill("SIGTERM");
      api.close();
    }
  }, 60000);
  it("builds the archive service on the native engine: no DuckDB, the catalog and bucket code in the archive and api bundles only", async () => {
    const output = resolve(temp, "gcp-archive");
    const manifest = await buildStack(
      archiveStack,
      repo,
      output,
      resolve(repo, "stacks/gcp-firestore-archive.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "archive",
      "consumer",
      "cron",
      "ingest",
      "record",
    ]);
    // One image for every service: the native engine needs no extension image or native binding.
    expect(manifest.archiveDockerfile).toBeUndefined();
    const dockerfile = await readFile(resolve(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("/app/archive/index.mjs");
    expect(dockerfile).not.toContain("duckdb");
    const archive = await readFile(
      resolve(output, "archive/index.mjs"),
      "utf8",
    );
    expect(containsLocalPath(archive, repo)).toBe(false);
    expect(archive).not.toContain("@duckdb");
    // The warehouse bootstrap, the bucket store and the ID token binding are in the archive service.
    expect(archive).toContain("/management/v1/warehouse");
    expect(archive).toContain("devstorage.read_write");
    expect(archive).toContain("ERRTRAQ_ARCHIVE_KEY_PREFIX");
    expect(archive).toContain("/_errtraq/cron/");
    for (const id of ["ingest", "consumer", "record", "cron"]) {
      const other = await readFile(resolve(output, id, "index.mjs"), "utf8");
      expect(other, id).not.toContain("/management/v1/warehouse");
      expect(other, id).not.toContain("ERRTRAQ_ARCHIVE_KEY_PREFIX");
    }
  }, 60000);
  it("passes stackArchive from the deployed plan to every Cloud Run handler entry", async () => {
    const passes = /stackArchive:\s*(\w+)\.archive\s*===\s*(?:true|!0)/;
    const archiveLiteral = /"?\barchive"?:\s*(?:true|!0)\b/;
    for (const [name, stack, file, archive] of [
      ["gcp-stack-archive-on", archiveStack, "gcp-firestore-archive.ts", true],
      ["gcp-stack-archive-off", loaded, "gcp-firestore.ts", false],
    ] as const) {
      const output = resolve(temp, name);
      const manifest = await buildStack(
        stack,
        repo,
        output,
        resolve(repo, "stacks", file),
      );
      let checked = 0;
      for (const id of Object.keys(manifest.artifacts)) {
        const bundle = await readFile(resolve(output, id, "index.mjs"), "utf8");
        const match = passes.exec(bundle);
        expect(match, `${name}/${id} passes stackArchive`).not.toBeNull();
        // The expression reads the bundled plan, whose `archive` is true only for an archive stack.
        const plan = new RegExp(`\\b${match?.[1]} = \\{`).exec(bundle);
        expect(plan, `${name}/${id} defines the plan`).not.toBeNull();
        const planText = bundle.slice(
          plan?.index ?? 0,
          (plan?.index ?? 0) + 4000,
        );
        expect(
          archiveLiteral.test(planText),
          `${name}/${id} plan.archive`,
        ).toBe(archive);
        checked += 1;
      }
      expect(checked).toBeGreaterThan(0);
    }
  }, 120000);
  it("builds the issuer service with the Cloud KMS signer and the token endpoint only", async () => {
    const output = resolve(temp, "gcp-issuer");
    const manifest = await buildStack(
      issuerStack,
      repo,
      output,
      resolve(repo, "stacks/gcp-firestore-issuer.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "issuer",
    ]);
    const bundle = await readFile(resolve(output, "issuer/index.mjs"), "utf8");
    expect(containsLocalPath(bundle, repo)).toBe(false);
    expect(bundle).toContain("ERRTRAQ_ISSUER_CONFIG");
    expect(bundle).toContain("client-assertion-type:jwt-bearer");
    expect(bundle).toContain("cloudkms.googleapis.com");
    // No ingest or API app and no Firestore code.
    expect(bundle).not.toContain("x-sentry-auth");
    expect(bundle).not.toContain("firestore.googleapis.com");
    for (const id of ["api", "ingest", "consumer", "cron"]) {
      const other = await readFile(resolve(output, id, "index.mjs"), "utf8");
      expect(other, id).not.toContain("cloudkms.googleapis.com");
      // The issuer app (its assertion check) is bundled into the issuer service alone.
      expect(other, id).not.toContain("client-assertion-type:jwt-bearer");
    }
    const dockerfile = await readFile(resolve(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("/app/issuer/index.mjs");
  }, 60000);
  it("builds one bundle per function plus the Dockerfile, with no local paths", async () => {
    const output = resolve(temp, "gcp");
    const manifest = await buildStack(
      loaded,
      repo,
      output,
      resolve(repo, "stacks/gcp-firestore.ts"),
    );
    expect(manifest.platform).toBe("cloud-run");
    expect(manifest.dockerfile).toBe("Dockerfile");
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "record",
    ]);
    for (const artifact of Object.values(manifest.artifacts))
      expect(artifact).toMatchObject({
        ...CLOUD_RUN_ARTIFACT,
        packaging: "image",
      });
    const dockerfile = await readFile(resolve(output, "Dockerfile"), "utf8");
    for (const id of Object.keys(manifest.artifacts))
      expect(dockerfile).toContain(`/app/${id}/index.mjs`);
    const bundle = await readFile(
      resolve(output, "consumer/index.mjs"),
      "utf8",
    );
    expect(containsLocalPath(bundle, repo)).toBe(false);
    // The consumer bundle verifies Pub/Sub tokens and never reads a key file.
    expect(bundle).toContain("ERRTRAQ_PUSH_SERVICE_ACCOUNT");
    expect(bundle).toContain("ERRTRAQ_HOST");
    expect(bundle).not.toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(bundle).toContain("ERRTRAQ_LOG_LEVEL");
    expect(bundle).toContain("createCloudRunLogger");
    // The platform's grant user list reaches the store through the host bindings (G8 run 2).
    expect(bundle).toMatch(
      /gcpHostBindings\(\s*auth,\s*\(request\)\s*=>\s*verifyPush\(request\.headers\),\s*process\.env\s*\)/,
    );
    // The infra generator accepts the recorded artifacts (hash, handler, runtime) without
    // placeholders. `pnpm infra:validate` runs `terraform validate` on the generated google roots.
    const summary = await generateInfra(
      loaded,
      repo,
      resolve(temp, "infra"),
      output,
      false,
    );
    expect(summary).toContain("Generated Terraform");
    expect(summary).not.toContain("placeholders");
  }, 60000);
  it("starts on PORT and stays up when the deployment bindings are missing", async () => {
    const output = resolve(temp, "gcp");
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [resolve(output, "ingest/index.mjs")],
      {
        env: {
          PORT: String(port),
          ERRTRAQ_HOST: "127.0.0.1",
          PATH: process.env.PATH ?? "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let logs = "";
    child.stdout.on("data", (chunk) => {
      logs += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      logs += String(chunk);
    });
    try {
      let status = 0;
      for (let attempt = 0; attempt < 50 && !status; attempt++) {
        try {
          status = (await fetch(`http://127.0.0.1:${port}/_errtraq/health`))
            .status;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      // Initialization fails (no bindings), which the server reports as 503 instead of crashing.
      expect(status).toBe(503);
      expect(child.exitCode).toBeNull();
      expect(logs).not.toContain("GOOGLE_APPLICATION_CREDENTIALS");
    } finally {
      child.kill("SIGTERM");
    }
  }, 30000);
  it("bundles mysql2 for Cloud Run and the server stays up (CommonJS driver loads)", async () => {
    // mysql2 is CommonJS and requires Node builtins; the createRequire banner must make the
    // bundle load, which a server that answers /_errtraq/health proves.
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(loaded)),
      variables: {
        ...loaded.variables,
        MYSQL_URL_SECRET: { type: "string", sensitive: false },
      },
      store: mysql(variable("MYSQL_URL_SECRET")),
    });
    const output = resolve(temp, "gcp-mysql");
    await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/gcp-firestore.ts"),
    );
    const bundle = resolve(output, "ingest/index.mjs");
    expect(await readFile(bundle, "utf8")).toContain("mysql2");
    const port = await freePort();
    const child = spawn(process.execPath, [bundle], {
      env: {
        PORT: String(port),
        ERRTRAQ_HOST: "127.0.0.1",
        PATH: process.env.PATH ?? "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    child.stdout.on("data", (chunk) => {
      logs += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      logs += String(chunk);
    });
    try {
      let status = 0;
      for (let attempt = 0; attempt < 50 && !status; attempt++) {
        try {
          status = (await fetch(`http://127.0.0.1:${port}/_errtraq/health`))
            .status;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(status).toBe(503);
      expect(child.exitCode).toBeNull();
      expect(logs).not.toContain("Dynamic require");
    } finally {
      child.kill("SIGTERM");
    }
  }, 60000);
  it("rejects an invalid bind host in the generated Cloud Run entry", async () => {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [resolve(temp, "gcp/ingest/index.mjs")],
      {
        env: {
          PORT: String(port),
          ERRTRAQ_HOST: "http://localhost",
          PATH: process.env.PATH ?? "",
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let errorText = "";
    child.stderr.on("data", (chunk) => {
      errorText += String(chunk);
    });
    try {
      const code = await Promise.race([
        new Promise<number | null>((done) => child.once("exit", done)),
        new Promise<null>((done) => setTimeout(() => done(null), 5000)),
      ]);
      expect(code).not.toBeNull();
      expect(code).not.toBe(0);
      expect(errorText).toContain("Invalid ERRTRAQ_HOST");
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
    }
  }, 10000);
});
