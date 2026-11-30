import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import {
  issueCertificate,
  type TestCertificate,
} from "@moriyoshi/errtraq-testing/x509";
import { afterEach, describe, expect, it } from "vitest";
import { createRoleRuntime } from "./app.js";
import { createIssuerHandler } from "./issuer-handler.js";
import { issuerTls, issuerTlsFromEnvironment } from "./issuer-tls.js";
import { createServer, type RunningServer } from "./server.js";
import { ISSUER_TLS_ENV } from "./stack.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createNetServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? done(address.port)
          : fail(new Error("no port")),
      );
    });
  });
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}
/** A real TLS handshake on loopback, presenting `client` when given and trusting `ca` only. */
function postToken(
  port: number,
  ca: TestCertificate,
  form: Record<string, string>,
  client?: TestCertificate,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((done, fail) => {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      ...form,
    }).toString();
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/token",
        method: "POST",
        ca: ca.pem,
        servername: "localhost",
        ...(client ? { cert: client.pem, key: client.keyPem } : {}),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          done({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          }),
        );
      },
    );
    req.once("error", fail);
    req.end(body);
  });
}

const running: RunningServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

const pki = (ca: TestCertificate, name: string) =>
  issueCertificate({
    subject: [`CN=${name}`],
    issuer: ca,
    san: { dns: ["localhost"] },
  });

async function files(
  dir: string,
  ca: TestCertificate,
  server: TestCertificate,
) {
  for (const [name, text] of [
    ["tls.crt", server.pem],
    ["tls.key", server.keyPem],
    ["ca.crt", ca.pem],
  ] as const)
    await writeFile(join(dir, name), text);
}

async function start(options: { clientCa?: boolean; reloadMs?: number } = {}) {
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "k8s-issuer-mtls-"));
  dirs.push(dir);
  const ca = issueCertificate({ subject: ["CN=Test CA"], ca: true });
  const otherCa = issueCertificate({ subject: ["CN=Other CA"], ca: true });
  const server = pki(ca, "localhost");
  const ci = issueCertificate({
    subject: ["CN=ci", "O=Acme"],
    issuer: ca,
    san: { uri: ["spiffe://acme/ci"] },
  });
  const certs = {
    ca,
    otherCa,
    ci,
    evilCi: issueCertificate({ subject: ["CN=ci", "O=Acme"], issuer: otherCa }),
    expired: issueCertificate({
      subject: ["CN=ci", "O=Acme"],
      issuer: ca,
      notBefore: new Date(Date.now() - 7200_000),
      notAfter: new Date(Date.now() - 3600_000),
    }),
    selfSigned: issueCertificate({ subject: ["CN=pinned"] }),
    unpinned: issueCertificate({ subject: ["CN=pinned"] }),
  };
  await files(dir, ca, server);
  const key = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(key.privateJwk)),
    publicJwk: key.publicJwks.keys[0],
  };
  const config = JSON.stringify({
    issuer: "errtraq:test",
    audience: "errtraq",
    apiMaxLifetimeSec: 86_400,
    tokenIssuer: {
      publicUrl: "https://localhost",
      clients: [
        {
          id: "pki",
          org: "default",
          scopes: ["event:read"],
          auth: {
            method: "tls_client_auth",
            subjectDn: "CN=ci,O=Acme",
            sanUri: "spiffe://acme/ci",
          },
        },
        {
          id: "pinned",
          org: "default",
          scopes: ["event:read"],
          auth: {
            method: "self_signed_tls_client_auth",
            certificateSha256: [certs.selfSigned.fingerprint],
          },
        },
      ],
    },
  });
  // The same environment value the chart delivers, with the files in a temporary directory.
  const tlsConfig = issuerTlsFromEnvironment({
    [ISSUER_TLS_ENV]: JSON.stringify({
      certFile: join(dir, "tls.crt"),
      keyFile: join(dir, "tls.key"),
      ...(options.clientCa === false
        ? {}
        : { clientCaFile: join(dir, "ca.crt") }),
    }),
  });
  if (!tlsConfig) throw new Error("no TLS configuration");
  const tls = await issuerTls(tlsConfig, {
    reloadIntervalMs: options.reloadMs ?? 60_000,
  });
  const runtime = createRoleRuntime({
    roles: ["issuer"],
    http: ["issuer"],
    adapters: {},
    issuer: { signer, config, peerCertificate: tls.peerCertificate },
    logger,
  });
  const fetchHandler = runtime.fetch;
  if (!fetchHandler) throw new Error("the issuer serves nothing");
  const port = await freePort();
  const listener = createServer((r, env) => fetchHandler(r, env), {
    port,
    hostname: "127.0.0.1",
    tls: tls.tls,
  });
  running.push(listener);
  // `serve` listens asynchronously; the first handshake retries until it does.
  await new Promise((done) => setTimeout(done, 100));
  return { port, certs, dir };
}

describe("the Kubernetes issuer terminating TLS itself (design section 4.4.1)", () => {
  it("issues a token to a client whose certificate chains to the mounted CA", async () => {
    const t = await start();
    const reply = await postToken(
      t.port,
      t.certs.ca,
      { client_id: "pki" },
      t.certs.ci,
    );
    expect(reply.status).toBe(200);
    expect(reply.body.scope).toBe("event:read");
    expect(String(reply.body.access_token).split(".")).toHaveLength(3);
  });
  it("issues a token to a pinned self-signed certificate and refuses another one with the same name", async () => {
    const u = await start();
    expect(
      (
        await postToken(
          u.port,
          u.certs.ca,
          { client_id: "pinned" },
          u.certs.selfSigned,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await postToken(
          u.port,
          u.certs.ca,
          { client_id: "pinned" },
          u.certs.unpinned,
        )
      ).status,
    ).toBe(401);
  });
  it("verifies nothing against the system roots when no client CA is mounted", async () => {
    const t = await start({ clientCa: false });
    expect(
      (await postToken(t.port, t.certs.ca, { client_id: "pki" }, t.certs.ci))
        .status,
    ).toBe(401);
  });
  it("refuses a certificate from another CA, an expired one, a wrong client_id and no certificate", async () => {
    const t = await start();
    for (const [form, cert] of [
      [{ client_id: "pki" }, t.certs.evilCi],
      [{ client_id: "pki" }, t.certs.expired],
      [{ client_id: "pki" }, t.certs.selfSigned],
      [{ client_id: "pinned" }, t.certs.ci],
      [{ client_id: "pki" }, undefined],
    ] as const) {
      const reply = await postToken(t.port, t.certs.ca, form, cert);
      expect(reply.status).toBe(401);
      expect(reply.body.error).toBe("invalid_client");
    }
  });
  it("never trusts a forwarded certificate header", async () => {
    const t = await start();
    const reply = await postToken(
      t.port,
      t.certs.ca,
      { client_id: "pki" },
      undefined,
      {
        "x-forwarded-client-cert": `Subject="CN=ci,O=Acme";URI=spiffe://acme/ci`,
        "ssl-client-verify": "SUCCESS",
        "ssl-client-subject-dn": "CN=ci,O=Acme",
        "x-client-cert": encodeURIComponent(t.certs.ci.pem),
      },
    );
    expect(reply.status).toBe(401);
  });
  it("picks up a rotated server certificate without a restart", async () => {
    const t = await start({ reloadMs: 50 });
    expect(
      (await postToken(t.port, t.certs.ca, { client_id: "pki" }, t.certs.ci))
        .status,
    ).toBe(200);
    // A Secret update rewrites the files in place; a server certificate from another CA appears.
    const rotatedCa = issueCertificate({
      subject: ["CN=Rotated CA"],
      ca: true,
    });
    await files(t.dir, t.certs.ca, pki(rotatedCa, "localhost"));
    let status = 0;
    for (let attempt = 0; attempt < 40 && status !== 200; attempt++) {
      await new Promise((done) => setTimeout(done, 50));
      status = await postToken(
        t.port,
        rotatedCa,
        { client_id: "pki" },
        t.certs.ci,
      ).then(
        (reply) => reply.status,
        () => 0,
      );
    }
    expect(status).toBe(200);
  });
  it("refuses to start with an mTLS client when the issuer has no TLS of its own", async () => {
    const key = await generateErrtraqKeyPair();
    const signer: PublicKeyTokenSigner = {
      ...(await createJwkTokenSigner(key.privateJwk)),
      publicJwk: key.publicJwks.keys[0],
    };
    expect(() =>
      createIssuerHandler({
        signer,
        config: JSON.stringify({
          issuer: "errtraq:test",
          audience: "errtraq",
          apiMaxLifetimeSec: 86_400,
          tokenIssuer: {
            publicUrl: "https://tokens.example.com",
            clients: [
              {
                id: "ci",
                org: "acme",
                scopes: ["event:read"],
                auth: { method: "tls_client_auth", subjectDn: "CN=ci" },
              },
            ],
          },
        }),
      }),
    ).toThrow(/supplies no verified client certificate/);
  });
  it("reads ERRTRAQ_ISSUER_TLS strictly", () => {
    expect(issuerTlsFromEnvironment({})).toBeUndefined();
    expect(issuerTlsFromEnvironment({ [ISSUER_TLS_ENV]: "" })).toBeUndefined();
    expect(() => issuerTlsFromEnvironment({ [ISSUER_TLS_ENV]: "{" })).toThrow(
      /not valid JSON/,
    );
    expect(() =>
      issuerTlsFromEnvironment({
        [ISSUER_TLS_ENV]: JSON.stringify({ certFile: "a", keyFile: "b", x: 1 }),
      }),
    ).toThrow(/not valid/);
  });
});
