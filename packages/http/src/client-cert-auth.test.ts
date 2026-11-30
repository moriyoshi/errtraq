import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import {
  type ClientCertificate,
  dnFromOpenSsl,
  normalizeDn,
} from "./client-cert-auth.js";
import { createIssuerApp } from "./issuer-app.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens.example.com";
const PINNED = "ab".repeat(32);

const GOOD: ClientCertificate = {
  chainVerified: true,
  subjectDn: "CN=ci,O=Acme",
  issuerDn: "CN=Acme CA",
  sanDns: ["ci.acme.test"],
  sanUris: ["spiffe://acme/ci"],
  fingerprintSha256: "CD".repeat(32),
  notBefore: NOW - 3600,
  notAfter: NOW + 3600,
};

async function setup(
  cert: () => ClientCertificate | undefined,
  options: { withSource?: boolean } = {},
) {
  const key = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(key.privateJwk)),
    publicJwk: key.publicJwks.keys[0],
  };
  const lines: { message: string; fields: unknown }[] = [];
  const settings = parseTokenIssuerSettings({
    publicUrl: ORIGIN,
    clients: [
      {
        id: "pki",
        org: "acme",
        scopes: ["event:read"],
        auth: {
          method: "tls_client_auth",
          subjectDn: "CN=ci,O=Acme",
          issuerDn: "CN=Acme CA",
        },
      },
      {
        id: "pki-san",
        org: "acme",
        scopes: ["event:read"],
        auth: { method: "tls_client_auth", sanUri: "spiffe://acme/ci" },
      },
      {
        id: "pinned",
        org: "acme",
        scopes: ["event:read"],
        auth: {
          method: "self_signed_tls_client_auth",
          certificateSha256: [PINNED, "cd".repeat(32)],
        },
      },
    ],
  });
  const log = (message: string, fields?: unknown) =>
    lines.push({ message, fields });
  const app = createIssuerApp({
    settings,
    signer,
    issuer: "errtraq:demo",
    audience: "errtraq",
    now: () => NOW,
    logger: { info: log, warn: log, error: log },
    ...(options.withSource === false ? {} : { peerCertificate: cert }),
  });
  const post = (
    body: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    app.request(`${ORIGIN}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", ...body }),
    });
  return { app, post, lines };
}
const GENERIC = {
  error: "invalid_client",
  error_description: "Client authentication failed",
};

describe("tls_client_auth", () => {
  it("accepts a verified chain with the configured subject and issuer, logging the fingerprint only", async () => {
    const t = await setup(() => GOOD);
    const res = await t.post({ client_id: "pki" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.scope).toBe("event:read");
    const audit = JSON.stringify(t.lines);
    expect(audit).toContain("cd".repeat(32));
    expect(audit).not.toContain("BEGIN CERTIFICATE");
  });
  it("matches a SAN entry", async () => {
    const t = await setup(() => GOOD);
    expect((await t.post({ client_id: "pki-san" })).status).toBe(200);
  });
  it("refuses a chain the platform did not verify", async () => {
    const t = await setup(() => ({ ...GOOD, chainVerified: false }));
    const res = await t.post({ client_id: "pki" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(GENERIC);
  });
  it.each([
    ["wrong subject", { subjectDn: "CN=other,O=Acme" }],
    ["wrong issuer", { issuerDn: "CN=Other CA" }],
    ["expired", { notAfter: NOW - 1 }],
    ["not yet valid", { notBefore: NOW + 60 }],
  ])("refuses %s with the generic error", async (_name, patch) => {
    const t = await setup(() => ({ ...GOOD, ...patch }));
    const res = await t.post({ client_id: "pki" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(GENERIC);
  });
  it("refuses a wrong SAN", async () => {
    const t = await setup(() => ({ ...GOOD, sanUris: ["spiffe://evil/ci"] }));
    expect((await t.post({ client_id: "pki-san" })).status).toBe(401);
  });
  it("refuses when there is no certificate, or no client_id", async () => {
    const none = await setup(() => undefined);
    expect((await none.post({ client_id: "pki" })).status).toBe(401);
    const t = await setup(() => GOOD);
    expect((await t.post({})).status).toBe(401);
    expect((await t.post({ client_id: "nobody" })).status).toBe(401);
  });
  it("never trusts a forwarded certificate header", async () => {
    const t = await setup(() => undefined);
    const res = await t.post(
      { client_id: "pki" },
      {
        "x-forwarded-client-cert": `Subject="CN=ci,O=Acme";Hash=${"cd".repeat(32)}`,
        "x-ssl-client-verify": "SUCCESS",
        "x-ssl-client-s-dn": "CN=ci,O=Acme",
        "x-amzn-mtls-clientcert": "-----BEGIN CERTIFICATE-----",
        "ssl-client-cert": "x",
      },
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(GENERIC);
  });
  it("does not let a valid PKI certificate stand in for a pinned client, nor a pin for a PKI client", async () => {
    const t = await setup(() => ({
      ...GOOD,
      fingerprintSha256: "ee".repeat(32),
    }));
    expect((await t.post({ client_id: "pinned" })).status).toBe(401);
    const pinned = await setup(() => ({
      chainVerified: false,
      fingerprintSha256: PINNED,
    }));
    expect((await pinned.post({ client_id: "pki" })).status).toBe(401);
  });
});

describe("self_signed_tls_client_auth", () => {
  it("accepts a pinned thumbprint, with or without a verified chain", async () => {
    const t = await setup(() => ({
      ...GOOD,
      chainVerified: false,
      fingerprintSha256: PINNED.toUpperCase().replace(/(..)(?!$)/g, "$1:"),
    }));
    expect((await t.post({ client_id: "pinned" })).status).toBe(200);
  });
  it("refuses an unregistered or expired certificate", async () => {
    const other = await setup(() => ({
      ...GOOD,
      fingerprintSha256: "ee".repeat(32),
    }));
    expect((await other.post({ client_id: "pinned" })).status).toBe(401);
    const old = await setup(() => ({
      ...GOOD,
      fingerprintSha256: PINNED,
      notAfter: NOW - 5,
    }));
    expect((await old.post({ client_id: "pinned" })).status).toBe(401);
  });
});

describe("mTLS wiring", () => {
  it("cannot start without a verified certificate source", async () => {
    await expect(setup(() => GOOD, { withSource: false })).rejects.toThrow(
      /supplies no verified client certificate/,
    );
  });
  it("advertises the methods and states that tokens are not certificate bound", async () => {
    const t = await setup(() => GOOD);
    const meta = (await (
      await t.app.request(`${ORIGIN}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(meta.token_endpoint_auth_methods_supported).toEqual(
      expect.arrayContaining([
        "tls_client_auth",
        "self_signed_tls_client_auth",
      ]),
    );
    expect(meta.tls_client_certificate_bound_access_tokens).toBe(false);
  });
  it("normalizes DNs", () => {
    expect(normalizeDn("cn=ci , O=Acme")).toBe("CN=ci,O=Acme");
    expect(dnFromOpenSsl("O=Acme\nCN=ci")).toBe("CN=ci,O=Acme");
    expect(normalizeDn("CN=a\\,b,O=Acme")).toBe("CN=a\\,b,O=Acme");
  });
});
