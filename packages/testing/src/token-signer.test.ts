import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bootstrapProject,
  type ErrtraqPublicJwk,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
  type TokenSigner,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { create as awsKms } from "../../adapters/signer-aws-kms/src/index.js";
import { create as gcpKms } from "../../adapters/signer-gcp-kms/src/index.js";
import { create as secret } from "../../adapters/signer-secret/src/index.js";
import { openSigner } from "../../cli/src/signer.js";
import {
  generateKeys,
  mintToken,
  publicKeysOf,
  publicKeysOfSigner,
} from "../../cli/src/token.js";
import { createFakeAwsKms, createFakeGcpKms } from "./fake-kms.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const AWS_ARN =
  "arn:aws:kms:eu-west-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
const GCP_VERSION =
  "projects/example/locations/europe-west1/keyRings/errtraq/cryptoKeys/issuer/cryptoKeyVersions/1";

/** The API app with the real errtraq-preset verifier, trusting `keys`. */
async function apiTrusting(keys: ErrtraqPublicJwk[], clock = new FakeClock()) {
  const store = new MemoryActiveStore();
  await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  return createApiApp({
    store,
    clock,
    auth: {
      issuers: [
        {
          preset: "errtraq",
          issuer: "errtraq:demo",
          audience: "errtraq",
          jwks: { keys },
          algorithms: ["ES256"],
        },
      ],
    },
  });
}
const stack = { name: "demo", platform: { config: {} } } as never;
const whoami = (app: Awaited<ReturnType<typeof apiTrusting>>, token: string) =>
  app.request("/api/0/", { headers: { authorization: `Bearer ${token}` } });

describe("tokens minted through a TokenSigner verify with the API's errtraq verifier", () => {
  const now = () => Math.floor(Date.now() / 1000);
  async function mintsAndVerifies(
    signer: TokenSigner,
    trusted: ErrtraqPublicJwk,
  ) {
    const app = await apiTrusting(
      [trusted],
      new FakeClock(new Date().toISOString()),
    );
    const token = await mintErrtraqJwt({
      signer,
      issuer: "errtraq:demo",
      org: "org",
      scopes: ["event:read"],
      subject: "ci",
      now: now(),
    });
    const response = await whoami(app, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      auth: { scopes: ["event:read"] },
      user: { id: "ci" },
    });
    return { app, token };
  }

  it("signer-secret", async () => {
    const pair = await generateErrtraqKeyPair();
    const signer = await secret({}, { jwk: JSON.stringify(pair.privateJwk) });
    await mintsAndVerifies(signer, signer.publicJwk);
  });
  it("signer-aws-kms against the fake KMS", async () => {
    const kms = await createFakeAwsKms({ keyArn: AWS_ARN });
    const signer = await awsKms(
      { keyId: AWS_ARN },
      {
        credentials: () => ({ accessKeyId: "AKID", secretAccessKey: "s" }),
        fetch: kms.fetch,
      },
    );
    await mintsAndVerifies(signer, signer.publicJwk);
  });
  it("signer-gcp-kms against the fake Cloud KMS", async () => {
    const kms = await createFakeGcpKms({ keyVersion: GCP_VERSION });
    const signer = await gcpKms(
      { keyVersion: GCP_VERSION },
      {
        tokens: {
          getAccessToken: async () => "t",
          getIdToken: async () => "i",
        },
        fetch: kms.fetch,
      },
    );
    await mintsAndVerifies(signer, signer.publicJwk);
  });
  it("a token signed by a key the issuer does not trust is a 401", async () => {
    const kms = await createFakeAwsKms({ keyArn: AWS_ARN });
    const signer = await awsKms(
      { keyId: AWS_ARN },
      {
        credentials: () => ({ accessKeyId: "AKID", secretAccessKey: "s" }),
        fetch: kms.fetch,
      },
    );
    const other = await generateErrtraqKeyPair();
    const app = await apiTrusting(
      [{ ...other.publicJwks.keys[0], kid: signer.kid }],
      new FakeClock(new Date().toISOString()),
    );
    const token = await mintErrtraqJwt({
      signer,
      issuer: "errtraq:demo",
      org: "org",
      now: now(),
    });
    expect((await whoami(app, token)).status).toBe(401);
  });
});

describe("errtraq token mint --signer and keys public --signer", () => {
  const env = (extra: Record<string, string> = {}) => ({
    AWS_ACCESS_KEY_ID: "AKID",
    AWS_SECRET_ACCESS_KEY: "secret",
    AWS_REGION: "eu-west-1",
    ...extra,
  });

  it("aws-kms:<arn> mints a token the API accepts, and its public JWK carries the same kid", async () => {
    const kms = await createFakeAwsKms({ keyArn: AWS_ARN });
    const signer = await openSigner(`aws-kms:${AWS_ARN}`, env(), {
      fetch: kms.fetch,
    });
    const jwks = JSON.parse(publicKeysOfSigner(signer)) as {
      keys: ErrtraqPublicJwk[];
    };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({
      kty: "EC",
      crv: "P-256",
      alg: "ES256",
      kid: signer.kid,
    });
    expect(JSON.stringify(jwks)).not.toMatch(/"d"/);
    const clock = new FakeClock(new Date().toISOString());
    const minted = await mintToken({
      signer,
      stack,
      org: "org",
      scopes: ["event:read"],
      ttl: "30m",
    });
    const app = await apiTrusting(jwks.keys, clock);
    expect((await whoami(app, minted.token)).status).toBe(200);
    const header = JSON.parse(atob(minted.token.split(".")[0] as string));
    expect(header.kid).toBe(jwks.keys[0]?.kid);
    // The operator's credentials signed the KMS calls; nothing but the public key was returned.
    expect(
      kms.requests.every((r) =>
        r.headers.get("authorization")?.includes("Credential=AKID/"),
      ),
    ).toBe(true);
  });

  it("gcp-kms:<version> mints a token the API accepts (credentials through the metadata server)", async () => {
    const kms = await createFakeGcpKms({ keyVersion: GCP_VERSION });
    const routed: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://metadata.test/"))
        return Response.json({
          access_token: "operator-token",
          expires_in: 3600,
        });
      return kms.fetch(input, init);
    };
    const signer = await openSigner(
      `gcp-kms:${GCP_VERSION}`,
      {
        GCE_METADATA_HOST: "metadata.test",
        CLOUDSDK_CONFIG: "/nonexistent-errtraq-test",
      },
      { fetch: routed, gcp: { homeDirectory: "/nonexistent-errtraq-test" } },
    );
    const minted = await mintToken({
      signer,
      stack,
      org: "org",
      scopes: ["event:read"],
    });
    const app = await apiTrusting(
      [signer.publicJwk],
      new FakeClock(new Date().toISOString()),
    );
    expect((await whoami(app, minted.token)).status).toBe(200);
    expect(
      kms.requests.every(
        (r) => r.headers.get("authorization") === "Bearer operator-token",
      ),
    ).toBe(true);
  });

  it("keeps the --key file path working, with the same output form as the signer path", async () => {
    const root = resolve(".agents-workspace/tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "signer-test-"));
    try {
      const keys = await generateKeys(join(dir, "keys"));
      const fromFile = JSON.parse(await publicKeysOf(keys.privatePath)) as {
        keys: ErrtraqPublicJwk[];
      };
      const minted = await mintToken({
        keyFile: keys.privatePath,
        stack,
        org: "org",
        scopes: ["event:read"],
      });
      const app = await apiTrusting(
        fromFile.keys,
        new FakeClock(new Date().toISOString()),
      );
      expect((await whoami(app, minted.token)).status).toBe(200);
      const secretSigner = await secret(
        {},
        { jwk: await readFile(keys.privatePath, "utf8") },
      );
      expect(JSON.parse(publicKeysOfSigner(secretSigner))).toEqual(fromFile);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies the same lifetime and scope rules to a signer", async () => {
    const kms = await createFakeAwsKms({ keyArn: AWS_ARN });
    const signer = await openSigner(`aws-kms:${AWS_ARN}`, env(), {
      fetch: kms.fetch,
    });
    await expect(
      mintToken({ signer, stack, org: "org", ttl: "2d" }),
    ).rejects.toThrow(/exceeds the issuer's maxLifetimeSec/);
    await expect(
      mintToken({ signer, stack, org: "org", scopes: ["admin"] }),
    ).rejects.toThrow(/Unknown scope/);
  });

  it("rejects malformed --signer values and unresolved credentials", async () => {
    for (const spec of [
      "",
      "kms:x",
      "aws-kms:",
      "aws-kms",
      "file:/tmp/key",
      "gcp-kms",
    ])
      await expect(openSigner(spec, env())).rejects.toThrow(
        /Invalid --signer value/,
      );
    const kms = await createFakeAwsKms({ keyArn: AWS_ARN });
    await expect(
      openSigner(
        `aws-kms:${AWS_ARN}`,
        { AWS_REGION: "eu-west-1" },
        {
          fetch: kms.fetch,
          aws: {
            credentials: async () => {
              throw new Error("secret profile name");
            },
          },
        },
      ),
    ).rejects.toThrow(/Unable to resolve AWS credentials/);
  });
});
