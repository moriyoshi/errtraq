import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  constructDeployedStack,
  containsLocalPath,
  deployedPlan,
  deriveDeployment,
  resolveStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";
import {
  createFakeAwsKms,
  MemoryActiveStore,
  MemoryKV,
} from "@moriyoshi/errtraq-testing";
import { unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import shared from "../../../stacks/aws-dynamodb.js";
import albStack from "../../../stacks/aws-dynamodb-alb-ui.js";
import archiveStack from "../../../stacks/aws-dynamodb-archive.js";
import bootstrapStack from "../../../stacks/aws-dynamodb-bootstrap.js";
import issuerStack from "../../../stacks/aws-dynamodb-issuer.js";
import perTopic from "../../../stacks/aws-dynamodb-per-topic.js";
import releaseStack from "../../../stacks/aws-dynamodb-release.js";
import local from "../../../stacks/local.js";
import localArchive from "../../../stacks/local-archive.js";
import localNats from "../../../stacks/local-nats.js";
import {
  buildStack,
  DUCKDB_NODE_API_VERSION,
  extensionScript,
  lambdaDockerfile,
} from "./build.js";
import { generateInfra, validateLambdaArtifactSize } from "./infra.js";
import { resolveRuntimeValue } from "./runtime.js";
import { formatValidation } from "./validation.js";

const repo = process.cwd();
/** An unrendered UI shell: the two placeholders the deployment fills. */
const UI_SHELL =
  '<!doctype html><meta content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>';
let temp: string;
async function assertNoLocalPaths(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await assertNoLocalPaths(path);
    else {
      const bytes = await readFile(path);
      for (const localPath of [repo, homedir()])
        expect(containsLocalPath(bytes.toString("utf8"), localPath)).toBe(
          false,
        );
      if (entry.name.endsWith(".zip"))
        for (const contents of Object.values(unzipSync(bytes)))
          for (const localPath of [repo, homedir()])
            expect(
              containsLocalPath(
                Buffer.from(contents).toString("utf8"),
                localPath,
              ),
            ).toBe(false);
    }
  }
}
beforeAll(async () => {
  await import("node:fs/promises").then((fs) =>
    fs.mkdir(resolve(repo, ".agents-workspace/tmp"), { recursive: true }),
  );
  temp = await mkdtemp(resolve(repo, ".agents-workspace/tmp/m2c-test-"));
}, 30000);
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});
describe("built stacks", () => {
  it("generated Lambda entry retries a failed cold start and shares concurrent initialization", async () => {
    const moduleFile = join(temp, "fake-runtime.ts");
    await writeFile(
      moduleFile,
      `export async function create(){ const state=globalThis.__m2dInit; state.calls++; if(state.fail){state.fail=false; throw new Error("temporary construction failure");} await new Promise(resolve=>setTimeout(resolve,10)); return { list: async () => ({ items: [], nextCursor: null }) }; }`,
    );
    const specifier = `./${relative(repo, moduleFile).split("\\").join("/")}`;
    const raw = Object.fromEntries(Object.entries(shared));
    const stack = resolveStack({
      ...raw,
      blob: { ...shared.blob, runtimeModule: specifier },
      queue: { ...shared.queue, runtimeModule: specifier },
    });
    const output = join(temp, "cold-start");
    await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb.ts"),
    );
    const fn = deriveDeployment(stack).functions.find(
      (item) => item.id === "cron",
    );
    if (!fn) throw new Error("missing cron function");
    for (const binding of fn.envBindings)
      vi.stubEnv(binding.binding.name, "configured");
    // The cron role holds store access (bundle-cleanup), so its DynamoDB adapter is built too.
    vi.stubEnv("AWS_REGION", "us-east-1");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const state = { calls: 0, fail: true };
      Object.assign(globalThis, { __m2dInit: state });
      const url = pathToFileURL(join(output, "cron/index.mjs")).href;
      const entry = await import(`${url}?retry`);
      await expect(entry.handler({ job: "staged-recovery" })).rejects.toThrow(
        "temporary construction failure",
      );
      await expect(
        entry.handler({ job: "staged-recovery" }),
      ).resolves.toBeUndefined();
      expect(state.calls).toBe(3);
      state.calls = 0;
      const concurrent = await import(`${url}?concurrent`);
      await Promise.all(
        Array.from({ length: 5 }, () =>
          concurrent.handler({ job: "staged-recovery" }),
        ),
      );
      expect(state.calls).toBe(2);
    } finally {
      warnings.mockRestore();
      vi.unstubAllEnvs();
      Reflect.deleteProperty(globalThis, "__m2dInit");
    }
  }, 30000);
  it("builds the bootstrap role as its own function that bootstraps through the generated entry", async () => {
    const storeFile = join(temp, "fake-bootstrap-store.ts");
    const kvFile = join(temp, "fake-bootstrap-kv.ts");
    await writeFile(
      storeFile,
      "export async function create(){ return globalThis.__bootstrapFake.store; }",
    );
    await writeFile(
      kvFile,
      "export async function create(){ return globalThis.__bootstrapFake.kv; }",
    );
    const spec = (file: string) =>
      `./${relative(repo, file).split("\\").join("/")}`;
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(bootstrapStack)),
      store: { ...bootstrapStack.store, runtimeModule: spec(storeFile) },
      kv: { ...bootstrapStack.kv, runtimeModule: spec(kvFile) },
    });
    const output = join(temp, "bootstrap-role");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb-bootstrap.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "bootstrap",
      "consumer",
      "cron",
      "ingest",
    ]);
    const bundle = await readFile(
      join(output, "bootstrap", "index.mjs"),
      "utf8",
    );
    expect(bundle).toContain("ERRTRAQ_BOOTSTRAP_SECRET_NAME");
    // No HTTP app and no other function's secret name handling.
    expect(bundle).not.toContain("x-sentry-auth");
    expect(
      await readFile(join(output, "ingest", "index.mjs"), "utf8"),
    ).not.toContain("ERRTRAQ_BOOTSTRAP_SECRET_NAME");
    const fn = deriveDeployment(stack).functions.find(
      (item) => item.id === "bootstrap",
    );
    if (!fn) throw new Error("missing bootstrap function");
    for (const binding of fn.envBindings)
      vi.stubEnv(binding.binding.name, "configured");
    vi.stubEnv("ERRTRAQ_BOOTSTRAP_SECRET_NAME", "errtraq/bootstrap/test");
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    const secrets = new Map<string, { ARN: string; value: string }>();
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      const action = new Headers(init?.headers).get("x-amz-target") ?? "";
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push(`${action} ${body.Name ?? body.SecretId ?? ""}`);
      if (action.endsWith("CreateSecret")) {
        if (secrets.has(body.Name))
          return Response.json(
            { __type: "ResourceExistsException" },
            { status: 400 },
          );
        const ARN = `arn:aws:secretsmanager:us-east-1:123456789012:secret:${body.Name}-ABC123`;
        secrets.set(body.Name, { ARN, value: body.SecretString });
        return Response.json({ ARN });
      }
      const found = [...secrets.entries()].find(
        ([name, item]) => name === body.SecretId || item.ARN === body.SecretId,
      )?.[1];
      if (!found)
        return Response.json(
          { __type: "ResourceNotFoundException" },
          { status: 400 },
        );
      return action.endsWith("DescribeSecret")
        ? Response.json({ ARN: found.ARN })
        : Response.json({ SecretString: found.value });
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const failures = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      Object.assign(globalThis, {
        __bootstrapFake: { store: new MemoryActiveStore(), kv: new MemoryKV() },
      });
      const url = pathToFileURL(join(output, "bootstrap/index.mjs")).href;
      const entry = await import(`${url}?bootstrap`);
      const request = {
        version: 1,
        orgSlug: "org",
        projectSlug: "project",
        ingestUrl: "https://ingest.example/",
      };
      const first = await entry.handler(request);
      expect(first).toMatchObject({
        ok: true,
        org: { created: true },
        secret: { created: true },
      });
      const second = await entry.handler(request);
      expect(second).toMatchObject({
        ok: true,
        org: { created: false },
        secret: { created: false },
      });
      // The request cannot redirect the secret, and nothing secret is returned or logged.
      expect(
        await entry.handler({ ...request, secretName: "other/secret" }),
      ).toMatchObject({ ok: false, error: { code: "InvalidRequest" } });
      const saved = secrets.get("errtraq/bootstrap/test")?.value ?? "";
      expect(JSON.parse(saved)).not.toHaveProperty("token");
      const dsn = (JSON.parse(saved) as { dsn: string }).dsn;
      expect(
        requests.every(
          (item) =>
            item.endsWith("errtraq/bootstrap/test") || item.includes("arn:"),
        ),
      ).toBe(true);
      const visible = JSON.stringify([
        first,
        second,
        info.mock.calls,
        failures.mock.calls,
      ]);
      expect(visible).not.toContain(dsn);
      expect(visible).not.toContain("AKIDEXAMPLE");
    } finally {
      info.mockRestore();
      failures.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      Reflect.deleteProperty(globalThis, "__bootstrapFake");
    }
  }, 60000);
  it("builds the issuer role as its own function that signs through KMS and holds no store code", async () => {
    const stack = resolveStack(issuerStack);
    const output = join(temp, "issuer-role");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb-issuer.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "issuer",
    ]);
    const bundle = await readFile(join(output, "issuer", "index.mjs"), "utf8");
    // The token endpoint and the KMS signer, and none of the API, the ingest app or a store adapter.
    expect(bundle).toContain("ERRTRAQ_ISSUER_CONFIG");
    expect(bundle).toContain("TrentService");
    expect(bundle).not.toContain("x-sentry-auth");
    expect(bundle).not.toContain("DynamoDB_20120810");
    expect(bundle).not.toContain("ERRTRAQ_STORE_TABLE");
    // No other function carries the signer or the issuer app.
    for (const id of ["api", "ingest", "consumer", "cron"]) {
      const other = await readFile(join(output, id, "index.mjs"), "utf8");
      expect(other, id).not.toContain("TrentService");
      expect(other, id).not.toContain("ERRTRAQ_ISSUER_CONFIG");
    }
    const arn =
      "arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
    const kms = await createFakeAwsKms({ keyArn: arn });
    vi.stubEnv("ERRTRAQ_SIGNER_KEY_ID", arn);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    vi.stubEnv(
      "ERRTRAQ_ISSUER_CONFIG",
      JSON.stringify({
        issuer: "errtraq:aws-dynamodb-issuer",
        audience: "errtraq",
        apiMaxLifetimeSec: 86400,
        tokenIssuer: {
          publicUrl: "https://tokens.example.test",
          clients: [
            {
              id: "ci-uploader",
              org: "default",
              scopes: ["event:write"],
              auth: {
                method: "private_key_jwt",
                jwks: {
                  keys: [
                    {
                      kty: "EC",
                      crv: "P-256",
                      x: "BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w",
                      y: "HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8",
                    },
                  ],
                },
              },
            },
          ],
        },
      }),
    );
    vi.stubGlobal("fetch", kms.fetch);
    try {
      const url = pathToFileURL(join(output, "issuer/index.mjs")).href;
      const entry = await import(`${url}?issuer`);
      const response = await entry.handler({
        version: "2.0",
        routeKey: "$default",
        rawPath: "/.well-known/jwks.json",
        rawQueryString: "",
        headers: { host: "urlid.lambda-url.us-west-2.on.aws" },
        requestContext: {
          http: {
            method: "GET",
            path: "/.well-known/jwks.json",
            protocol: "HTTP/1.1",
            sourceIp: "203.0.113.10",
            userAgent: "test",
          },
        },
        isBase64Encoded: false,
      });
      expect(response.statusCode).toBe(200);
      const jwks = JSON.parse(response.body) as { keys: { kid: string }[] };
      // The key set is the KMS key's public half; the function asked KMS for it and nothing else.
      expect(jwks.keys).toHaveLength(1);
      expect(
        kms.requests.map((request) => request.headers.get("x-amz-target")),
      ).toEqual(["TrentService.GetPublicKey"]);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  }, 60000);
  it("builds the release role as its own function with the store and blob adapters (R2b)", async () => {
    const stack = resolveStack(releaseStack);
    const output = join(temp, "release-role");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb-release.ts"),
    );
    expect(Object.keys(manifest.artifacts).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "release",
    ]);
    const bundle = await readFile(join(output, "release", "index.mjs"), "utf8");
    // The generated entry reads the release origin and the sign-in settings; the store is the
    // function's own DynamoDB table, and nothing signs.
    expect(bundle).toContain("ERRTRAQ_RELEASE_URL");
    expect(bundle).toContain("ERRTRAQ_AUTH_CONFIG");
    expect(bundle).toContain("ERRTRAQ_STORE_TABLE");
    expect(bundle).toContain("ERRTRAQ_BLOB_BUCKET");
    expect(bundle).not.toContain("TrentService");
    expect(bundle).not.toContain("ERRTRAQ_ISSUER_CONFIG");
    // The API function refuses release writes even before its release URL is configured.
    const api = await readFile(join(output, "api", "index.mjs"), "utf8");
    expect(api).toMatch(/releaseElsewhere:\w+\.release===!0/);
    expect(api).toMatch(/releaseUnavailable:\w+\.release!==!0/);
  }, 60000);
  it("loads Postgres Lambda bundles whose CommonJS driver requires Node builtins", async () => {
    // pg is CommonJS and calls require("events"); without the createRequire banner every
    // Postgres function failed at init on Lambda (third real AWS run).
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(bootstrapStack)),
      store: postgres({
        mode: "iam",
        host: "db.example.rds.amazonaws.com",
        database: "errtraq",
        user: "app_user",
        region: "us-east-1",
        resourceId: "db-ABC123",
      }),
    });
    const output = join(temp, "postgres-lambda");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb-bootstrap.ts"),
    );
    for (const id of Object.keys(manifest.artifacts)) {
      // A plain Node process, as on Lambda: vitest's module runner supplies require() and
      // would hide the failure.
      const url = pathToFileURL(join(output, id, "index.mjs")).href;
      const loaded = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const m=await import(${JSON.stringify(url)});console.log(typeof m.handler);`,
        ],
        { encoding: "utf8" },
      );
      expect(loaded.stderr).toBe("");
      expect(loaded.stdout.trim()).toBe("function");
    }
  }, 60000);
  it("loads MySQL Lambda bundles whose CommonJS driver requires Node builtins", async () => {
    // mysql2 is CommonJS as well; the same createRequire banner has to make its bundle load.
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(bootstrapStack)),
      variables: {
        ...bootstrapStack.variables,
        MYSQL_URL_SECRET: { type: "string", sensitive: false },
      },
      store: mysql(variable("MYSQL_URL_SECRET")),
    });
    const output = join(temp, "mysql-lambda");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb-bootstrap.ts"),
    );
    let bundled = 0;
    for (const id of Object.keys(manifest.artifacts)) {
      const file = join(output, id, "index.mjs");
      if ((await readFile(file, "utf8")).includes("mysql2")) bundled++;
      const url = pathToFileURL(file).href;
      const loaded = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const m=await import(${JSON.stringify(url)});console.log(typeof m.handler);`,
        ],
        { encoding: "utf8" },
      );
      expect(loaded.stderr).toBe("");
      expect(loaded.stdout.trim()).toBe("function");
    }
    expect(bundled).toBeGreaterThan(0);
  }, 60000);
  it("makes the Lambda API answer release writes 503 exactly when the stack has no release role", async () => {
    const output = join(temp, "aws-no-release");
    await buildStack(
      shared,
      repo,
      output,
      resolve(repo, "stacks", "aws-dynamodb.ts"),
    );
    const api = await readFile(join(output, "api", "index.mjs"), "utf8");
    expect(api).toMatch(
      /releaseUnavailable:\s*\w+\.release\s*!==\s*(?:true|!0)/,
    );
  }, 120000);
  it("passes stackArchive from the deployed plan to every Lambda handler entry", async () => {
    // The Lambda bundles are minified: match the expression, not its spacing. Minified names may
    // contain `$` (esbuild picks `$t` and the like), which `\w` and `\b` do not cover.
    const passes = /stackArchive:\s*([\w$]+)\.archive\s*===\s*(?:true|!0)/;
    const archiveLiteral = /\barchive:\s*(?:true|!0)\b/;
    for (const [name, stack, file, archive] of [
      ["aws-stack-archive-on", archiveStack, "aws-dynamodb-archive.ts", true],
      ["aws-stack-archive-off", shared, "aws-dynamodb.ts", false],
    ] as const) {
      const output = join(temp, name);
      const manifest = await buildStack(
        stack,
        repo,
        output,
        resolve(repo, "stacks", file),
      );
      let checked = 0;
      for (const id of Object.keys(manifest.artifacts)) {
        const bundle = await readFile(join(output, id, "index.mjs"), "utf8");
        const match = passes.exec(bundle);
        expect(match, `${name}/${id} passes stackArchive`).not.toBeNull();
        // The expression reads the bundled plan, whose `archive` is true only for an archive stack.
        const plan = new RegExp(
          `(?<![\\w$])${(match?.[1] ?? "").replaceAll("$", "\\$")}=\\{`,
        ).exec(bundle);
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
  it("builds nodejs26.x by default and nodejs22.x on request with matching esbuild targets", async () => {
    const stackFile = resolve(repo, "stacks/aws-dynamodb.ts");
    const defaulted = join(temp, "runtime-default");
    const manifest = await buildStack(shared, repo, defaulted, stackFile);
    const bundle = await readFile(join(defaulted, "ingest/index.mjs"), "utf8");
    expect(bundle).toContain("ERRTRAQ_LOG_LEVEL");
    expect(bundle).toContain("createLambdaLogger");
    for (const artifact of Object.values(manifest.artifacts))
      expect(artifact.runtime).toBe("nodejs26.x");
    const legacy = join(temp, "runtime-22");
    const legacyManifest = await buildStack(
      resolveStack({
        ...Object.fromEntries(Object.entries(shared)),
        platform: {
          ...shared.platform,
          config: {
            ...(shared.platform.config as object),
            runtime: "nodejs22.x",
          },
        },
      }),
      repo,
      legacy,
      stackFile,
    );
    for (const artifact of Object.values(legacyManifest.artifacts))
      expect(artifact.runtime).toBe("nodejs22.x");
  }, 60000);
  it("carries disabled rate-rejection settings into generated Lambda entries", async () => {
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(shared)),
      rateRejection: { onKvFailure: "retry" },
    });
    const output = join(temp, "rate-rejection");
    await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb.ts"),
    );
    const entry = await readFile(join(output, "consumer", "index.mjs"), "utf8");
    expect(entry).toMatch(/onKvFailure.{0,20}retry/);
  }, 30000);
  it("removes previously owned function directories when split settings change", async () => {
    const output = join(temp, "split-changes");
    const raw = Object.fromEntries(Object.entries(shared));
    const combined = resolveStack({
      ...raw,
      platform: {
        ...shared.platform,
        config: {
          ...(shared.platform.config as Record<string, unknown>),
          split: [],
        },
      },
    });
    const stackFile = resolve(repo, "stacks/aws-dynamodb.ts");
    await buildStack(shared, repo, output, stackFile);
    await buildStack(combined, repo, output, stackFile);
    expect((await readdir(output)).sort()).toEqual(["manifest.json", "shared"]);
    await buildStack(shared, repo, output, stackFile);
    await buildStack(shared, repo, output, stackFile);
    expect((await readdir(output)).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "manifest.json",
      "record",
    ]);
    await writeFile(join(output, "api", "personal.txt"), "keep");
    await expect(buildStack(combined, repo, output, stackFile)).rejects.toThrow(
      "api/personal.txt",
    );
    expect(await readFile(join(output, "api", "personal.txt"), "utf8")).toBe(
      "keep",
    );
  }, 30000);
  it("builds and checks Sentry fixtures from a copied src/app checkout", async () => {
    const scratch = await mkdtemp(join(await realpath("/tmp"), "errtraq-m2d-"));
    const copy = join(scratch, "src", "app");
    try {
      await mkdir(copy, { recursive: true });
      for (const name of [
        "packages",
        "stacks",
        "scripts",
        "infra",
        "package.json",
        "pnpm-workspace.yaml",
        "tsconfig.base.json",
        "tsconfig.tests.json",
        "tsconfig.node-tests.json",
        "vitest.config.ts",
        "README.md",
      ])
        await cp(join(repo, name), join(copy, name), {
          recursive: true,
          filter: (path) =>
            !path
              .split(/[\\/]/)
              .some((part) =>
                ["node_modules", "dist", "generated"].includes(part),
              ),
        });
      await symlink(
        join(repo, "node_modules"),
        join(copy, "node_modules"),
        "dir",
      );
      const output = join(copy, ".agents-workspace/tmp/build");
      await buildStack(local, copy, output, join(copy, "stacks/local.ts"));
      const fixture = spawnSync(
        process.execPath,
        [
          join(repo, "node_modules/vitest/vitest.mjs"),
          "run",
          "packages/testing/src/sentry-fixtures.test.ts",
          "--reporter=dot",
        ],
        {
          cwd: copy,
          encoding: "utf8",
          env: { ...process.env, FORCE_COLOR: "0" },
          timeout: 30000,
        },
      );
      expect(fixture.status, `${fixture.stdout}\n${fixture.stderr}`).toBe(0);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 60000);
  it("reports roles, topics, binding and capability names without their values", () => {
    const report = formatValidation(shared);
    expect(report).toContain("Selection store: store-dynamodb");
    expect(report).toContain("Function ingest: ingest");
    expect(report).toContain("Topics ingest: shared -> consumer");
    expect(report).toContain("ERRTRAQ_QUEUE_SHARED_URL");
    expect(report).toContain("queue.produce.shared");
    expect(report).not.toContain("us-east-1");
  });
  it.each([
    ["shared", shared],
    ["per-topic", perTopic],
  ] as const)(
    "constructs only scoped selections and queue mappings for %s",
    async (_name, stack) => {
      for (const id of ["ingest", "consumer"]) {
        const view = deriveDeployment(stack);
        const fn = view.functions.find((item) => item.id === id);
        if (!fn) throw new Error("Missing function");
        const env = Object.fromEntries(
          [...fn.envBindings, ...fn.secretBindings].map((item) => [
            item.binding.name,
            `value-${item.binding.name}`,
          ]),
        );
        const seen: { module: string; context: Record<string, unknown> }[] = [];
        const built = await constructDeployedStack(
          stack,
          id,
          env,
          async (module) => ({
            create(context: Record<string, unknown>) {
              seen.push({ module, context });
              return {};
            },
          }),
        );
        expect(seen.map((item) => item.module).sort()).toEqual(
          deployedPlan(stack, id)
            .selections.map((item) => item.runtimeModule)
            .sort(),
        );
        for (const item of seen) {
          const plan = deployedPlan(stack, id).selections.find(
            (selection) => selection.runtimeModule === item.module,
          );
          expect(Object.keys(item.context.bindings as object).sort()).toEqual(
            plan?.bindings.map((binding) => binding.name).sort(),
          );
          if (plan?.kind === "queue" && id === "consumer")
            expect(item.context.queueConsumers).toEqual(
              view.triggers.flatMap((trigger) =>
                trigger.kind === "queue" && trigger.functionId === id
                  ? [
                      {
                        physical: trigger.physical,
                        topics: trigger.topics,
                        eventSource: env[trigger.eventSourceBinding ?? ""],
                      },
                    ]
                  : [],
              ),
            );
        }
        await built.close();
      }
    },
  );
  it.each([
    ["shared", shared, "aws-dynamodb.ts"],
    ["per-topic", perTopic, "aws-dynamodb-per-topic.ts"],
  ] as const)(
    "builds %s Lambda functions with only required adapters and renders their artifacts",
    async (name, stack, file) => {
      const output = join(temp, `build-${name}`);
      const manifest = await buildStack(
        stack,
        repo,
        output,
        resolve(repo, "stacks", file),
      );
      await assertNoLocalPaths(output);
      expect(
        await buildStack(stack, repo, output, resolve(repo, "stacks", file)),
      ).toEqual(manifest);
      expect(Object.keys(manifest.artifacts).sort()).toEqual(
        deriveDeployment(stack)
          .functions.map((fn) => fn.id)
          .sort(),
      );
      for (const fn of deriveDeployment(stack).functions) {
        const directory = join(output, fn.id);
        const meta = JSON.parse(
          await readFile(join(directory, "meta.json"), "utf8"),
        ) as { inputs: Record<string, unknown> };
        const inputs = Object.keys(meta.inputs).join("\n");
        expect(inputs).not.toContain("node_modules/.pnpm/zod@");
        expect(inputs).not.toContain("packages/core/src/stack-schema.ts");
        expect(inputs).not.toContain("packages/adapters/blob-s3/src/stack.ts");
        expect(inputs).not.toContain(
          "packages/adapters/queue-sqs/src/stack.ts",
        );
        for (const localAdapter of [
          "store-sql",
          "queue-memory",
          "blob-fs",
          "kv-memory",
        ])
          expect(inputs).not.toContain(`packages/adapters/${localAdapter}/`);
        const selected = new Set(
          deployedPlan(stack, fn.id).selections.map((item) =>
            item.runtimeModule.split("/")[1]?.replace(/^errtraq-/, ""),
          ),
        );
        for (const adapter of [
          "store-dynamodb",
          "queue-sqs",
          "blob-s3",
          "kv-dynamodb",
        ])
          if (!selected.has(adapter))
            expect(inputs).not.toContain(`packages/adapters/${adapter}/`);
        const entry = await import(
          pathToFileURL(join(directory, "index.mjs")).href
        );
        expect(typeof entry.handler).toBe("function");
        const zip = unzipSync(await readFile(join(directory, "bundle.zip")));
        expect(Object.keys(zip)).toEqual(["index.mjs"]);
        if (fn.http.includes("ingest"))
          expect(new TextDecoder().decode(zip["index.mjs"])).toContain(
            "ERRTRAQ_INGEST_RATE_LIMIT",
          );
        expect(
          JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")),
        ).toEqual(manifest.artifacts[fn.id]);
      }
      const target = join(temp, `terraform-${name}`);
      const report = await generateInfra(stack, repo, target, output, false);
      expect(report).toContain(relative(repo, target));
      expect(report).not.toContain(repo);
      await assertNoLocalPaths(target);
      const main = JSON.parse(
        await readFile(join(target, "main.tf.json"), "utf8"),
      );
      expect(
        main.module.platform.functions.ingest.environment
          .ERRTRAQ_INGEST_RATE_LIMIT,
      ).toBe("60");
      for (const fn of deriveDeployment(stack).functions) {
        const artifact = manifest.artifacts[fn.id];
        expect(artifact).toBeDefined();
        expect(
          resolve(target, main.module.platform.functions[fn.id].artifact),
        ).toBe(resolve(repo, artifact?.path ?? ""));
      }
      await writeFile(join(target, "backend.tf.json"), "{}");
      const markerPath = join(target, ".errtraq-generated.json");
      const marker = JSON.parse(await readFile(markerPath, "utf8"));
      marker.files.push("backend.tf.json");
      await writeFile(markerPath, JSON.stringify(marker));
      await generateInfra(stack, repo, target, output, false);
      expect(await readdir(target)).not.toContain("backend.tf.json");
      await mkdir(join(target, ".terraform"));
      for (const file of [
        ".terraform.lock.hcl",
        "terraform.tfstate",
        "terraform.tfstate.backup",
        "pending.tfplan",
        "crash.log",
        "crash.123.log",
        ".terraform/sentinel",
      ])
        await writeFile(join(target, file), `preserve:${file}`);
      await generateInfra(stack, repo, target, output, false);
      for (const file of [
        ".terraform.lock.hcl",
        "terraform.tfstate",
        "terraform.tfstate.backup",
        "pending.tfplan",
        "crash.log",
        "crash.123.log",
        ".terraform/sentinel",
      ])
        expect(await readFile(join(target, file), "utf8")).toBe(
          `preserve:${file}`,
        );
      const other = name === "shared" ? perTopic : shared;
      await expect(
        generateInfra(
          other,
          repo,
          target,
          join(temp, `build-${name === "shared" ? "per-topic" : "shared"}`),
          true,
        ),
      ).rejects.toThrow(`belongs to stack ${stack.name}`);
    },
    30000,
  );
  it("writes a child module with --as module, and switches an existing root to it", async () => {
    const target = join(temp, "terraform-module-layout");
    const build = join(temp, "module-layout-build");
    await generateInfra(shared, repo, target, build, true);
    expect(await readdir(target)).toContain("providers.tf.json");
    const report = await generateInfra(shared, repo, target, build, true, {
      layout: "module",
    });
    expect(report).toContain("Generated a Terraform module in");
    expect(report).toContain('module "errtraq"');
    // The stack's tags were provider default tags in the root; the caller owns its providers now.
    expect(report).toContain("provider default tags");
    expect(report).not.toContain(repo);
    const providers = JSON.parse(
      await readFile(join(target, "providers.tf.json"), "utf8"),
    );
    expect(providers.provider).toBeUndefined();
    expect(
      providers.data.aws_region.errtraq_aws.lifecycle[0].postcondition[0]
        .condition,
    ).toBe(["$", '{self.region == "us-east-1"}'].join(""));
    const main = JSON.parse(
      await readFile(join(target, "main.tf.json"), "utf8"),
    );
    for (const fn of deriveDeployment(shared).functions)
      expect(main.module.platform.functions[fn.id].artifact).toBe(
        `\${path.module}/build/${fn.id}.zip`,
      );
    await expect(
      generateInfra(local, repo, join(temp, "module-local"), build, true, {
        layout: "module",
      }),
    ).rejects.toThrow("--as module applies to Terraform stacks");
  });
  it("adds the DuckDB native binding only to an archive stack's image (D6)", async () => {
    const archiveOutput = join(temp, "local-archive");
    await buildStack(
      localArchive,
      repo,
      archiveOutput,
      resolve(repo, "stacks/local-archive.ts"),
    );
    await assertNoLocalPaths(archiveOutput);
    const dockerfile = await readFile(
      join(archiveOutput, "Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(`@duckdb/node-api@${DUCKDB_NODE_API_VERSION}`);
    const bundle = await readFile(
      join(archiveOutput, "shared/index.mjs"),
      "utf8",
    );
    // external to the bundle, imported statically from the engine subpath
    expect(bundle).toContain('from "@duckdb/node-api"');
    const manifest = JSON.parse(
      await readFile(
        resolve(repo, "packages/adapters/archive-iceberg/package.json"),
        "utf8",
      ),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies["@duckdb/node-api"]).toBe(
      DUCKDB_NODE_API_VERSION,
    );
    const plainOutput = join(temp, "local-no-archive");
    await buildStack(
      local,
      repo,
      plainOutput,
      resolve(repo, "stacks/local.ts"),
    );
    expect(
      await readFile(join(plainOutput, "Dockerfile"), "utf8"),
    ).not.toContain("duckdb");
    expect(
      await readFile(join(plainOutput, "shared/index.mjs"), "utf8"),
    ).not.toContain("@duckdb");
  }, 60000);
  it("builds the archive and api roles into one arm64 container image and the rest as ZIPs (D6)", async () => {
    const output = join(temp, "aws-archive");
    const manifest = await buildStack(
      archiveStack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb-archive.ts"),
    );
    await assertNoLocalPaths(output);
    expect(
      Object.fromEntries(
        Object.entries(manifest.artifacts).map(([id, artifact]) => [
          id,
          artifact.packaging ?? "zip",
        ]),
      ),
    ).toEqual({
      ingest: "zip",
      api: "image",
      consumer: "zip",
      record: "zip",
      cron: "zip",
      archive: "image",
    });
    expect(manifest.dockerfile).toBe("Dockerfile");
    const dockerfile = await readFile(join(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      "FROM --platform=linux/arm64 public.ecr.aws/lambda/nodejs:26",
    );
    expect(dockerfile).toContain(`@duckdb/node-api@${DUCKDB_NODE_API_VERSION}`);
    expect(dockerfile).toContain(
      "COPY api/index.mjs $" + "{LAMBDA_TASK_ROOT}/api/index.mjs",
    );
    expect(dockerfile).toContain(
      "COPY archive/index.mjs $" + "{LAMBDA_TASK_ROOT}/archive/index.mjs",
    );
    expect(dockerfile).not.toContain("COPY ingest/");
    expect(dockerfile).toContain(
      "node duckdb-extensions.mjs install && node duckdb-extensions.mjs load",
    );
    const script = await readFile(
      join(output, "duckdb-extensions.mjs"),
      "utf8",
    );
    expect(script).toBe(extensionScript());
    expect(script).toContain('["httpfs","avro","iceberg"]');
    expect(script).toContain("/opt/errtraq/duckdb-extensions");
    expect(script).toContain('autoinstall_known_extensions: "false"');
    // Only the image functions import the engine, and they never bundle the native binding.
    for (const id of ["archive", "api"]) {
      const bundle = await readFile(join(output, id, "index.mjs"), "utf8");
      expect(bundle).toContain('from"@duckdb/node-api"');
      await expect(
        readFile(join(output, id, "bundle.zip")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const id of ["ingest", "consumer", "record", "cron"])
      expect(
        await readFile(join(output, id, "index.mjs"), "utf8"),
      ).not.toContain("@duckdb");
    // The archive role creates the table at init; nothing else on Lambda would (real run 2026-12-15).
    // The API only reads, so it never creates it.
    expect(
      await readFile(join(output, "archive", "index.mjs"), "utf8"),
    ).toContain("Archive table created");
    expect(
      await readFile(join(output, "api", "index.mjs"), "utf8"),
    ).not.toContain("Archive table created");
    // The infra generator accepts the image artifacts and the stack variable for the image URI.
    const generated = join(temp, "aws-archive-infra");
    await generateInfra(
      resolveStack(archiveStack),
      repo,
      generated,
      output,
      false,
    );
    const root = await readFile(join(generated, "main.tf.json"), "utf8");
    expect(root).toContain(`"image_uri": "$${"{"}var.image_uri}"`);
    expect(root).toContain('"package_type": "Image"');
  }, 120000);
  it("rebuilds without leaving an image behind when the archive is removed", async () => {
    const output = join(temp, "aws-archive-removed");
    const file = resolve(repo, "stacks/aws-dynamodb-archive.ts");
    await buildStack(archiveStack, repo, output, file);
    expect(await readdir(output)).toEqual(
      expect.arrayContaining([
        "Dockerfile",
        "duckdb-extensions.mjs",
        "archive",
      ]),
    );
    const manifest = await buildStack(
      resolveStack({
        ...Object.fromEntries(Object.entries(perTopic)),
        name: archiveStack.name,
      } as typeof perTopic),
      repo,
      output,
      file,
    );
    const entries = await readdir(output);
    expect(entries).not.toContain("Dockerfile");
    expect(entries).not.toContain("duckdb-extensions.mjs");
    expect(entries).not.toContain("archive");
    expect(manifest.dockerfile).toBeUndefined();
    expect(await readdir(join(output, "api"))).toContain("bundle.zip");
  }, 120000);
  it("renders the image build for the configured runtime and architecture", () => {
    const text = lambdaDockerfile({
      functionIds: ["archive"],
      runtime: "nodejs22.x",
      architecture: "x86_64",
    });
    expect(text).toContain(
      "FROM --platform=linux/amd64 public.ecr.aws/lambda/nodejs:22",
    );
  });
  it("builds a standalone Node bundle without AWS adapters", async () => {
    const output = join(temp, "local");
    await buildStack(local, repo, output, resolve(repo, "stacks/local.ts"));
    await assertNoLocalPaths(output);
    const dockerfile = await readFile(join(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM node:22.23-bookworm-slim");
    expect(dockerfile).toContain(
      "ENV ERRTRAQ_HOST=0.0.0.0 ERRTRAQ_DATA_DIR=/data",
    );
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain('VOLUME ["/data"]');
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain('ENTRYPOINT ["node", "/app/index.mjs"]');
    expect(
      resolveRuntimeValue(local.platform.config, "platform", local, {}),
    ).toMatchObject({ host: "127.0.0.1" });
    expect(
      resolveRuntimeValue(local.platform.config, "platform", local, {
        ERRTRAQ_HOST: "0.0.0.0",
      }),
    ).toMatchObject({ host: "0.0.0.0" });
    const meta = JSON.parse(
      await readFile(join(output, "shared/meta.json"), "utf8"),
    ) as { inputs: Record<string, unknown> };
    const inputs = Object.keys(meta.inputs).join("\n");
    for (const name of ["store-sql", "queue-memory", "blob-fs", "kv-memory"])
      expect(inputs).toContain(`packages/adapters/${name}/`);
    for (const name of [
      "store-dynamodb",
      "queue-sqs",
      "blob-s3",
      "kv-dynamodb",
    ])
      expect(inputs).not.toContain(`packages/adapters/${name}/`);
    await buildStack(local, repo, output, resolve(repo, "stacks/local.ts"));
    const manifestPath = join(output, "manifest.json");
    const oldManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete oldManifest.dockerfile;
    await writeFile(manifestPath, JSON.stringify(oldManifest));
    await expect(
      buildStack(local, repo, output, resolve(repo, "stacks/local.ts")),
    ).rejects.toThrow("Invalid generated Dockerfile");
  }, 30000);
  it("bundles the NATS queue runtime into a standalone bundle only when the stack selects it", async () => {
    const withNats = join(temp, "local-nats");
    await buildStack(
      localNats,
      repo,
      withNats,
      resolve(repo, "stacks/local-nats.ts"),
    );
    const natsMeta = JSON.parse(
      await readFile(join(withNats, "shared/meta.json"), "utf8"),
    ) as { inputs: Record<string, unknown> };
    const natsInputs = Object.keys(natsMeta.inputs).join("\n");
    expect(natsInputs).toContain("packages/adapters/queue-nats/");
    expect(natsInputs).not.toContain("packages/adapters/queue-memory/");
    const natsBundle = await readFile(
      join(withNats, "shared/index.mjs"),
      "utf8",
    );
    expect(natsBundle).toContain("@nats-io/jetstream");
    expect(natsBundle).toContain("Errtraq-Topic");
    await assertNoLocalPaths(withNats);
    // The in-process queue's stack carries no NATS client code.
    const output = join(temp, "local-without-nats");
    await buildStack(local, repo, output, resolve(repo, "stacks/local.ts"));
    const bundle = await readFile(join(output, "shared/index.mjs"), "utf8");
    expect(bundle).not.toContain("Errtraq-Topic");
    expect(bundle).not.toContain("jetstream");
  }, 60000);
  it("copies the UI into the standalone container and points the platform at it", async () => {
    const source = join(temp, "standalone-ui-src");
    await mkdir(join(source, "assets"), { recursive: true });
    await writeFile(join(source, "index.html"), UI_SHELL);
    await writeFile(join(source, "assets", "index-1.js"), "export {};");
    const stack = {
      ...Object.fromEntries(Object.entries(local)),
      platform: {
        ...local.platform,
        config: {
          ...(local.platform.config as object),
          ui: { directory: source },
        },
      },
    } as typeof local;
    const output = join(temp, "standalone-ui");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/local.ts"),
    );
    expect(manifest.ui).toEqual({ directory: "ui", assets: 2 });
    const dockerfile = await readFile(join(output, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY --chown=node:node ui/site /app/ui\n");
    expect(dockerfile).toContain(
      "ENV ERRTRAQ_HOST=0.0.0.0 ERRTRAQ_DATA_DIR=/data ERRTRAQ_UI_DIR=/app/ui",
    );
    expect(await readFile(join(output, "ui/site/index.html"), "utf8")).toBe(
      UI_SHELL,
    );
    expect(
      JSON.parse(await readFile(join(output, "ui/manifest.json"), "utf8"))
        .assets,
    ).toHaveLength(2);
    // Rebuilding with the UI owned succeeds; dropping the setting removes the copy and the layer.
    await buildStack(stack, repo, output, resolve(repo, "stacks/local.ts"));
    const without = await buildStack(
      local,
      repo,
      output,
      resolve(repo, "stacks/local.ts"),
    );
    expect(without.ui).toBeUndefined();
    await expect(readFile(join(output, "ui/manifest.json"))).rejects.toThrow();
    const plain = await readFile(join(output, "Dockerfile"), "utf8");
    expect(plain).not.toContain("ERRTRAQ_UI_DIR");
    expect(plain).not.toContain("COPY --chown=node:node ui/site");
  }, 30000);
  it("packages the Lambda-served UI in ZIP and archive image and bounds responses", async () => {
    const source = join(temp, "lambda-ui-src");
    await mkdir(join(source, "assets"), { recursive: true });
    await writeFile(join(source, "index.html"), UI_SHELL);
    await writeFile(join(source, "assets/app.js"), "hello");
    await writeFile(
      join(source, "assets/compress.js"),
      "const value = 1;\n".repeat(500),
    );
    const withUi = (base: typeof shared, extra: object = {}) =>
      resolveStack({
        ...Object.fromEntries(Object.entries(base)),
        platform: {
          ...base.platform,
          config: {
            ...(base.platform.config as object),
            ui: { directory: source, ...extra },
          },
        },
      });
    const output = join(temp, "lambda-ui-zip");
    await buildStack(
      withUi(shared),
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb.ts"),
    );
    const zip = unzipSync(await readFile(join(output, "api/bundle.zip")));
    expect(Buffer.from(zip["ui/index.html"] ?? []).toString()).toBe(UI_SHELL);
    expect(Buffer.from(zip["ui/assets/app.js"] ?? []).toString()).toBe("hello");
    expect(zip["ui/assets/compress.js.br"]).toBeDefined();
    expect(zip["ui/assets/compress.js.gz"]).toBeDefined();
    expect(zip["ui/.errtraq-ui-manifest.json"]).toBeDefined();
    const image = join(temp, "lambda-ui-image");
    await buildStack(
      withUi(archiveStack),
      repo,
      image,
      resolve(repo, "stacks/aws-dynamodb-archive.ts"),
    );
    expect(await readFile(join(image, "Dockerfile"), "utf8")).toContain(
      "COPY ui/site $" + "{LAMBDA_TASK_ROOT}/ui",
    );
    expect(await readFile(join(image, "ui/site/index.html"), "utf8")).toBe(
      UI_SHELL,
    );
    for (const [name, settings] of [
      ["explicit", { cdn: true }],
      ["implied", { priceClass: "PriceClass_100" }],
    ] as const) {
      const cdnImage = join(temp, `lambda-ui-image-${name}`);
      await buildStack(
        withUi(archiveStack, settings),
        repo,
        cdnImage,
        resolve(repo, "stacks/aws-dynamodb-archive.ts"),
      );
      expect(
        await readFile(join(cdnImage, "Dockerfile"), "utf8"),
      ).not.toContain("COPY ui/site");
      expect(await readFile(join(cdnImage, "ui/site/index.html"), "utf8")).toBe(
        UI_SHELL,
      );
    }
    await writeFile(join(source, "assets/large.bin"), Buffer.alloc(4_000_001));
    await expect(
      buildStack(
        withUi(shared),
        repo,
        join(temp, "lambda-ui-large"),
        resolve(repo, "stacks/aws-dynamodb.ts"),
      ),
    ).rejects.toThrow(/exceeds the 4 MB/);
  }, 60000);
  it("limits the Lambda-served UI to what fits a load balancer's 1 MB response after base64", async () => {
    const source = join(temp, "alb-ui-src");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "index.html"), UI_SHELL);
    // uiFileLimitBytes({ alb }) of the platform: what fits 1 MB after base64 (alb.test.ts pins it).
    const limit = 737_712;
    const withUi = resolveStack({
      ...Object.fromEntries(Object.entries(albStack)),
      platform: {
        ...albStack.platform,
        config: {
          ...(albStack.platform.config as object),
          ui: { directory: source },
        },
      },
    });
    const stackFile = resolve(repo, "stacks/aws-dynamodb-alb-ui.ts");
    await writeFile(join(source, "large.bin"), Buffer.alloc(limit + 1));
    await expect(
      buildStack(withUi, repo, join(temp, "alb-ui-large"), stackFile),
    ).rejects.toThrow(/large\.bin.*Application Load Balancer.*1 MB/);
    // A file under the limit (but over what base64 would allow a bigger one) is accepted, and the
    // function URL's 4 MB limit does not apply here.
    await writeFile(join(source, "large.bin"), Buffer.alloc(limit));
    await expect(
      buildStack(withUi, repo, join(temp, "alb-ui-fits"), stackFile),
    ).resolves.toBeDefined();
  }, 60000);
  it("copies the web UI into the AWS build and generates Terraform that reads the copy", async () => {
    const source = join(temp, "aws-ui-src");
    await mkdir(join(source, "assets"), { recursive: true });
    await writeFile(join(source, "index.html"), UI_SHELL);
    await writeFile(join(source, "assets", "index-1.js"), "export {};");
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(shared)),
      platform: {
        ...shared.platform,
        config: {
          ...(shared.platform.config as object),
          ui: { directory: source, priceClass: "PriceClass_100" },
        },
      },
    });
    const output = join(temp, "aws-ui-build");
    const manifest = await buildStack(
      stack,
      repo,
      output,
      resolve(repo, "stacks/aws-dynamodb.ts"),
    );
    expect(manifest.ui).toEqual({ directory: "ui", assets: 2 });
    expect(
      JSON.parse(await readFile(join(output, "ui/manifest.json"), "utf8")),
    ).toMatchObject({
      version: 2,
      assets: [
        {
          path: "assets/index-1.js",
          cacheControl: "public, max-age=31536000, immutable",
        },
        { path: "index.html", cacheControl: "no-cache" },
      ],
    });
    // Without the copy Terraform cannot be generated; with it, it reads <build>/ui next to the
    // function directories and never the source directory.
    const target = join(temp, "aws-ui-terraform");
    await expect(
      generateInfra(
        stack,
        repo,
        join(temp, "aws-ui-none"),
        join(temp, "nowhere"),
        false,
      ),
    ).rejects.toThrow("Build manifest not found");
    await generateInfra(stack, repo, target, output, false);
    const main = JSON.parse(
      await readFile(join(target, "main.tf.json"), "utf8"),
    );
    const anchor = main.module.platform.ui.build_anchor as string;
    // Terraform renders the shell from the settings the stack implies (ui-shell.tf).
    expect(main.module.platform.ui_config).toEqual({ auth: "token" });
    // The root pins the template's verified hash; ui-shell.tf refuses any other file at plan time.
    const uiManifest = JSON.parse(
      await readFile(join(output, "ui/manifest.json"), "utf8"),
    ) as { assets: { path: string; contentHash: string }[] };
    expect(main.module.platform.ui_shell_template_sha256).toBe(
      uiManifest.assets.find((asset) => asset.path === "index.html")
        ?.contentHash,
    );
    expect(main.module.platform.ui_shell_template_sha256).toBe(
      createHash("sha256")
        .update(await readFile(join(output, "ui/site/index.html")))
        .digest("base64"),
    );
    expect(anchor).toBe(
      relative(target, join(output, "api/bundle.zip")).replaceAll("\\", "/"),
    );
    expect(resolve(target, anchor, "../../ui/manifest.json")).toBe(
      join(output, "ui/manifest.json"),
    );
    expect(JSON.stringify(main)).not.toContain(source);
    await assertNoLocalPaths(target);
    // A UI file changed after the build is caught before Terraform would upload it.
    await writeFile(join(output, "ui/site/index.html"), "<!doctype html>x");
    await expect(
      generateInfra(stack, repo, target, output, false),
    ).rejects.toThrow("UI asset hash mismatch: index.html");
    // A build made without the UI setting has no copy to generate from.
    const plain = join(temp, "aws-no-ui-build");
    await buildStack(
      resolveStack({
        ...Object.fromEntries(Object.entries(shared)),
      }),
      repo,
      plain,
      resolve(repo, "stacks/aws-dynamodb.ts"),
    );
    await expect(
      generateInfra(stack, repo, join(temp, "aws-ui-plain"), plain, false),
    ).rejects.toThrow("Missing UI build");
  }, 60000);
  it("rejects unowned and outside output directories and missing artifacts", async () => {
    const directory = join(temp, "unowned");
    await import("node:fs/promises").then((fs) => fs.mkdir(directory));
    await writeFile(join(directory, "user.txt"), "keep");
    await expect(
      generateInfra(shared, repo, directory, join(temp, "build-shared"), false),
    ).rejects.toThrow("no generator marker");
    await expect(
      generateInfra(
        shared,
        repo,
        resolve(repo, "..", "outside"),
        join(temp, "build-shared"),
        false,
      ),
    ).rejects.toThrow("inside the repository");
    await expect(
      generateInfra(
        shared,
        repo,
        join(temp, "missing"),
        join(temp, "no-build"),
        false,
      ),
    ).rejects.toThrow("Build manifest not found");
    try {
      await generateInfra(
        shared,
        repo,
        join(temp, "missing"),
        join(temp, "no-build"),
        false,
      );
      throw new Error("Expected a missing build error");
    } catch (error) {
      expect(String(error)).not.toContain(repo);
      expect(String(error)).not.toContain("ENOENT");
    }
    expect(
      await generateInfra(
        shared,
        repo,
        join(temp, "placeholders"),
        join(temp, "no-build"),
        true,
      ),
    ).toContain("artifact paths are placeholders");
    const spaced = join(temp, "path with spaces");
    // The next step is relative to where the command ran, not to the project root.
    const next = await generateInfra(
      shared,
      repo,
      spaced,
      join(temp, "build-shared"),
      false,
    );
    expect(next).toContain(
      `Next: cd '${relative(process.cwd(), spaced)}' && terraform init`,
    );
    expect(next).not.toContain("repository root");
    const linked = join(temp, "linked");
    await import("node:fs/promises").then((fs) => fs.mkdir(linked));
    await symlink(
      join(directory, "user.txt"),
      join(linked, ".errtraq-generated.json"),
    );
    await expect(
      generateInfra(shared, repo, linked, join(temp, "build-shared"), false),
    ).rejects.toThrow("symbolic link");
    await expect(
      buildStack(
        shared,
        repo,
        directory,
        resolve(repo, "stacks/aws-dynamodb.ts"),
      ),
    ).rejects.toThrow("no build manifest");
    expect(
      await generateInfra(
        local,
        repo,
        join(temp, "no-terraform"),
        join(temp, "no-build"),
        false,
      ),
    ).toContain("no Terraform");
    const manifest = JSON.parse(
      await readFile(join(temp, "build-shared/manifest.json"), "utf8"),
    );
    const artifact = resolve(repo, manifest.artifacts.ingest.path);
    await writeFile(artifact, "tampered");
    await expect(
      generateInfra(
        shared,
        repo,
        join(temp, "bad-hash"),
        join(temp, "build-shared"),
        false,
      ),
    ).rejects.toThrow("hash mismatch");
    await rm(artifact);
    await expect(
      generateInfra(
        shared,
        repo,
        join(temp, "missing-artifact"),
        join(temp, "build-shared"),
        false,
      ),
    ).rejects.toThrow("Build artifact missing for ingest");
    expect(
      await generateInfra(
        shared,
        repo,
        join(temp, "some-placeholders"),
        join(temp, "build-shared"),
        true,
      ),
    ).toContain("artifact paths are placeholders");
  });
});

it("requires S3 for ZIPs beyond the conservative direct-upload limit", () => {
  expect(() => validateLambdaArtifactSize(50_000_000, false)).not.toThrow();
  expect(() => validateLambdaArtifactSize(50_000_001, false)).toThrow(
    "configure artifactBucket",
  );
  expect(() => validateLambdaArtifactSize(50_000_001, true)).not.toThrow();
});
