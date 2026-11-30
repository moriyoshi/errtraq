import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { generateErrtraqKeyPair } from "@moriyoshi/errtraq-core";
import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import {
  issueCertificate,
  type TestCertificate,
} from "@moriyoshi/errtraq-testing/x509";
import { afterEach, describe, expect, it } from "vitest";
import { create as createAdapter } from "./index.js";
import { configSchema } from "./stack.js";

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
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

const running: { close(): Promise<void> }[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function start(
  mtlsClients: (certs: Certs) => unknown[],
  options: { clientCa?: boolean } = {},
) {
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "issuer-mtls-"));
  dirs.push(dir);
  const ca = issueCertificate({ subject: ["CN=Test CA"], ca: true });
  const otherCa = issueCertificate({ subject: ["CN=Other CA"], ca: true });
  const server = issueCertificate({
    subject: ["CN=localhost"],
    issuer: ca,
    san: { dns: ["localhost"] },
  });
  const ci = issueCertificate({
    subject: ["CN=ci", "O=Acme"],
    issuer: ca,
    san: { uri: ["spiffe://acme/ci"] },
  });
  const certs: Certs = {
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
  const signer = await generateErrtraqKeyPair();
  await writeFile(join(dir, "signer.jwk"), JSON.stringify(signer.privateJwk), {
    mode: 0o600,
  });
  for (const [name, text] of [
    ["server.pem", server.pem],
    ["server.key", server.keyPem],
    ["ca.pem", ca.pem],
  ] as const)
    await writeFile(join(dir, name), text);
  const issuerPort = await freePort();
  const config = configSchema.parse({
    host: "127.0.0.1",
    port: await freePort(),
    tokenDirectory: dir,
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:e2e",
        audience: "errtraq",
        jwks: signer.publicJwks,
        algorithms: ["ES256"],
      },
    ],
    tokenIssuer: {
      publicUrl: `https://localhost:${issuerPort}`,
      host: "127.0.0.1",
      port: issuerPort,
      signer: { keyFile: join(dir, "signer.jwk") },
      tls: {
        certFile: join(dir, "server.pem"),
        keyFile: join(dir, "server.key"),
        ...(options.clientCa === false
          ? {}
          : { clientCaFile: join(dir, "ca.pem") }),
      },
      clients: mtlsClients(certs),
    },
  });
  const platform = createAdapter({
    config,
    dependencies: {
      store: new MemoryActiveStore(),
      blob: new MemoryBlobStore(),
      kv: new MemoryKV(),
      queue: Object.assign(new MemoryQueue(), { idle: async () => true }),
    },
    bindings: {},
    topics: {},
    cronJobs: [],
  } as never);
  running.push(platform);
  await platform.prepare();
  await platform.start();
  return { port: issuerPort, certs };
}
interface Certs {
  ca: TestCertificate;
  otherCa: TestCertificate;
  ci: TestCertificate;
  evilCi: TestCertificate;
  expired: TestCertificate;
  selfSigned: TestCertificate;
  unpinned: TestCertificate;
}

const clients = (c: Certs) => [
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
      certificateSha256: [c.selfSigned.fingerprint],
    },
  },
];

describe("standalone issuer mTLS over a real TLS handshake", () => {
  it("issues a token to a client whose certificate chains to the configured CA", async () => {
    const t = await start(clients);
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
    const t = await start(clients);
    expect(
      (
        await postToken(
          t.port,
          t.certs.ca,
          { client_id: "pinned" },
          t.certs.selfSigned,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await postToken(
          t.port,
          t.certs.ca,
          { client_id: "pinned" },
          t.certs.unpinned,
        )
      ).status,
    ).toBe(401);
  });
  it("refuses a certificate from another CA, an expired one, a wrong client_id and no certificate", async () => {
    const t = await start(clients);
    for (const [form, cert] of [
      [{ client_id: "pki" }, t.certs.evilCi],
      [{ client_id: "pki" }, t.certs.expired],
      [{ client_id: "pki" }, t.certs.selfSigned],
      [{ client_id: "pinned" }, t.certs.ci],
      [{ client_id: "pki" }, undefined],
    ] as const) {
      const reply = await postToken(t.port, t.certs.ca, form, cert);
      expect(reply.status).toBe(401);
      expect(reply.body).toEqual({
        error: "invalid_client",
        error_description: "Client authentication failed",
      });
    }
  });
  it("ignores forged certificate headers sent without a certificate", async () => {
    const t = await start(clients);
    const reply = await postToken(
      t.port,
      t.certs.ca,
      { client_id: "pki" },
      undefined,
      {
        "x-forwarded-client-cert": `Hash=${t.certs.ci.fingerprint};Subject="CN=ci,O=Acme"`,
        "x-ssl-client-verify": "SUCCESS",
      },
    );
    expect(reply.status).toBe(401);
  });
  it("is refused at configuration when a PKI client has no CA to chain to", async () => {
    await expect(start(clients, { clientCa: false })).rejects.toThrow(
      /clientCaFile/,
    );
  });
});
