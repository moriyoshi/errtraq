// Fake GitHub and Google for the local sign-in development mode (`pnpm dev:signin`).
// Plain JS, Node built-ins only. Unlike the e2e fakes these show an account chooser, so a
// developer can pick who signs in (or cancel) and look at how the UI renders each outcome.
// Local development only: it signs anyone in, and it must never be reachable from a network.
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { createServer } from "node:http";

const CODE_TTL_MS = 60_000;

export const GITHUB_ACCOUNTS = [
  {
    id: "octo-member",
    userId: 1001,
    login: "octo-member",
    name: "Octo Member",
    email: "octo-member@acme.example",
    orgs: ["acme"],
    teams: ["acme/engineering"],
    note: "member of the acme organization: allowed by the rules",
  },
  {
    id: "octo-outsider",
    userId: 1002,
    login: "octo-outsider",
    name: "Octo Outsider",
    email: "octo-outsider@elsewhere.example",
    orgs: [],
    teams: [],
    note: "not a member of acme: denied by the rules",
  },
];

export const GOOGLE_ACCOUNTS = [
  {
    id: "alice",
    sub: "fake-google-sub-1001",
    name: "Alice Workspace",
    email: "alice@example.com",
    emailVerified: true,
    hd: "example.com",
    note: "Workspace account of example.com: allowed by the rules",
  },
  {
    id: "bob",
    sub: "fake-google-sub-1002",
    name: "Bob Personal",
    email: "bob@gmail.com",
    emailVerified: true,
    note: "personal account, no Workspace domain: denied by the rules",
  },
  {
    id: "carol",
    sub: "fake-google-sub-1003",
    name: "Carol Unverified",
    email: "carol@example.com",
    emailVerified: false,
    note: "unverified address, no Workspace domain: denied by the rules",
  },
];

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

const s256 = (verifier) =>
  createHash("sha256").update(verifier).digest("base64url");

function sameSecret(given, wanted) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readForm(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return new URLSearchParams(body);
}

/** The chooser page: a label, the request being answered, one link per account and a Cancel link. */
function chooserPage({ title, request, accounts, describe, link, cancel }) {
  const items = accounts
    .map(
      (account) =>
        `<li><a class="account" href="${escapeHtml(link(account))}">${describe(account)}</a></li>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#1f2328}
.banner{background:#fff8c5;border:1px solid #d4a72c;border-radius:6px;padding:.5rem .75rem;font-size:.875rem}
ul{list-style:none;padding:0}li{margin:.5rem 0}
a.account{display:block;border:1px solid #d0d7de;border-radius:6px;padding:.6rem .8rem;color:inherit;text-decoration:none}
a.account:hover,a.account:focus{background:#f6f8fa;border-color:#0969da}
small{color:#59636e;display:block}.cancel{display:inline-block;margin-top:.5rem}
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<p class="banner">Local development only. No real account is involved, and anyone can sign in here.</p>
<p>Choose the account to sign in as. ${escapeHtml(request)}</p>
<ul>${items}</ul>
<a class="cancel" href="${escapeHtml(cancel)}">Cancel</a>
</body></html>`;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve(address.port);
    });
  });
}
const closer = (server) => () =>
  new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections?.();
  });

/**
 * The authorize step both fakes share: validate the request, then show the chooser, redirect with a
 * code for the chosen account, or redirect with `error=access_denied` when cancelled.
 * Returns `undefined` when it has answered.
 */
function authorizeFlow({
  target,
  res,
  codes,
  accounts,
  clientId,
  title,
  describe,
  extra,
}) {
  const q = target.searchParams;
  const bad = (message) => {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end(`Bad authorization request: ${message}`);
  };
  let back;
  try {
    back = new URL(q.get("redirect_uri") ?? "");
  } catch {
    return bad("redirect_uri");
  }
  if (back.protocol !== "http:" && back.protocol !== "https:")
    return bad("redirect_uri");
  if (clientId !== undefined && q.get("client_id") !== clientId)
    return bad("client_id");
  if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge"))
    return bad("PKCE S256 challenge");
  if (!q.get("state")) return bad("state");
  if (extra && extra(q) === false) return bad("parameters");
  const state = q.get("state");
  if (q.get("cancel") === "1") {
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("state", state);
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  const chosen = accounts.find((a) => a.id === q.get("account"));
  if (chosen) {
    const code = randomBytes(16).toString("hex");
    codes.set(code, {
      account: chosen,
      clientId: q.get("client_id"),
      redirectUri: q.get("redirect_uri"),
      challenge: q.get("code_challenge"),
      nonce: q.get("nonce") ?? undefined,
      expires: Date.now() + CODE_TTL_MS,
    });
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  const keep = (extraParams) => {
    const next = new URL(target.toString());
    for (const [k, v] of Object.entries(extraParams))
      next.searchParams.set(k, v);
    return next.pathname + next.search;
  };
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(
    chooserPage({
      title,
      request: `The application asks for ${back.origin}.`,
      accounts,
      describe,
      link: (account) => keep({ account: account.id }),
      cancel: keep({ cancel: "1" }),
    }),
  );
}

/** Take a code once (it is gone even when the exchange then fails) and check what it was bound to. */
function redeem(codes, form, clientId) {
  const entry = codes.get(form.get("code") ?? "");
  codes.delete(form.get("code") ?? "");
  if (!entry || entry.expires < Date.now()) return undefined;
  if (clientId !== undefined && form.get("client_id") !== clientId)
    return undefined;
  if (form.get("redirect_uri") !== entry.redirectUri) return undefined;
  const verifier = form.get("code_verifier") ?? "";
  if (!verifier || s256(verifier) !== entry.challenge) return undefined;
  return entry;
}

/**
 * A GitHub with an account chooser, the token endpoint (client secret, redirect URI and PKCE
 * verifier required) and the REST calls the token issuer makes.
 * @param {{port?: number, clientSecret: string, clientId?: string}} options
 */
export async function startFakeGitHub({ port = 0, clientSecret, clientId }) {
  const codes = new Map();
  const tokens = new Map();
  let url = "";
  const server = createServer(async (req, res) => {
    const target = new URL(req.url ?? "/", url);
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && target.pathname === "/login/oauth/authorize")
      return authorizeFlow({
        target,
        res,
        codes,
        accounts: GITHUB_ACCOUNTS,
        clientId,
        title: "Fake GitHub — local development only",
        describe: (a) =>
          `<strong>${escapeHtml(a.login)}</strong> (${escapeHtml(a.name)})<small>${escapeHtml(a.note)}</small>`,
      });
    if (
      req.method === "POST" &&
      target.pathname === "/login/oauth/access_token"
    ) {
      const form = await readForm(req);
      const entry = redeem(codes, form, clientId);
      if (!entry || !sameSecret(form.get("client_secret"), clientSecret))
        return json(200, { error: "bad_verification_code" });
      const token = `gho_fake_${randomBytes(16).toString("hex")}`;
      tokens.set(token, entry.account);
      return json(200, { access_token: token, token_type: "bearer" });
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const account = bearer ? tokens.get(bearer) : undefined;
    if (!account) return json(401, { message: "Bad credentials" });
    if (target.pathname === "/user")
      return json(200, {
        id: account.userId,
        login: account.login,
        name: account.name,
      });
    if (target.pathname === "/user/emails")
      return json(200, [
        { email: account.email, primary: true, verified: true },
      ]);
    const org = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(
      target.pathname,
    )?.[1];
    if (org)
      return account.orgs.includes(decodeURIComponent(org).toLowerCase())
        ? json(200, { state: "active" })
        : json(404, { message: "Not Found" });
    const team = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(
      target.pathname,
    );
    if (team)
      return account.teams.includes(
        `${decodeURIComponent(team[1]).toLowerCase()}/${decodeURIComponent(team[2]).toLowerCase()}`,
      ) && decodeURIComponent(team[3]).toLowerCase() === account.login
        ? json(200, { state: "active" })
        : json(404, { message: "Not Found" });
    return json(404, { message: "Not Found" });
  });
  const bound = await listen(server, port);
  url = `http://127.0.0.1:${bound}`;
  return { url, port: bound, accounts: GITHUB_ACCOUNTS, close: closer(server) };
}

/**
 * A Google OpenID provider with an account chooser: discovery, a JWKS, the token endpoint (client
 * secret, redirect URI and PKCE verifier required) issuing RS256 ID tokens.
 * @param {{port?: number, clientId: string, clientSecret: string}} options
 */
export async function startFakeGoogle({ port = 0, clientId, clientSecret }) {
  const codes = new Map();
  let url = "";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "fake-google-1",
    use: "sig",
    alg: "RS256",
  };
  const b64 = (value) => Buffer.from(value).toString("base64url");
  const sign = (claims) => {
    const head = b64(
      JSON.stringify({ alg: "RS256", kid: jwk.kid, typ: "JWT" }),
    );
    const body = b64(JSON.stringify(claims));
    const signature = createSign("RSA-SHA256")
      .update(`${head}.${body}`)
      .sign(privateKey);
    return `${head}.${body}.${b64(signature)}`;
  };
  const server = createServer(async (req, res) => {
    const target = new URL(req.url ?? "/", url);
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (target.pathname === "/.well-known/openid-configuration")
      return json(200, {
        issuer: url,
        authorization_endpoint: `${url}/o/oauth2/v2/auth`,
        token_endpoint: `${url}/token`,
        jwks_uri: `${url}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    if (target.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (req.method === "GET" && target.pathname === "/o/oauth2/v2/auth")
      return authorizeFlow({
        target,
        res,
        codes,
        accounts: GOOGLE_ACCOUNTS,
        clientId,
        title: "Fake Google — local development only",
        describe: (a) =>
          `<strong>${escapeHtml(a.name)}</strong> &lt;${escapeHtml(a.email)}&gt;<small>${escapeHtml(a.note)}</small>`,
        extra: (q) => q.get("response_type") === "code",
      });
    if (req.method === "POST" && target.pathname === "/token") {
      const form = await readForm(req);
      const entry = redeem(codes, form, clientId);
      if (
        form.get("grant_type") !== "authorization_code" ||
        !entry ||
        !sameSecret(form.get("client_secret"), clientSecret)
      )
        return json(400, { error: "invalid_grant" });
      const a = entry.account;
      const now = Math.floor(Date.now() / 1000);
      return json(200, {
        token_type: "Bearer",
        expires_in: 3600,
        access_token: `ya29.fake-${randomBytes(8).toString("hex")}`,
        id_token: sign({
          iss: url,
          aud: clientId,
          sub: a.sub,
          iat: now,
          exp: now + 3600,
          ...(entry.nonce ? { nonce: entry.nonce } : {}),
          email: a.email,
          email_verified: a.emailVerified,
          name: a.name,
          ...(a.hd ? { hd: a.hd } : {}),
        }),
      });
    }
    return json(404, { error: "not_found" });
  });
  const bound = await listen(server, port);
  url = `http://127.0.0.1:${bound}`;
  return { url, port: bound, accounts: GOOGLE_ACCOUNTS, close: closer(server) };
}
