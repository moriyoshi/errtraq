import { generateKeyPairSync } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  renderArchiveRunStack,
  renderRunStack,
  renderSqlRunStack,
  writeArchiveRunStack,
  writeRunStack,
  writeSqlRunStack,
} from "./stack.mjs";

const scratchDirectories = [];
/** A fresh directory under `.agents-workspace/tmp`, removed after the file's tests. */
function scratch(prefix) {
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const directory = mkdtempSync(join(resolve(".agents-workspace/tmp"), prefix));
  scratchDirectories.push(directory);
  return directory;
}
afterAll(() => {
  for (const directory of scratchDirectories)
    rmSync(directory, { recursive: true, force: true });
});

describe("run stack derivation", () => {
  it("reads project, region and operator from the environment only", () => {
    const text = renderRunStack({});
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_PROJECT")');
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER")');
    expect(text).toContain('protection: "disposable"');
    expect(text).toContain('recordMode: "grouped"');
    expect(text).not.toContain("ingress");
  });
  it("can put the push and Scheduler callees behind internal ingress and set the rate limit", () => {
    const text = renderRunStack({ ingressInternal: true, rateLimit: null });
    expect(text).toContain('consumer: { ingress: "internal" }');
    expect(text).toContain("rateLimit: null");
  });
  it("rejects names that would not fit the service account ids", () => {
    expect(() =>
      renderRunStack({ stackName: "this-name-is-way-too-long-for-us" }),
    ).toThrow("20");
    expect(() => renderRunStack({ rateLimit: 0 })).toThrow("rateLimit");
  });
  it("copies the example stacks with .ts specifiers beside the stack", async () => {
    const directory = scratch("g8-stack-");
    await writeRunStack(resolve("."), directory);
    expect(readFileSync(join(directory, "gcp-firestore.ts"), "utf8")).toContain(
      'from "./gcp-env.ts"',
    );
    expect(readFileSync(join(directory, "stack.ts"), "utf8")).toContain(
      'from "./gcp-firestore.ts"',
    );
  });
});

describe("Cloud SQL run stack (run 2)", () => {
  it("variant socket attaches to the instance by environment and keeps the default socket", () => {
    const text = renderSqlRunStack({ variant: "socket" });
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_SQL_INSTANCE")');
    expect(text).toContain('mode: "cloudsql-iam"');
    expect(text).toContain("adminSecret: variable(SQL_ADMIN_VARIABLE)");
    expect(text).toContain('name: "gcp-g8sql"');
    expect(text).toContain('"errtraq-bootstrap-gcp-g8sql"');
    expect(text).toContain('protection: "disposable"');
    expect(text).not.toContain("tcp");
    expect(text).not.toContain("vpc");
    // The errtraq issuer's public key set is read from a file the operator generated.
    expect(text).toContain('preset: "errtraq"');
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_ERRTRAQ_JWKS_FILE")');
    expect(text).not.toContain("serverCa");
  });
  it("variant private-ip pins the server CA from a file and uses Direct VPC egress", () => {
    const text = renderSqlRunStack({ variant: "private-ip", rateLimit: 5 });
    expect(text).toContain('kind: "tcp"');
    expect(text).toContain("readFileSync");
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_SQL_SERVER_CA_FILE")');
    expect(text).toContain("vpc: { network, subnetwork }");
    expect(text).toContain("serverName ? { serverName } : {}");
    expect(text).toContain("rateLimit: 5");
  });
  it("both run stacks trust the operator's errtraq key and name the issuer after the stack", () => {
    expect(renderRunStack({ stackName: "g8-x" })).toContain(
      'issuer: "errtraq:g8-x"',
    );
    expect(
      renderSqlRunStack({ variant: "socket", stackName: "g8-x" }),
    ).toContain('issuer: "errtraq:g8-x"');
  });
  it("embeds no environment value and rejects bad options", () => {
    for (const variant of ["socket", "private-ip"])
      expect(renderSqlRunStack({ variant })).not.toMatch(
        /\d+\.\d+\.\d+\.\d+|@[a-z0-9-]+\.iam/,
      );
    expect(() => renderSqlRunStack({ variant: "nope" })).toThrow("variant");
    expect(() => renderSqlRunStack({ stackName: "x" })).toThrow("20");
  });
  it("writes the stack beside the env helper", async () => {
    const directory = scratch("g8-sql-stack-");
    const file = await writeSqlRunStack(resolve("."), directory, {
      variant: "private-ip",
    });
    expect(readFileSync(file, "utf8")).toContain('from "./gcp-env.ts"');
    expect(readFileSync(join(directory, "gcp-env.ts"), "utf8")).toContain(
      "requiredEnv",
    );
  });
});

describe("archive run stack (GCP archive run)", () => {
  afterEach(() => vi.unstubAllEnvs());
  /** Write the stack and its example beside it, set the environment, and load it as the generator would. */
  async function load(options) {
    const directory = scratch("ga-stack-");
    const file = await writeArchiveRunStack(resolve("."), directory, options);
    const jwks = join(directory, "jwks.json");
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeFileSync(
      jwks,
      JSON.stringify({
        keys: [
          {
            ...publicKey.export({ format: "jwk" }),
            kid: "k1",
            alg: "ES256",
            use: "sig",
          },
        ],
      }),
    );
    for (const [key, value] of Object.entries({
      ERRTRAQ_GCP_PROJECT: "example-project",
      ERRTRAQ_GCP_REGION: "europe-west1",
      ERRTRAQ_GCP_OPERATOR_MEMBER: "user:operator@example.com",
      ERRTRAQ_GCP_ERRTRAQ_JWKS_FILE: jwks,
      ERRTRAQ_GCP_CATALOG_IMAGE: `europe-west1-docker.pkg.dev/example-project/errtraq/lakekeeper-firestore@sha256:${"a".repeat(64)}`,
      ERRTRAQ_GCP_ERASURE_SECRET: "projects/example-project/secrets/ga-erasure",
      ERRTRAQ_GCP_PEPPER_SECRET: "projects/example-project/secrets/ga-pepper-1",
    }))
      vi.stubEnv(key, value);
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const { generate } = await import("../../packages/infra-gen/src/index.ts");
    const stack = (await import(/* @vite-ignore */ file)).default;
    return { core, generate, stack };
  }
  const options = {
    outputDirectory: "infra/generated/example",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: {},
  };

  it("derives from the archive example with the run's name, disposable protection, the operator and the issuer", () => {
    const text = renderArchiveRunStack({ stackName: "ga-run" });
    expect(text).toContain('from "./gcp-firestore-archive.ts"');
    expect(text).toContain('name: "ga-run"');
    expect(text).toContain('protection: "disposable"');
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER")');
    expect(text).toContain('issuer: "errtraq:ga-run"');
    expect(text).toContain('"errtraq-bootstrap-ga-run"');
    expect(text).toContain('catalog_url: output("archive", "service_url")');
    expect(text).not.toContain("subjectIndex");
  });
  it("names the erasure secrets by environment variable only", () => {
    const text = renderArchiveRunStack({ erasure: true });
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_ERASURE_SECRET")');
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_PEPPER_SECRET")');
    expect(text).toContain('writePepper: "p1"');
    expect(text).not.toMatch(/projects\/[a-z0-9-]+\/secrets/);
  });
  it("rejects names that would not fit the service account ids", () => {
    expect(() =>
      renderArchiveRunStack({ stackName: "this-name-is-way-too-long-for-us" }),
    ).toThrow("20");
    expect(() => renderArchiveRunStack({ bootstrapSecretName: "a b" })).toThrow(
      "secret",
    );
  });
  it("copies the example files beside the stack", async () => {
    const directory = scratch("ga-stack-copy-");
    await writeArchiveRunStack(resolve("."), directory);
    expect(
      readFileSync(join(directory, "gcp-firestore-archive.ts"), "utf8"),
    ).toContain("gcsCatalogArchive");
    expect(readFileSync(join(directory, "gcp-env.ts"), "utf8")).toContain(
      "requiredEnv",
    );
  });
  it("the base variant loads, keeps the archive service and generates Terraform with the catalog", async () => {
    const { core, generate, stack } = await load({ stackName: "ga-run" });
    expect(stack.name).toBe("ga-run");
    expect(stack.protection).toBe("disposable");
    expect(stack.subjectIndex).toBeUndefined();
    const view = core.deriveDeployment(stack);
    expect(view.functions.map((fn) => fn.id).sort()).toEqual([
      "api",
      "archive",
      "bootstrap",
      "consumer",
      "cron",
      "ingest",
      "record",
    ]);
    const cron = view.triggers
      .flatMap((trigger) =>
        trigger.kind === "cron"
          ? [`${trigger.functionId}:${trigger.name}`]
          : [],
      )
      .sort();
    expect(cron).toContain("archive:archive-planner");
    expect(cron).toContain("archive:retention");
    expect(cron).not.toContain("archive:erasure-worker");
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    expect(root.module.archive.source).toMatch(/lakekeeper-firestore$/);
    expect(root.module.archive.protection).toBe("disposable");
    const outputs = JSON.parse(result.files["outputs.tf.json"] ?? "{}");
    expect(outputs.output.catalog_url.value).toBe(
      `\${module.archive.service_url}`,
    );
    expect(outputs.output.bootstrap_url).toBeDefined();
  });
  it("the erasure variant loads with a subject index and schedules the erasure worker", async () => {
    const { core, generate, stack } = await load({ erasure: true });
    expect(core.validateStack(stack)).toEqual([]);
    expect(stack.subjectIndex.writePepper).toBe("p1");
    const view = core.deriveDeployment(stack);
    expect(
      view.triggers.filter(
        (trigger) =>
          trigger.kind === "cron" && trigger.name === "erasure-worker",
      ),
    ).toEqual([expect.objectContaining({ functionId: "archive" })]);
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const platform = JSON.parse(result.files["main.tf.json"] ?? "{}").module
      .platform;
    expect(platform.functions.archive.secret_reads).toContain(
      "projects/example-project/secrets/ga-erasure",
    );
    expect(platform.functions.ingest.secret_reads).toEqual([]);
  });
});
