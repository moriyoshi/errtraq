import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { probe } from "./auth.mjs";
import { runProbe } from "./lib.mjs";
import { testContext } from "./testing.mjs";

const IMPLIES = {
  "event:read": ["org:read", "project:read"],
  "event:write": ["release:write"],
};
const held = (scopes, need) =>
  scopes.some((s) => s === need || (IMPLIES[s] ?? []).includes(need));
const b64json = (part) => JSON.parse(Buffer.from(part, "base64url").toString());

/**
 * A model of the deployed API's rules (packages/http auth.ts, jwt.ts, api.ts): verifies forged
 * tokens against the operator's public key, treats the mint stub's tokens as valid grants, and
 * applies the scope table. `defects` switch rules off to prove the probe notices.
 */
function api(privateJwk, defects = {}) {
  const { d: _d, ...publicJwk } = privateJwk;
  const key = createPublicKey({ key: publicJwk, format: "jwk" });
  return async (url, init) => {
    const { pathname } = new URL(url);
    const method = init.method;
    const bearer = init.headers?.authorization?.replace(/^Bearer /, "");
    const reply = (status, body = {}) =>
      new Response(JSON.stringify(body), { status });
    let scopes;
    let org;
    if (!bearer) return reply(defects.openAnonymous ? 200 : 401);
    if (!/^[\w=+/-]+\.[\w=+/-]+\.[\w=+/-]*$/.test(bearer)) return reply(401);
    const [head, body, signature] = bearer.split(".");
    if (head === "eyJ") {
      ({ scopes, org } = b64json(body));
    } else {
      let claims;
      try {
        claims = b64json(body);
      } catch {
        return reply(401);
      }
      if (claims.iss !== "errtraq:errtraq-t1") return reply(401);
      const ok = verify(
        "sha256",
        Buffer.from(`${head}.${body}`),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      );
      if (!ok && !defects.skipSignature) return reply(401);
      if (claims.aud !== "errtraq") return reply(401);
      if (claims.exp * 1000 < Date.now() && !defects.skipExpiry)
        return reply(401);
      scopes = claims.scope.split(" ");
      org = claims.org;
    }
    if (org !== "acme") return reply(403);
    const write = method !== "GET";
    let need;
    if (
      method === "DELETE" &&
      /^\/api\/0\/projects\/[^/]+\/[^/]+$/.test(pathname)
    )
      need = "project:admin";
    else if (write) need = "event:write";
    else if (
      pathname === "/api/0/organizations" ||
      /^\/api\/0\/organizations\/[^/]+$/.test(pathname)
    )
      need = "org:read";
    else if (/^\/api\/0\/organizations\/[^/]+\/projects$/.test(pathname))
      need = "project:read";
    else if (/^\/api\/0\/projects\/[^/]+\/[^/]+$/.test(pathname))
      need = "project:read";
    else need = "event:read";
    if (!held(scopes, need) && !defects.noScopes) return reply(403);
    const m = /^\/api\/0\/(?:organizations|projects)\/([^/]+)/.exec(pathname);
    if (m && m[1] !== "acme") return reply(404);
    if (
      /^\/api\/0\/projects\/acme\/(?!web)/.test(pathname) ||
      pathname.startsWith("/api/0/issues/")
    )
      return reply(404);
    return reply(200, {});
  };
}

async function setup(defects) {
  const made = await testContext();
  const fetch = api(made.privateJwk, defects);
  const withFetch = await testContext({ deps: { fetch } });
  // The stub token carries its scopes, which is what the model reads.
  return withFetch;
}

describe("auth probe", () => {
  it("passes against an API that follows the documented rules", async () => {
    const { ctx, output } = await setup();
    await runProbe(probe, ctx);
    const summary = ctx.report.summary();
    expect(summary.fail, output()).toBe(0);
    expect(summary.pass).toBeGreaterThan(25);
    expect(summary.skip).toBe(1);
    expect(output()).toContain(
      "SKIP project:admin deletes a throwaway project",
    );
    expect(output()).not.toMatch(/eyJ[\w-]+\.[\w-]+\./);
  });
  it("fails the checks an API that skips verification would pass", async () => {
    const { ctx, output } = await setup({
      skipSignature: true,
      skipExpiry: true,
    });
    await runProbe(probe, ctx);
    expect(output()).toContain("FAIL a token signed by another key is 401");
    expect(output()).toContain("FAIL an expired token is 401");
  });
  it("fails when scopes are not enforced", async () => {
    const { ctx, output } = await setup({ noScopes: true });
    await runProbe(probe, ctx);
    expect(output()).toContain(
      "FAIL event:write alone cannot read issues (403)",
    );
    expect(output()).toContain(
      "FAIL event:read and event:write cannot delete a project (403)",
    );
  });
  it("stops after a failed control, since the 401 checks would mean nothing", async () => {
    const { ctx, output } = await testContext({
      deps: { fetch: async () => new Response("{}", { status: 401 }) },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain(
      "FAIL control: a minted token reads the project",
    );
    expect(output()).toContain("SKIP the remaining auth checks");
    expect(ctx.report.results).toHaveLength(2);
  });
});
