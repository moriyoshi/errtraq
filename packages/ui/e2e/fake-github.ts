import { createServer, type Server } from "node:http";

export interface FakeGitHub {
  url: string;
  close(): Promise<void>;
}

/**
 * A minimal GitHub for the GitHub sign-in test (Node only, no dependency): an authorize page that
 * approves at once and redirects back with a code, the token endpoint (client secret and PKCE
 * verifier required), and the REST calls the token issuer makes. One user, a member of `acme`.
 */
export async function startFakeGitHub(
  port: number,
  clientSecret: string,
): Promise<FakeGitHub> {
  const url = `http://127.0.0.1:${port}`;
  const server: Server = createServer(async (req, res) => {
    const target = new URL(req.url ?? "/", url);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (target.pathname === "/login/oauth/authorize") {
      const back = new URL(target.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "gh-code");
      back.searchParams.set("state", target.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (target.pathname === "/login/oauth/access_token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      return form.get("code") === "gh-code" &&
        form.get("client_secret") === clientSecret &&
        form.get("code_verifier")
        ? json(200, { access_token: "gh-token", token_type: "bearer" })
        : json(200, { error: "bad_verification_code" });
    }
    if (req.headers.authorization !== "Bearer gh-token")
      return json(401, { message: "Bad credentials" });
    if (target.pathname === "/user")
      return json(200, { id: 4242, login: "octo-e2e", name: "Octo E2E" });
    if (target.pathname === "/user/emails")
      return json(200, [
        { email: "octo-e2e@example.test", primary: true, verified: true },
      ]);
    if (target.pathname === "/user/memberships/orgs/acme")
      return json(200, { state: "active" });
    return json(404, {});
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return {
    url,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
