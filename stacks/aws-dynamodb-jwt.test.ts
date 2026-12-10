import { deriveDeployment, validateStack } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import stack from "./aws-dynamodb-jwt.js";

const artifactPaths = Object.fromEntries(
  ["ingest", "api", "consumer", "record", "cron"].map((id) => [
    id,
    `../../dist/aws-dynamodb-jwt/${id}/bundle.zip`,
  ]),
);

describe("aws-dynamodb-jwt", () => {
  it("validates and delivers the issuer key set from the ISSUER_JWKS json variable", () => {
    validateStack(stack);
    deriveDeployment(stack);
    const result = generate(stack, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths,
      buildValues: {},
    });
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const variables = JSON.parse(
      result.files["variables.tf.json"] ?? "{}",
    ).variable;
    // A json variable travels as a string and is checked to hold an object or array.
    expect(variables.ISSUER_JWKS.type).toBe("string");
    expect(variables.ISSUER_JWKS.validation[0].condition).toContain(
      "jsondecode(var.ISSUER_JWKS)",
    );
    const platform = JSON.parse(result.files["main.tf.json"] ?? "{}").module
      .platform;
    expect(platform.auth_config.issuers).toEqual([
      {
        preset: "errtraq",
        issuer: "errtraq:aws-dynamodb-jwt",
        audience: "errtraq",
        jwks: expect.stringContaining("jsondecode(var.ISSUER_JWKS)"),
      },
    ]);
  });
});
