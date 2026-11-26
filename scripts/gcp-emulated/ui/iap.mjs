import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, request } from "node:http";

/** Local signing key for the unchanged google-iap preset, supplied as an inline JWKS. */
export function createIapIdentity(
  audience,
  clock = () => Math.floor(Date.now() / 1000),
) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const kid = "local-iap";
  const jwks = {
    keys: [
      { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" },
    ],
  };
  return {
    jwks,
    assertion() {
      const now = clock();
      const encode = (value) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const head = encode({ alg: "ES256", kid, typ: "JWT" });
      const body = encode({
        iss: "https://cloud.google.com/iap",
        aud: audience,
        sub: "local-iap-user",
        email: "proxy@example.test",
        name: "Proxy Tester",
        iat: now,
        exp: now + 300,
      });
      const bytes = Buffer.from(`${head}.${body}`);
      return `${head}.${body}.${sign("sha256", bytes, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
    },
  };
}
/** Simulate the trusted IAP assertion header; never accept the viewer's copy of that header. */
export function createIapProxy(origin, identity) {
  const target = new URL(origin);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1")
    throw new Error("IAP upstream must be loopback HTTP");
  return createServer((incoming, outgoing) => {
    const headers = {
      ...incoming.headers,
      host: target.host,
      "x-goog-iap-jwt-assertion": identity.assertion(),
    };
    delete headers["x-goog-authenticated-user-email"];
    delete headers["x-goog-authenticated-user-id"];
    const upstream = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: incoming.url,
        method: incoming.method,
        headers,
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
}
