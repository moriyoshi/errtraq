// A minimal OpenID provider for the Grafana forwarding lane (Node only, no dependency): discovery,
// keys, an authorize endpoint that approves at once, a token endpoint (PKCE checked when the client
// used it) and userinfo. Listens on every interface so a Grafana container reaches it; its issuer
// is the loopback URL, which the browser and Errtraq (both on the host) use.
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import { createServer } from "node:http";

const b64 = (value) => Buffer.from(value).toString("base64url");

/**
 * `user` is who every sign-in becomes; `audience` the access token's audience (what Errtraq's
 * `issuers` entry requires); `clientId` the ID token's audience (Grafana's client).
 */
export async function startFakeOidc(port, { user, audience, clientId }) {
  const issuer = `http://127.0.0.1:${port}`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "fake-1",
    use: "sig",
    alg: "RS256",
  };
  const sign = (claims) => {
    const head = b64(
      JSON.stringify({ alg: "RS256", kid: "fake-1", typ: "JWT" }),
    );
    const body = b64(JSON.stringify(claims));
    const signature = createSign("RSA-SHA256")
      .update(`${head}.${body}`)
      .sign(privateKey);
    return `${head}.${body}.${b64(signature)}`;
  };
  const codes = new Map();
  const accessTokens = new Set();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration")
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      const redirect = q.get("redirect_uri");
      if (!redirect || q.get("response_type") !== "code") {
        res.writeHead(400);
        return res.end("bad authorization request");
      }
      const code = randomBytes(16).toString("hex");
      codes.set(code, {
        challenge: q.get("code_challenge"),
        nonce: q.get("nonce"),
      });
      const back = new URL(redirect);
      back.searchParams.set("code", code);
      if (q.get("state")) back.searchParams.set("state", q.get("state"));
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.setEncoding("utf8").on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const form = new URLSearchParams(raw);
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!entry) return json({ error: "invalid_grant" }, 400);
        if (entry.challenge) {
          const verifier = form.get("code_verifier") ?? "";
          if (
            createHash("sha256").update(verifier).digest("base64url") !==
            entry.challenge
          )
            return json({ error: "invalid_grant" }, 400);
        }
        const now = Math.floor(Date.now() / 1000);
        const common = {
          iss: issuer,
          sub: user.sub,
          iat: now,
          exp: now + 3600,
        };
        const accessToken = sign({
          ...common,
          aud: audience,
          email: user.email,
          email_verified: true,
          name: user.name,
          groups: user.groups,
        });
        accessTokens.add(accessToken);
        return json({
          token_type: "Bearer",
          expires_in: 3600,
          access_token: accessToken,
          id_token: sign({
            ...common,
            aud: clientId,
            email: user.email,
            name: user.name,
            ...(entry.nonce ? { nonce: entry.nonce } : {}),
          }),
        });
      });
      return;
    }
    if (url.pathname === "/userinfo") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (!token || !accessTokens.has(token))
        return json({ error: "invalid_token" }, 401);
      return json({
        sub: user.sub,
        email: user.email,
        email_verified: true,
        name: user.name,
        preferred_username: user.login,
      });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", resolve);
  });
  return {
    issuer,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
