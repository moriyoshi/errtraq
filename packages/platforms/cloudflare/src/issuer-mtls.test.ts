import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { cloudflareClientCertificate, createIssuerFetch } from "./issuer.js";

const ORIGIN = "https://tokens.example.com";
const FP = "ab".repeat(32);

const tlsClientAuth = (patch: Record<string, string> = {}) => ({
  certPresented: "1",
  certVerified: "SUCCESS",
  certRevoked: "0",
  certSubjectDNRFC2253: "CN=ci,O=Acme",
  certIssuerDNRFC2253: "CN=Acme CA",
  certFingerprintSHA256: FP.toUpperCase(),
  certNotBefore: "Dec 22 19:39:00 2018 GMT",
  certNotAfter: "Dec 22 19:39:00 2099 GMT",
  ...patch,
});
function withCf(
  url: string,
  init: RequestInit,
  auth: Record<string, string> | undefined,
): Request {
  const request = new Request(url, init);
  if (auth !== undefined)
    Object.defineProperty(request, "cf", { value: { tlsClientAuth: auth } });
  return request;
}

async function issuer() {
  const key = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(key.privateJwk)),
    publicJwk: key.publicJwks.keys[0],
  };
  return createIssuerFetch({
    signer,
    config: JSON.stringify({
      issuer: "errtraq:test",
      audience: "errtraq",
      apiMaxLifetimeSec: 86_400,
      tokenIssuer: {
        publicUrl: ORIGIN,
        clients: [
          {
            id: "pki",
            org: "acme",
            scopes: ["event:read"],
            auth: { method: "tls_client_auth", subjectDn: "CN=ci,O=Acme" },
          },
          {
            id: "pki-san",
            org: "acme",
            scopes: ["event:read"],
            auth: { method: "tls_client_auth", sanDns: "ci.acme.test" },
          },
          {
            id: "pinned",
            org: "acme",
            scopes: ["event:read"],
            auth: {
              method: "self_signed_tls_client_auth",
              certificateSha256: [FP],
            },
          },
        ],
      },
    }),
  });
}
const form = (clientId: string, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: `grant_type=client_credentials&client_id=${clientId}`,
});

describe("Cloudflare issuer mTLS (request.cf.tlsClientAuth)", () => {
  it("issues a token for an edge-verified certificate with the configured subject", async () => {
    const fetchIssuer = await issuer();
    const res = await fetchIssuer(
      withCf(`${ORIGIN}/token`, form("pki"), tlsClientAuth()),
    );
    expect(res.status).toBe(200);
  });
  it("accepts a pinned fingerprint (any case, with colons)", async () => {
    const fetchIssuer = await issuer();
    const res = await fetchIssuer(
      withCf(
        `${ORIGIN}/token`,
        form("pinned"),
        tlsClientAuth({
          certVerified: "FAILED:self signed",
          certFingerprintSHA256: FP.toUpperCase().replace(/(..)(?!$)/g, "$1:"),
        }),
      ),
    );
    expect(res.status).toBe(200);
  });
  it.each([
    [
      "failed verification",
      { certVerified: "FAILED:unable to get local issuer certificate" },
    ],
    ["no verdict", { certVerified: "NONE" }],
    ["revoked", { certRevoked: "1" }],
    ["wrong subject", { certSubjectDNRFC2253: "CN=other,O=Acme" }],
    ["expired", { certNotAfter: "Dec 22 19:39:00 2019 GMT" }],
    ["no certificate", { certPresented: "0" }],
  ])("refuses %s", async (_name, patch) => {
    const fetchIssuer = await issuer();
    const res = await fetchIssuer(
      withCf(`${ORIGIN}/token`, form("pki"), tlsClientAuth(patch)),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "invalid_client",
      error_description: "Client authentication failed",
    });
  });
  it("never matches a SAN entry (the edge reports none)", async () => {
    const fetchIssuer = await issuer();
    const res = await fetchIssuer(
      withCf(`${ORIGIN}/token`, form("pki-san"), tlsClientAuth()),
    );
    expect(res.status).toBe(401);
  });
  it("ignores forwarded certificate headers when the edge reports no certificate", async () => {
    const fetchIssuer = await issuer();
    const res = await fetchIssuer(
      withCf(
        `${ORIGIN}/token`,
        form("pki", {
          "x-ssl-client-verify": "SUCCESS",
          "x-ssl-client-s-dn": "CN=ci,O=Acme",
        }),
        undefined,
      ),
    );
    expect(res.status).toBe(401);
  });
  it("reads nothing from a Request without cf", () => {
    expect(cloudflareClientCertificate(new Request(ORIGIN))).toBeUndefined();
  });
});
