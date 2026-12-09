import { deriveDeployment, validateStack } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import stack from "./cloudflare-release.js";

const view = deriveDeployment(stack);
const fn = (id: string) => {
  const found = view.functions.find((item) => item.id === id);
  if (!found) throw new Error(`No function ${id}`);
  return found;
};
const names = (items: { binding: { name: string } }[]) =>
  items.map((item) => item.binding.name).sort();
const generated = () => {
  const result = generate(stack, {
    outputDirectory: "infra/generated/cloudflare-release",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      view.functions.map((item) => [item.id, `build/${item.id}.mjs`]),
    ),
    buildValues: {},
  });
  if (result.kind !== "terraform") throw new Error("expected terraform");
  return JSON.parse(result.files["main.tf.json"] ?? "{}");
};
describe("cloudflare-release", () => {
  it("validates and puts the release role on its own Worker", () => {
    expect(validateStack(stack)).toEqual([]);
    const release = view.functions.filter((item) =>
      item.roles.includes("release"),
    );
    expect(release).toHaveLength(1);
    expect(release[0]).toMatchObject({ roles: ["release"], http: ["release"] });
  });
  it("gives the release Worker the store and R2 bindings and no queue or KV", () => {
    const release = fn("release");
    expect(names(release.platformBindings)).toEqual([
      "ERRTRAQ_BLOB_R2",
      "ERRTRAQ_STORE_D1",
    ]);
    // Bindings are whole-resource on Workers: the API keeps the R2 binding, so the split is about
    // the host and the store grants, not the R2 grant.
    expect(names(fn("api").platformBindings)).toContain("ERRTRAQ_BLOB_R2");
  });
  it("routes the release Worker on its own host, outputs release_url and leaves the API's inputs alone", () => {
    const platform = generated().module.platform;
    expect(platform.functions.release.exposure).toEqual({
      kind: "custom_domain",
      hostname: "release.example.com",
      zone_id: "fedcba9876543210fedcba9876543210",
    });
    expect(platform.functions.release.http).toEqual(["release"]);
    expect(platform.functions.api.exposure.hostname).toBe("api.example.com");
    expect(platform.functions.api.vars.ERRTRAQ_RELEASE_URL).toBeUndefined();
    expect(stack.platform.infra.module.outputs).toMatchObject({
      release_url: "string",
    });
  });
});
