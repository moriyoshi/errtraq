import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";

/** The headers a Cloudflare Access application sets or may spoof; the proxy owns all of them. */
const ACCESS_HEADERS = [
  "cf-access-jwt-assertion",
  "cf-access-authenticated-user-email",
  "cf-access-client-id",
  "cf-access-client-secret",
];
/**
 * A local signing key for the unchanged `cloudflare-access` preset, supplied as an inline JWKS.
 * Real Access tokens are RS256 with an array `aud` (the application tag) and the team domain as
 * `iss`; the same shapes are produced here. `name` is a test convenience (the UI shows it).
 */
export function createAccessIdentity(
  team,
  audience,
  clock = () => Math.floor(Date.now() / 1000),
) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const kid = randomBytes(8).toString("hex");
  const jwks = {
    keys: [
      { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
    ],
  };
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    jwks,
    issuer: `https://${team}.cloudflareaccess.com`,
    assertion(claims = {}) {
      const now = clock();
      const head = encode({ alg: "RS256", kid, typ: "JWT" });
      const body = encode({
        iss: `https://${team}.cloudflareaccess.com`,
        aud: [audience],
        sub: "local-access-user",
        email: "proxy@example.test",
        name: "Proxy Tester",
        type: "app",
        iat: now,
        exp: now + 300,
        ...claims,
      });
      const bytes = Buffer.from(`${head}.${body}`);
      return `${head}.${body}.${sign("sha256", bytes, privateKey).toString("base64url")}`;
    },
  };
}
/**
 * Stand in for the Cloudflare edge in front of the Worker: with an `identity`, replace every
 * Access header with the trusted assertion (never the viewer's copy); without one, forward the
 * request untouched, as a `workers.dev` route does, so whatever header a client forges reaches the
 * Worker, which must refuse it. `fetchUpstream(url, init)` answers the request (a Miniflare `dispatchFetch`).
 */
export function createEdge(fetchUpstream, identity) {
  return createServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers))
        if (value !== undefined && !(identity && ACCESS_HEADERS.includes(name)))
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      if (identity)
        headers.set("cf-access-jwt-assertion", identity.assertion());
      const method = incoming.method ?? "GET";
      const origin = `http://${incoming.headers.host ?? "127.0.0.1"}`;
      const upstream = await fetchUpstream(
        new URL(incoming.url ?? "/", origin).href,
        {
          method,
          headers: Object.fromEntries(headers),
          ...(method === "GET" || method === "HEAD"
            ? {}
            : { body: Buffer.concat(chunks) }),
          redirect: "manual",
        },
      );
      const out = {};
      for (const [name, value] of upstream.headers)
        if (
          !["content-encoding", "content-length", "transfer-encoding"].includes(
            name,
          )
        )
          out[name] = value;
      outgoing.writeHead(upstream.status, out);
      outgoing.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    }
  });
}
