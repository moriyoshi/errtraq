import { env, generateErrtraqKeyPair, variable } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { create } from "./runtime.js";
import {
  infra,
  manifest,
  SIGNER_SECRET_BINDING,
  secretSigner,
} from "./stack.js";

describe("signer-secret stack selection", () => {
  it("has no module of its own and the one secret binding", () => {
    const selection = secretSigner({ secret: variable("SIGNER_SECRET") });
    expect(selection.existing).toEqual({});
    expect(selection.infra.module).toMatchObject({
      provider: "local",
      outputs: {},
    });
    expect(selection.infra.bindings).toEqual([
      {
        name: SIGNER_SECRET_BINDING,
        kind: "secret",
        purpose: "primary",
        value: variable("SIGNER_SECRET"),
      },
    ]);
    expect(selection.config).toEqual({ secretDelivery: "identifier" });
    // The shared descriptor carries no binding: only a selection that names its secret does.
    expect(infra.bindings).toEqual([]);
    expect(manifest.kind).toBe("signer");
  });
  it("delivers the value itself for a runtime environment reference (a Workers secret)", () => {
    const selection = secretSigner({ secret: env("ERRTRAQ_SIGNER_JWK") });
    expect(selection.config).toEqual({ secretDelivery: "value" });
    expect(selection.infra.bindings[0]).toMatchObject({
      secretDelivery: "value",
    });
  });
  it("refuses a literal: the key never appears in a stack file", () => {
    expect(() => secretSigner({ secret: '{"kty":"EC"}' as never })).toThrow(
      /variable or a runtime env reference/,
    );
  });
});

describe("signer-secret deployed runtime", () => {
  it("reads the key text from a value binding", async () => {
    const pair = await generateErrtraqKeyPair();
    const signer = await create({
      config: { secretDelivery: "value" },
      bindings: { [SIGNER_SECRET_BINDING]: JSON.stringify(pair.privateJwk) },
      dependencies: {},
    });
    expect(signer.kid).toBe(pair.privateJwk.kid);
    expect(await signer.sign(new TextEncoder().encode("a.b"))).toHaveLength(64);
  });
  it("reads the key through the secret source from an identifier binding", async () => {
    const pair = await generateErrtraqKeyPair();
    const reads: string[] = [];
    const signer = await create({
      config: { secretDelivery: "identifier" },
      bindings: {
        [SIGNER_SECRET_BINDING]: "arn:aws:secretsmanager:x:1:secret:k",
      },
      dependencies: {},
      secretSource: {
        read: async (id) => {
          reads.push(id);
          return JSON.stringify(pair.privateJwk);
        },
      },
    });
    expect(reads).toEqual(["arn:aws:secretsmanager:x:1:secret:k"]);
    expect(signer.kid).toBe(pair.privateJwk.kid);
  });
  it("fails without the binding or, for an identifier, without a secret source", async () => {
    await expect(
      create({ config: {}, bindings: {}, dependencies: {} }),
    ).rejects.toThrow(/binding/);
    await expect(
      create({
        config: { secretDelivery: "identifier" },
        bindings: { [SIGNER_SECRET_BINDING]: "id" },
        dependencies: {},
      }),
    ).rejects.toThrow(/secret source/);
  });
});
