import { describe, expect, it } from "vitest";
import {
  parseTokenIssuerSettings,
  tokenIssuerProblem,
} from "./token-issuer-settings.js";

const client = (auth: unknown) => ({
  id: "ci",
  org: "acme",
  scopes: ["event:read"],
  auth,
});
const settings = (auth: unknown) => ({
  publicUrl: "https://tokens.example.com",
  clients: [client(auth)],
});

describe("mTLS client settings", () => {
  it("accepts tls_client_auth with a subject or a SAN", () => {
    expect(
      parseTokenIssuerSettings(
        settings({
          method: "tls_client_auth",
          subjectDn: "CN=ci,O=Acme",
          issuerDn: "CN=CA",
        }),
      ).clients[0]?.auth,
    ).toEqual({
      method: "tls_client_auth",
      subjectDn: "CN=ci,O=Acme",
      issuerDn: "CN=CA",
    });
    expect(() =>
      parseTokenIssuerSettings(
        settings({ method: "tls_client_auth", sanUri: "spiffe://a/b" }),
      ),
    ).not.toThrow();
  });
  it("refuses an entry that identifies nobody, unknown keys and malformed values", () => {
    for (const auth of [
      { method: "tls_client_auth" },
      { method: "tls_client_auth", issuerDn: "CN=CA" },
      { method: "tls_client_auth", subjectDn: "not a dn" },
      { method: "tls_client_auth", subjectDn: "CN=a", extra: 1 },
      { method: "self_signed_tls_client_auth" },
      { method: "self_signed_tls_client_auth", certificateSha256: [] },
      { method: "self_signed_tls_client_auth", certificateSha256: ["AB"] },
      {
        method: "self_signed_tls_client_auth",
        certificateSha256: ["A".repeat(64)],
      },
    ])
      expect(() => parseTokenIssuerSettings(settings(auth))).toThrow();
  });
  it("accepts pinned thumbprints", () => {
    const hash = "0a".repeat(32);
    expect(
      parseTokenIssuerSettings(
        settings({
          method: "self_signed_tls_client_auth",
          certificateSha256: [hash, hash],
        }),
      ).clients[0]?.auth,
    ).toEqual({
      method: "self_signed_tls_client_auth",
      certificateSha256: [hash],
    });
  });
  it("is off unless a platform that can verify certificates opts in", () => {
    const config = {
      issuers: [{ preset: "errtraq", issuer: "errtraq:x", jwks: { keys: [] } }],
      tokenIssuer: settings({ method: "tls_client_auth", subjectDn: "CN=ci" }),
    };
    expect(tokenIssuerProblem(config)).toMatch(
      /not available on this platform/,
    );
    expect(tokenIssuerProblem(config, { mtls: true })).toBeUndefined();
  });
});
