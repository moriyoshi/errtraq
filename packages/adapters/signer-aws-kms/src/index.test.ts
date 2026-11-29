import { AwsRequestError } from "@moriyoshi/errtraq-aws-signing";
import { mintErrtraqJwt, thumbprintKid } from "@moriyoshi/errtraq-core";
import {
  createFakeAwsKms,
  tokenSignerContract,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { create, manifest } from "./index.js";

const ARN =
  "arn:aws:kms:eu-west-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
  sessionToken: "session",
});
const options = (fetch: typeof globalThis.fetch) => ({
  credentials,
  fetch,
  sleep: async () => {},
});

tokenSignerContract("signer-aws-kms (fake KMS)", async () => {
  const kms = await createFakeAwsKms({ keyArn: ARN });
  const signer = await create({ keyId: ARN }, options(kms.fetch));
  return { signer, publicJwk: signer.publicJwk };
});

describe("signer-aws-kms", () => {
  it("declares its manifest", () => {
    expect(manifest).toMatchObject({ id: "signer-aws-kms", kind: "signer" });
  });
  it("uses the thumbprint of the KMS public key as kid", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    const signer = await create({ keyId: ARN }, options(kms.fetch));
    expect(signer.kid).toBe(await thumbprintKid(signer.publicJwk));
    expect(signer.publicJwk.kid).toBe(signer.kid);
  });
  it("calls GetPublicKey, then Sign with RAW and ECDSA_SHA_256, signed for the kms service", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    const signer = await create({ keyId: ARN }, options(kms.fetch));
    await signer.sign(new TextEncoder().encode("a.b"));
    expect(kms.requests.map((r) => r.headers.get("x-amz-target"))).toEqual([
      "TrentService.GetPublicKey",
      "TrentService.Sign",
    ]);
    const sign = kms.requests[1];
    expect(sign?.url).toBe("https://kms.eu-west-1.amazonaws.com/");
    expect(sign?.headers.get("content-type")).toBe(
      "application/x-amz-json-1.1",
    );
    expect(sign?.headers.get("x-amz-security-token")).toBe("session");
    expect(sign?.body).toMatchObject({
      KeyId: ARN,
      MessageType: "RAW",
      SigningAlgorithm: "ECDSA_SHA_256",
      Message: btoa("a.b"),
    });
  });
  it("takes the region from the ARN, then the config, then the environment", async () => {
    const kms = await createFakeAwsKms({ keyArn: "alias/issuer" });
    await create(
      { keyId: "alias/issuer", region: "ap-northeast-1" },
      options(kms.fetch),
    );
    expect(kms.requests[0]?.url).toBe(
      "https://kms.ap-northeast-1.amazonaws.com/",
    );
    await create(
      { keyId: "alias/issuer" },
      { ...options(kms.fetch), environment: { AWS_REGION: "us-east-2" } },
    );
    expect(kms.requests[1]?.url).toBe("https://kms.us-east-2.amazonaws.com/");
    await expect(
      create({ keyId: "alias/issuer" }, options(kms.fetch)),
    ).rejects.toThrow(/region/);
    await expect(
      create({ keyId: ARN, region: "us-east-1" }, options(kms.fetch)),
    ).rejects.toThrow(/differs/);
  });
  it("reads credentials from the environment by default", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    await create(
      { keyId: ARN },
      {
        fetch: kms.fetch,
        environment: { AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" },
      },
    );
    expect(kms.requests[0]?.headers.get("authorization")).toContain(
      "Credential=AKID/",
    );
    await expect(
      create({ keyId: ARN }, { fetch: kms.fetch, environment: {} }),
    ).rejects.toThrow(/kms request failed|Credentials/i);
  });
  it("refuses keys that are not ECC_NIST_P256 SIGN_VERIFY", async () => {
    for (const bad of [
      { keySpec: "ECC_NIST_P384" },
      { keyUsage: "KEY_AGREEMENT" },
    ]) {
      const kms = await createFakeAwsKms({ keyArn: ARN, ...bad });
      await expect(create({ keyId: ARN }, options(kms.fetch))).rejects.toThrow(
        /ECC_NIST_P256/,
      );
    }
  });
  it("rejects a signature from another key and a corrupted one", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    const signer = await create({ keyId: ARN }, options(kms.fetch));
    const input = new TextEncoder().encode("a.b");
    kms.faults.wrongKey = true;
    await expect(signer.sign(input)).rejects.toThrow(/does not verify/);
    kms.faults.wrongKey = false;
    kms.faults.corrupt = true;
    await expect(signer.sign(input)).rejects.toThrow(
      /does not verify|Malformed/,
    );
  });
  it("maps service errors without leaking credentials, and refuses oversize input", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    const signer = await create({ keyId: ARN }, options(kms.fetch));
    kms.faults.failWith = {
      status: 400,
      body: { __type: "AccessDeniedException", message: "AKIDEXAMPLE secret" },
    };
    const failure = await signer.sign(new Uint8Array(3)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(AwsRequestError);
    expect((failure as AwsRequestError).code).toBe("AccessDeniedException");
    expect((failure as Error).message).not.toContain("secret");
    kms.faults.failWith = undefined;
    await expect(signer.sign(new Uint8Array(4097))).rejects.toThrow(
      /RAW message limit/,
    );
    await expect(
      create(
        { keyId: "arn:aws:kms:eu-west-1:123456789012:key/other" },
        options(kms.fetch),
      ),
    ).rejects.toThrow(/NotFoundException/);
  });
  it("mints a JWT through the signer", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    const signer = await create({ keyId: ARN }, options(kms.fetch));
    const token = await mintErrtraqJwt({
      signer,
      issuer: "errtraq:demo",
      org: "org",
    });
    expect(JSON.parse(atob(token.split(".")[0] as string))).toMatchObject({
      alg: "ES256",
      kid: signer.kid,
    });
  });
});
