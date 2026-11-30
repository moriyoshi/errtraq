import { createFakeAwsKms } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "./runtime.js";
import {
  awsKmsSigner,
  existingAwsKmsSigner,
  infra,
  manifest,
  SIGNER_KEY_BINDING,
} from "./stack.js";

const ARN =
  "arn:aws:kms:eu-west-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
afterEach(() => vi.unstubAllGlobals());

describe("signer-aws-kms stack selection", () => {
  it("is a signer selection that needs AWS credentials and the aws provider module", () => {
    const selection = awsKmsSigner();
    expect(selection.manifest).toBe(manifest);
    expect(manifest).toMatchObject({
      kind: "signer",
      requires: ["aws-credentials"],
    });
    expect(selection.runtimeModule).toBe(
      "@moriyoshi/errtraq-signer-aws-kms/runtime",
    );
    expect(infra.module).toMatchObject({
      provider: "aws",
      component: "kms-signing-key",
    });
  });
  it("grants the one sign policy and delivers the key id as a binding of that purpose only", () => {
    expect(Object.keys(infra.capabilities)).toEqual(["sign"]);
    expect(infra.capabilities.sign?.primary).toMatchObject({
      name: "policies",
      path: ["sign", "primary"],
    });
    expect(infra.bindings).toHaveLength(1);
    expect(infra.bindings[0]).toMatchObject({
      name: SIGNER_KEY_BINDING,
      kind: "env",
      purpose: "primary",
    });
    expect(infra.module.outputs).toMatchObject({ public_jwks: "json" });
  });
  it("takes no key id in the stack: the module creates the key", () => {
    expect(manifest.configSchema.safeParse({ keyId: ARN }).success).toBe(false);
    expect(manifest.configSchema.safeParse({}).success).toBe(true);
  });
});

describe("signer-aws-kms existing key selection", () => {
  it("provisions nothing, requires no platform credential feature and delivers the key id to the issuer as a value secret", () => {
    const selection = existingAwsKmsSigner({ region: "eu-west-1" });
    expect(selection.existing).toEqual({});
    expect(selection.manifest).toMatchObject({
      kind: "signer",
      requires: [],
      adapterAuthorization: "secret-binding",
    });
    expect(selection.infra.module).toMatchObject({
      provider: "local",
      component: "signer-aws-kms-existing",
    });
    expect(selection.infra.capabilities).toEqual({ sign: { primary: null } });
    expect(selection.infra.bindings).toHaveLength(1);
    expect(selection.infra.bindings[0]).toMatchObject({
      name: SIGNER_KEY_BINDING,
      kind: "secret",
      secretDelivery: "value",
    });
    expect(selection.runtimeModule).toBe(
      "@moriyoshi/errtraq-signer-aws-kms/runtime-node",
    );
    expect(
      selection.manifest.configSchema.safeParse({ deletionWindowDays: 7 })
        .success,
    ).toBe(false);
  });
});

describe("signer-aws-kms deployed runtime", () => {
  it("signs with the key named by the binding, using the function's own credentials", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    vi.stubGlobal("fetch", kms.fetch);
    const signer = await create({
      config: {},
      bindings: { [SIGNER_KEY_BINDING]: ARN },
      dependencies: {},
      environment: {
        AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_SESSION_TOKEN: "session",
      },
    });
    const signature = await signer.sign(new TextEncoder().encode("a.b"));
    expect(signature).toHaveLength(64);
    expect(kms.requests[0]?.body).toMatchObject({ KeyId: ARN });
    expect(kms.requests[0]?.headers.get("x-amz-security-token")).toBe(
      "session",
    );
  });
  it("refuses to start without the key binding", async () => {
    await expect(
      create({ config: {}, bindings: {}, dependencies: {} }),
    ).rejects.toThrow(/binding/);
  });
});
