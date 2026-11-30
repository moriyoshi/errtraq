import { parseIssuerSettings } from "@moriyoshi/errtraq-core";
import { JwksKeySource, verifyJwt } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";

/**
 * The documented recipe for tokens from AWS IAM outbound identity federation (`sts:GetWebIdentityToken`),
 * trusted directly by the API's `issuers` list. There is no real AWS token here: the claims follow
 * AWS's published token structure, signed with a local RS256 key.
 */
const ISSUER = "https://abc123-def456-ghi789-jkl012.tokens.sts.global.api.aws";
const ROLE = "arn:aws:iam::111122223333:role/batch";
const NOW = 1_800_000_000;
const b64 = (bytes: Uint8Array | string) => {
  const raw =
    typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let s = "";
  for (const b of raw) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

async function awsShapedToken(claims: Record<string, unknown>) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "key-id-2",
    use: "sig",
    alg: "RS256",
  };
  const input = `${b64(JSON.stringify({ alg: "RS256", kid: "key-id-2", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(input),
    ),
  );
  return { token: `${input}.${b64(signature)}`, jwk };
}

describe("trusting AWS IAM outbound identity federation tokens directly", () => {
  const entry = {
    issuer: ISSUER,
    audience: "https://errtraq.example.com",
    algorithms: ["RS256"],
    grants: [
      {
        claim: "sub",
        value: ROLE,
        org: "my-org",
        scopes: ["event:read", "event:write"],
      },
    ],
  };
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: "https://errtraq.example.com",
    sub: ROLE,
    iat: NOW,
    exp: NOW + 300,
    jti: "xyz123",
    "https://sts.amazonaws.com/": {
      aws_account: "111122223333",
      source_region: "eu-west-1",
      principal_id: ROLE,
    },
    ...extra,
  });

  it("is a plain issuers entry: RS256, the account issuer URL, a grant on sub", async () => {
    const settings = parseIssuerSettings(entry);
    expect(settings).toMatchObject({
      issuer: ISSUER,
      algorithms: ["RS256"],
      grants: [{ claim: "sub", value: ROLE, org: "my-org" }],
    });
    const { token, jwk } = await awsShapedToken(claims());
    const verified = await verifyJwt(
      token,
      new JwksKeySource({ jwks: { keys: [jwk as Record<string, unknown>] } }),
      {
        algorithms: settings.algorithms ?? ["RS256"],
        issuer: settings.issuer,
        audience: settings.audience,
        now: () => NOW,
        maxLifetimeSec: 3600,
      },
    );
    expect(verified.claims.sub).toBe(ROLE);
  });

  it("rejects a token for another audience or issuer", async () => {
    const settings = parseIssuerSettings(entry);
    for (const extra of [
      { aud: "https://other.example.com" },
      { iss: "https://zzz.tokens.sts.global.api.aws" },
    ]) {
      const { token, jwk } = await awsShapedToken(claims(extra));
      await expect(
        verifyJwt(
          token,
          new JwksKeySource({
            jwks: { keys: [jwk as Record<string, unknown>] },
          }),
          {
            algorithms: ["RS256"],
            issuer: settings.issuer,
            audience: settings.audience,
            now: () => NOW,
            maxLifetimeSec: 3600,
          },
        ),
      ).rejects.toThrow();
    }
  });

  it("cannot use ES384, which AWS offers beside RS256 and the verifier does not support", () => {
    expect(() =>
      parseIssuerSettings({ ...entry, algorithms: ["ES384"] }),
    ).toThrow();
  });
});
