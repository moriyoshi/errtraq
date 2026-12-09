import { deriveDeployment, validateStack } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import stack from "./aws-dynamodb-release.js";

const artifactPaths = Object.fromEntries(
  ["ingest", "api", "consumer", "cron", "release"].map((id) => [
    id,
    `../../dist/aws-dynamodb-release/${id}/bundle.zip`,
  ]),
);
const generated = () => {
  const result = generate(stack, {
    outputDirectory: "infra/generated/aws-dynamodb-release",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths,
    buildValues: {},
  });
  if (result.kind !== "terraform") throw new Error("expected terraform");
  return JSON.parse(result.files["main.tf.json"] ?? "{}");
};
describe("aws-dynamodb-release", () => {
  it("validates and puts the release role on its own function", () => {
    expect(validateStack(stack)).toEqual([]);
    const view = deriveDeployment(stack);
    const release = view.functions.filter((fn) => fn.roles.includes("release"));
    expect(release).toHaveLength(1);
    expect(release[0]).toMatchObject({ roles: ["release"], http: ["release"] });
    expect(release[0]?.settings).toMatchObject({
      timeoutSec: 120,
      memoryMb: 1024,
    });
  });
  it("grants blob write and delete to the release function and none to the API", () => {
    // Each policy is the blob module's capability policy (the `primary` prefixes, `artifacts/`
    // among them); the module's own tests cover the S3 actions behind each key.
    const functions = generated().module.platform.functions;
    const ref = (capability: string, kind = "blob") =>
      ["$", `{module.${kind}.policies["${capability}"]["primary"]}`].join("");
    expect(functions.release.policies).toEqual([
      ref("read", "store"),
      ref("write", "store"),
      ref("metadata-delete", "store"),
      ref("read"),
      ref("write"),
      ref("delete"),
    ]);
    expect(functions.api.policies).toContain(ref("read"));
    expect(functions.api.policies).not.toContain(ref("write"));
    expect(functions.api.policies).not.toContain(ref("delete"));
    expect(functions.release.policies.join()).not.toMatch(/queue|kv/);
  });
  it("passes the release origin to the module and exposes each role on its own function", () => {
    const platform = generated().module.platform;
    expect(
      platform.functions.api.environment.ERRTRAQ_RELEASE_URL,
    ).toBeUndefined();
    expect(platform.release_public_url).toBe(
      ["$", "{var.RELEASE_URL}"].join(""),
    );
    expect(platform.functions.release.http).toEqual(["release"]);
    expect(platform.functions.api.http).toEqual(["api"]);
  });
  it("outputs release_url", () => {
    expect(stack.platform.infra.module.outputs).toMatchObject({
      release_url: "string",
    });
  });
});
