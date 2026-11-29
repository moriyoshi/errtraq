import { mintErrtraqJwt, thumbprintKid } from "@moriyoshi/errtraq-core";
import { GcpAuthError, type TokenSource } from "@moriyoshi/errtraq-gcp-auth";
import {
  createFakeGcpKms,
  tokenSignerContract,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { create, manifest } from "./index.js";

const VERSION =
  "projects/example/locations/europe-west1/keyRings/errtraq/cryptoKeys/issuer/cryptoKeyVersions/1";
const tokens: TokenSource = {
  getAccessToken: async () => "access-token",
  getIdToken: async () => "id-token",
};
const options = (fetch: typeof globalThis.fetch) => ({
  tokens,
  fetch,
  sleep: async () => {},
});

tokenSignerContract("signer-gcp-kms (fake Cloud KMS)", async () => {
  const kms = await createFakeGcpKms({ keyVersion: VERSION });
  const signer = await create({ keyVersion: VERSION }, options(kms.fetch));
  return { signer, publicJwk: signer.publicJwk };
});

describe("signer-gcp-kms", () => {
  it("declares its manifest and uses the public key thumbprint as kid", async () => {
    expect(manifest).toMatchObject({ id: "signer-gcp-kms", kind: "signer" });
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    const signer = await create({ keyVersion: VERSION }, options(kms.fetch));
    expect(signer.kid).toBe(await thumbprintKid(signer.publicJwk));
  });
  it("calls getPublicKey, then asymmetricSign with the SHA-256 digest, never the message", async () => {
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    const signer = await create({ keyVersion: VERSION }, options(kms.fetch));
    const input = new TextEncoder().encode("header.payload");
    await signer.sign(input);
    expect(
      kms.requests.map(
        (r) =>
          `${r.method} ${new URL(r.url).pathname.replace(`/v1/${VERSION}`, "")}`,
      ),
    ).toEqual(["GET /publicKey", "POST :asymmetricSign"]);
    expect(kms.requests[1]?.headers.get("authorization")).toBe(
      "Bearer access-token",
    );
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
    expect(kms.requests[1]?.body).toEqual({
      digest: { sha256: btoa(String.fromCharCode(...digest)) },
    });
    expect(JSON.stringify(kms.requests[1]?.body)).not.toContain(
      btoa("header.payload"),
    );
  });
  it("validates the key version name and the key algorithm", async () => {
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    await expect(
      create(
        { keyVersion: "projects/example/locations/x/keyRings/r/cryptoKeys/k" },
        options(kms.fetch),
      ),
    ).rejects.toThrow();
    const rsa = await createFakeGcpKms({
      keyVersion: VERSION,
      algorithm: "RSA_SIGN_PKCS1_2048_SHA256",
    });
    await expect(
      create({ keyVersion: VERSION }, options(rsa.fetch)),
    ).rejects.toThrow(/EC_SIGN_P256_SHA256/);
  });
  it("rejects a signature from another key and a corrupted one", async () => {
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    const signer = await create({ keyVersion: VERSION }, options(kms.fetch));
    const input = new TextEncoder().encode("a.b");
    kms.faults.wrongKey = true;
    await expect(signer.sign(input)).rejects.toThrow(/does not verify/);
    kms.faults.wrongKey = false;
    kms.faults.corrupt = true;
    await expect(signer.sign(input)).rejects.toThrow(
      /does not verify|Malformed/,
    );
  });
  it("retries transient failures and classifies the others", async () => {
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    const signer = await create({ keyVersion: VERSION }, options(kms.fetch));
    let failures = 2;
    const flaky: typeof fetch = async (input, init) => {
      if (failures-- > 0) return new Response("{}", { status: 503 });
      return kms.fetch(input, init);
    };
    const resilient = await create({ keyVersion: VERSION }, options(flaky));
    expect(await resilient.sign(new TextEncoder().encode("a.b"))).toHaveLength(
      64,
    );
    kms.faults.failWith = {
      status: 403,
      body: { error: { status: "PERMISSION_DENIED", message: "access-token" } },
    };
    const denied = await signer.sign(new Uint8Array(1)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(denied).toBeInstanceOf(GcpAuthError);
    expect(denied).toMatchObject({ code: "denied", status: 403 });
    expect((denied as Error).message).not.toContain("access-token");
    kms.faults.failWith = { status: 503, body: {} };
    await expect(signer.sign(new Uint8Array(1))).rejects.toMatchObject({
      code: "unavailable",
    });
  });
  it("mints a JWT through the signer", async () => {
    const kms = await createFakeGcpKms({ keyVersion: VERSION });
    const signer = await create({ keyVersion: VERSION }, options(kms.fetch));
    const token = await mintErrtraqJwt({
      signer,
      issuer: "errtraq:demo",
      org: "org",
    });
    expect(JSON.parse(atob(token.split(".")[0] as string))).toMatchObject({
      kid: signer.kid,
    });
  });
});
