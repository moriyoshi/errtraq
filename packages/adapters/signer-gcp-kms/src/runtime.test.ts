import { createFakeGcpKms } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "./runtime.js";
import {
  existingGcpKmsSigner,
  gcpKmsSigner,
  infra,
  manifest,
  SIGNER_KEY_BINDING,
} from "./stack.js";

const VERSION =
  "projects/example/locations/europe-west1/keyRings/errtraq/cryptoKeys/issuer/cryptoKeyVersions/1";
afterEach(() => vi.unstubAllGlobals());

describe("signer-gcp-kms existing key selection", () => {
  it("provisions nothing, asks the platform for no credential feature and delivers the key version to the issuer as a value secret", () => {
    const selection = existingGcpKmsSigner();
    expect(selection.existing).toEqual({});
    expect(selection.manifest).toMatchObject({
      kind: "signer",
      requires: [],
      adapterAuthorization: "secret-binding",
    });
    expect(selection.infra.module).toMatchObject({
      provider: "local",
      component: "signer-gcp-kms-existing",
    });
    expect(selection.infra.capabilities).toEqual({ sign: { primary: null } });
    expect(selection.infra.bindings[0]).toMatchObject({
      name: SIGNER_KEY_BINDING,
      kind: "secret",
      secretDelivery: "value",
    });
    expect(selection.runtimeModule).toBe(
      "@moriyoshi/errtraq-signer-gcp-kms/runtime",
    );
    expect(
      selection.manifest.configSchema.safeParse({ projectId: "example" })
        .success,
    ).toBe(false);
  });
});

describe("signer-gcp-kms stack selection", () => {
  it("is a signer selection that needs ambient credentials and the google provider module", () => {
    const selection = gcpKmsSigner({
      projectId: "example-project",
      location: "europe-west1",
    });
    expect(selection.manifest).toBe(manifest);
    expect(manifest).toMatchObject({
      kind: "signer",
      requires: ["ambient-credentials"],
    });
    expect(infra.module).toMatchObject({
      provider: "google",
      component: "kms-signing-key",
    });
    expect(infra.module.outputs).toMatchObject({ public_jwks: "json" });
  });
  it("grants the one sign binding and delivers the key version as a binding of that purpose only", () => {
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
  });
  it("needs the project and the location, and never a key version", () => {
    expect(manifest.configSchema.safeParse({}).success).toBe(false);
    expect(
      manifest.configSchema.safeParse({
        projectId: "example-project",
        location: "europe-west1",
        keyVersion: VERSION,
      }).success,
    ).toBe(false);
    expect(
      manifest.configSchema.safeParse({
        projectId: "example-project",
        location: "europe-west1",
      }).success,
    ).toBe(true);
  });
});

describe("signer-gcp-kms deployed runtime", () => {
  it("signs with the key version named by the binding, with a metadata server token", async () => {
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" || input instanceof URL ? input : input.url,
        );
        if (url.hostname === "metadata.google.internal")
          return Response.json({
            access_token: "metadata-token",
            expires_in: 3600,
          });
        return kms.fetch(input, init);
      },
    );
    const signer = await create({
      config: { projectId: "example-project", location: "europe-west1" },
      bindings: { [SIGNER_KEY_BINDING]: VERSION },
      dependencies: {},
    });
    expect(await signer.sign(new TextEncoder().encode("a.b"))).toHaveLength(64);
    expect(kms.requests[0]?.headers.get("authorization")).toBe(
      "Bearer metadata-token",
    );
  });
  it("refuses to start without the key binding", async () => {
    await expect(
      create({
        config: { projectId: "example-project", location: "europe-west1" },
        bindings: {},
        dependencies: {},
      }),
    ).rejects.toThrow(/binding/);
  });
});
