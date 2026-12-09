import type { ResolvedStack } from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const env = {
  ERRTRAQ_GCP_PROJECT: "example-project",
  ERRTRAQ_GCP_REGION: "europe-west1",
  ERRTRAQ_GCP_OPERATOR_MEMBER: "user:operator@example.com",
};
afterEach(() => vi.unstubAllEnvs());
/** A fresh module graph, so the stack file reads the environment this test set. */
async function fresh() {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const core = await import("@moriyoshi/errtraq-core");
  const { generate } = await import("../packages/infra-gen/src/index.js");
  const stack = (await import("./gcp-firestore-release.js"))
    .default as ResolvedStack;
  const result = generate(stack, {
    outputDirectory: "infra/generated/gcp-fs-release",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      ["ingest", "api", "consumer", "cron", "release"].map((id) => [
        id,
        `../../build/${id}/index.mjs`,
      ]),
    ),
    buildValues: {
      "ui-shell-template-sha256":
        "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
    },
  });
  if (result.kind !== "terraform") throw new Error("expected terraform");
  return {
    core,
    stack,
    platform: JSON.parse(result.files["main.tf.json"] ?? "{}").module.platform,
  };
}
const ref = (capability: string, kind = "blob") =>
  ["$", `{module.${kind}.policies["${capability}"]["primary"]}`].join("");

describe("gcp-firestore-release", () => {
  it("validates and puts the release role on its own service beside an API behind IAP", async () => {
    const { core, stack, platform } = await fresh();
    expect(core.validateStack(stack)).toEqual([]);
    const view = core.deriveDeployment(stack);
    const release = view.functions.filter((fn) => fn.roles.includes("release"));
    expect(release).toHaveLength(1);
    expect(release[0]).toMatchObject({ roles: ["release"], http: ["release"] });
    expect(platform.functions.release).toMatchObject({
      http: ["release"],
      public: true,
      timeout_sec: 120,
      memory_mb: 1024,
    });
    // IAP guards the API service only: it is the one service that is not public.
    expect(platform.iap).toBeDefined();
    expect(platform.functions.api.public).toBe(false);
  });
  it("grants GCS write and delete to the release service and none to the API", async () => {
    const { platform } = await fresh();
    expect(platform.functions.release.policies).toEqual([
      ref("read", "store"),
      ref("write", "store"),
      ref("metadata-delete", "store"),
      ref("read"),
      ref("write"),
      ref("delete"),
    ]);
    expect(platform.functions.api.policies).toContain(ref("read"));
    expect(platform.functions.api.policies).not.toContain(ref("write"));
    expect(platform.functions.api.policies).not.toContain(ref("delete"));
    expect(platform.functions.release.policies.join()).not.toMatch(/queue|kv/);
  });
  it("passes the release origin to the module only and outputs release_url", async () => {
    const { stack, platform } = await fresh();
    expect(platform.release_public_url).toBe(
      ["$", "{var.RELEASE_URL}"].join(""),
    );
    expect(
      platform.functions.api.environment.ERRTRAQ_RELEASE_URL,
    ).toBeUndefined();
    expect(stack.platform.infra.module.outputs).toMatchObject({
      release_url: "string",
    });
  });
});
