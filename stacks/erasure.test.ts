import {
  deriveDeployment,
  type ResolvedStack,
  resolveStack,
  type StackConfig,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";

/** M4k3: a `subjectIndex` section on the function platforms validates, generates and schedules. */
const awsSection = {
  suppressionSecretId:
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/erasure-AbCdEf",
  peppers: [
    {
      id: "p1",
      secretId:
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/pepper-1-AbCdEf",
    },
  ],
  writePepper: "p1",
};
const gcpSection = {
  suppressionSecretId: "projects/example-project/secrets/errtraq-erasure",
  peppers: [
    { id: "p1", secretId: "projects/example-project/secrets/errtraq-pepper-1" },
  ],
  writePepper: "p1",
};
const options = (ids: string[]) => ({
  outputDirectory: "infra/generated/example",
  modulesDirectory: "infra/modules",
  generationEnv: {},
  artifactPaths: Object.fromEntries(ids.map((id) => [id, `build/${id}.zip`])),
});
const withSection = (
  stack: StackConfig,
  subjectIndex: StackConfig["subjectIndex"],
  resolve: typeof resolveStack = resolveStack,
): ResolvedStack =>
  resolve({
    ...(Object.fromEntries(Object.entries(stack)) as StackConfig),
    subjectIndex,
  });
type GeneratedFunction = {
  roles: string[];
  policies: string[];
  secret_reads: string[];
};
const generated = (stack: ResolvedStack, ids: string[]) => {
  const result = generate(stack, options(ids));
  if (result.kind !== "terraform") throw new Error(result.reason);
  const main = JSON.parse(result.files["main.tf.json"] ?? "{}") as {
    module: {
      platform: {
        functions: Record<string, GeneratedFunction>;
        cron_triggers?: Record<string, { function_id: string }>;
        cron_jobs?: Record<string, { function_id: string }>;
      };
    };
  };
  return main.module.platform;
};
const subjectPolicies = (fn: GeneratedFunction) =>
  fn.policies.filter((policy) => policy.includes('"subject-index"')).sort();

describe("AWS Lambda stacks with a subject index", () => {
  it("runs the erasure worker on the cron role without an archive", async () => {
    const { default: base } = await import("./aws-dynamodb.js");
    const stack = withSection(base, awsSection);
    expect(validateStack(stack)).toEqual([]);
    const view = deriveDeployment(stack);
    expect(
      view.triggers.filter(
        (trigger) =>
          trigger.kind === "cron" && trigger.name === "erasure-worker",
      ),
    ).toEqual([
      expect.objectContaining({ functionId: "cron", schedule: "*/5 * * * *" }),
    ]);
    const platform = generated(stack, [
      "ingest",
      "api",
      "consumer",
      "record",
      "cron",
    ]);
    const secrets = [
      awsSection.suppressionSecretId,
      ...awsSection.peppers.map((pepper) => pepper.secretId),
    ];
    for (const id of ["api", "consumer", "record", "cron"])
      expect(platform.functions[id]?.secret_reads).toEqual(
        expect.arrayContaining(secrets),
      );
    expect(platform.functions.ingest?.secret_reads).toEqual([]);
    // The index policies reach the roles of the design only: the consumer appends (write), the
    // cron role (the worker's host here) holds every capability, ingest and the API hold none.
    expect(
      subjectPolicies(platform.functions.consumer as GeneratedFunction),
    ).toEqual([`\${module.blob.policies["write"]["subject-index"]}`]);
    expect(
      subjectPolicies(platform.functions.cron as GeneratedFunction),
    ).toHaveLength(4);
    for (const id of ["ingest", "api", "record"])
      expect(
        subjectPolicies(platform.functions[id] as GeneratedFunction),
      ).toEqual([]);
    expect(platform.cron_triggers ?? platform.cron_jobs ?? {}).toHaveProperty(
      "erasure-worker",
    );
  });
  it("runs it on the archive role with an archive", async () => {
    const { default: base } = await import("./aws-dynamodb-archive.js");
    const stack = withSection(base, awsSection);
    expect(validateStack(stack)).toEqual([]);
    const view = deriveDeployment(stack);
    expect(
      view.triggers.filter(
        (trigger) =>
          trigger.kind === "cron" && trigger.name === "erasure-worker",
      ),
    ).toEqual([expect.objectContaining({ functionId: "archive" })]);
    const platform = generated(stack, [
      "ingest",
      "api",
      "consumer",
      "record",
      "cron",
      "archive",
    ]);
    expect(
      subjectPolicies(platform.functions.archive as GeneratedFunction),
    ).toHaveLength(4);
    expect(
      subjectPolicies(platform.functions.cron as GeneratedFunction),
    ).toEqual([]);
    expect(platform.functions.archive?.secret_reads).toEqual(
      expect.arrayContaining([awsSection.suppressionSecretId]),
    );
    expect(platform.functions.cron?.secret_reads).toEqual([]);
  });
  it("keeps the worker unscheduled without the section", async () => {
    const { default: base } = await import("./aws-dynamodb.js");
    expect(
      deriveDeployment(base).triggers.some(
        (trigger) =>
          trigger.kind === "cron" && trigger.name === "erasure-worker",
      ),
    ).toBe(false);
  });
});

describe("Cloud Run stacks with a subject index", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("runs the erasure worker on the cron role and grants the secrets", async () => {
    for (const [key, value] of Object.entries({
      ERRTRAQ_GCP_PROJECT: "example-project",
      ERRTRAQ_GCP_REGION: "europe-west1",
    }))
      vi.stubEnv(key, value);
    const { default: base } = await import("./gcp-firestore.js");
    const stack = withSection(base, gcpSection);
    expect(validateStack(stack)).toEqual([]);
    const view = deriveDeployment(stack);
    expect(
      view.triggers.filter(
        (trigger) =>
          trigger.kind === "cron" && trigger.name === "erasure-worker",
      ),
    ).toEqual([expect.objectContaining({ functionId: "cron" })]);
    const platform = generated(stack, [
      "ingest",
      "api",
      "consumer",
      "record",
      "cron",
    ]);
    for (const id of ["api", "consumer", "record", "cron"])
      expect(platform.functions[id]?.secret_reads).toEqual(
        expect.arrayContaining([gcpSection.suppressionSecretId]),
      );
    expect(platform.functions.ingest?.secret_reads).toEqual([]);
    // GCS grants the index purpose with a prefix condition on the object name.
    const cron = platform.functions.cron as GeneratedFunction;
    expect(subjectPolicies(cron)).toHaveLength(4);
  });
});
