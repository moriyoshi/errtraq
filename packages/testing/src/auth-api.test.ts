import {
  type AuthSettings,
  bootstrapProject,
  type IssuerSettings,
  type Org,
  type OrgId,
  type SignedProxySettings,
  type UnsignedProxySettings,
} from "@moriyoshi/errtraq-core";
import { createApiApp, type FetchLike } from "@moriyoshi/errtraq-http";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  fakeFetch,
  generateKey,
  mint,
  NOW,
  pemOf,
  type TestKey,
} from "./jwt-fixtures.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth, type TestAuth } from "./test-auth.js";

const ISS = "https://idp.example.test";
const read = ["event:read"] as const;
const write = ["event:read", "event:write"] as const;
let rsa: TestKey;
let ec: TestKey;
const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISS,
  aud: "errtraq",
  sub: "user-1",
  email: "a@example.test",
  email_verified: true,
  groups: ["viewers"],
  iat: NOW - 5,
  exp: NOW + 300,
  ...extra,
});
const oidc = (extra: Partial<IssuerSettings> = {}): AuthSettings => ({
  issuers: [
    {
      issuer: ISS,
      audience: "errtraq",
      jwks: { keys: [rsa.publicJwk] },
      grants: [
        { claim: "groups", value: "viewers", org: "org", scopes: [...read] },
        { claim: "groups", value: "editors", org: "org", scopes: [...write] },
      ],
      ...extra,
    } as IssuerSettings,
  ],
});
let ta: TestAuth;
/** An errtraq-signed JWT for the bootstrap organization, valid at the fixed test time. */
const secret = () => ta.mint("org", [...write], { now: NOW });
const mintErrtraq = secret;

async function setup(auth?: AuthSettings, fetchFn?: FetchLike) {
  const store = new MemoryActiveStore();
  const clock = new FakeClock("2025-01-01T00:00:00.000Z");
  const boot = await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const other: Org = { id: "org-2" as OrgId, slug: "other", name: "Other" };
  await store.projects.putOrg(other);
  const app = createApiApp({
    store,
    clock,
    // The errtraq issuer is always trusted, so a test always has a valid credential at hand.
    auth: {
      ...auth,
      issuers: [...(auth?.issuers ?? []), ...ta.settings.issuers],
    },
    ...(fetchFn ? { authFetch: fetchFn } : {}),
  });
  const call = (
    path: string,
    headers: Record<string, string> = {},
    init: RequestInit = {},
  ) =>
    Promise.resolve(
      app.request(path, {
        ...init,
        headers: { ...headers, ...(init.headers as object) },
      }),
    );
  return { app, call, store, boot };
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  ta = await createTestAuth({ now: NOW });
  rsa = await generateKey("RS256", "rsa-1");
  ec = await generateKey("ES256", "ec-1");
});

describe("Bearer OIDC", () => {
  it("accepts an errtraq-signed JWT, with and without other issuers configured", async () => {
    for (const auth of [undefined, oidc()]) {
      const { call } = await setup(auth);
      const res = await call("/api/0/", bearer(await secret()));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        user: { id: string };
        auth: { scopes: string[] };
        errtraq: { principal: { kind: string } };
      };
      expect(body.user.id).toBe("errtraq");
      expect(body.auth.scopes).toEqual(["event:read", "event:write"]);
      expect(body.errtraq.principal.kind).toBe("errtraq");
    }
  });
  it("answers 401 to a JWT when OIDC is not configured", async () => {
    const { call } = await setup();
    expect(
      (await call("/api/0/", bearer(await mint(rsa, claims())))).status,
    ).toBe(401);
  });
  it("answers 401 to every Bearer that is not a JWT, an errtraq_ string included", async () => {
    const { call } = await setup(oidc());
    expect((await call("/api/0/", bearer("errtraq_a.b.c"))).status).toBe(401);
    expect(
      (await call("/api/0/", bearer(`errtraq_${"a".repeat(64)}`))).status,
    ).toBe(401);
    expect((await call("/api/0/", bearer("not-a-jwt"))).status).toBe(401);
    expect((await call("/api/0/")).status).toBe(401);
  });
  it("maps a verified JWT to the grant's organization and scopes, and reports it in whoami", async () => {
    const { call } = await setup(oidc());
    const res = await call("/api/0/", bearer(await mint(rsa, claims())));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      auth: { scopes: ["event:read"] },
      user: { id: "user-1", email: "a@example.test" },
      errtraq: { principal: { kind: "oidc" } },
    });
    const orgs = await call(
      "/api/0/organizations",
      bearer(await mint(rsa, claims())),
    );
    expect(((await orgs.json()) as { slug: string }[])[0]?.slug).toBe("org");
  });
  it("unions the scopes of several grants of one organization", async () => {
    const { call } = await setup(oidc());
    const token = await mint(rsa, claims({ groups: ["viewers", "editors"] }));
    const res = await call("/api/0/", bearer(token));
    expect(
      ((await res.json()) as { auth: { scopes: string[] } }).auth.scopes.sort(),
    ).toEqual(["event:read", "event:write"]);
  });
  it("answers 403 with no matching grant, with grants for two organizations, and for an unknown slug", async () => {
    const two = oidc();
    two.issuers[0]?.grants?.push({
      claim: "groups",
      value: "others",
      org: "other",
      scopes: [...read],
    });
    const { call } = await setup(two);
    const none = await call(
      "/api/0/",
      bearer(await mint(rsa, claims({ groups: ["x"] }))),
    );
    expect(none.status).toBe(403);
    expect(await none.json()).toEqual({
      detail: "No access is granted to this identity",
    });
    expect(
      (
        await call(
          "/api/0/",
          bearer(await mint(rsa, claims({ groups: ["viewers", "others"] }))),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "/api/0/",
          bearer(await mint(rsa, claims({ groups: ["others"] }))),
        )
      ).status,
    ).toBe(200);
    const unknown = oidc();
    unknown.issuers[0]?.grants?.push({
      claim: "groups",
      value: "ghost",
      org: "nowhere",
      scopes: [...read],
    });
    const s = await setup(unknown);
    expect(
      (
        await s.call(
          "/api/0/",
          bearer(await mint(rsa, claims({ groups: ["ghost"] }))),
        )
      ).status,
    ).toBe(403);
  });
  it("matches a scalar claim and requires email_verified for email grants", async () => {
    const settings = oidc({
      grants: [
        { claim: "hd", value: "example.test", org: "org", scopes: [...read] },
        {
          claim: "email",
          value: "boss@example.test",
          org: "org",
          scopes: [...write],
        },
      ],
    });
    const { call } = await setup(settings);
    const hd = await call(
      "/api/0/",
      bearer(await mint(rsa, claims({ hd: "example.test" }))),
    );
    expect(hd.status).toBe(200);
    const boss = { email: "Boss@Example.test", groups: undefined };
    expect(
      (
        await call(
          "/api/0/",
          bearer(await mint(rsa, claims({ ...boss, email_verified: false }))),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "/api/0/",
          bearer(await mint(rsa, claims({ ...boss, email_verified: "true" }))),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call("/api/0/", bearer(await mint(rsa, claims(boss))))).status,
    ).toBe(200);
  });
  it("still enforces the scope required by the route", async () => {
    const { call } = await setup(oidc());
    const token = await mint(rsa, claims());
    const res = await call(
      "/api/0/projects/org/project/issues/1",
      {
        ...bearer(token),
        "content-type": "application/json",
      },
      { method: "PUT", body: "{}" },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ detail: "Insufficient scope" });
  });
  it("grants the alerts scopes only where a grant names them, never through the event scopes (D6)", async () => {
    const alerts = ["event:read", "event:write", "alerts:read", "alerts:write"];
    const auth = oidc({
      grants: [
        { claim: "groups", value: "viewers", org: "org", scopes: [...write] },
        { claim: "groups", value: "alerters", org: "org", scopes: alerts },
      ],
    } as Partial<IssuerSettings>);
    const { call } = await setup(auth);
    const rules = "/api/0/projects/org/project/rules/";
    const plain = bearer(await mint(rsa, claims()));
    const res = await call(rules, plain);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ detail: "Insufficient scope" });
    // An alerts grant passes the scope check; this API has no channels, so the route is 501.
    const granted = bearer(await mint(rsa, claims({ groups: ["alerters"] })));
    expect((await call(rules, granted)).status).toBe(501);
    expect(
      (
        await call(rules, granted, {
          method: "POST",
          body: "{}",
          headers: { "content-type": "application/json" },
        })
      ).status,
    ).toBe(501);
    // The scope claim of an errtraq-signed token may carry them too.
    const signed = bearer(await ta.mint("org", alerts, { now: NOW }));
    expect((await call(rules, signed)).status).toBe(501);
  });
  it("rejects bad signatures, issuers and expiry with 401 and a fixed message", async () => {
    const { call } = await setup(oidc());
    for (const token of [
      await mint(rsa, claims(), { tamper: true }),
      await mint(rsa, claims({ iss: "https://evil.example.test" })),
      await mint(rsa, claims({ exp: NOW - 1000 })),
      await mint(rsa, claims({ aud: "other" })),
    ]) {
      const res = await call("/api/0/", bearer(token));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ detail: "Invalid token" });
    }
  });
  it("fetches keys through the injected fetch and fails closed when the IdP is down", async () => {
    const jwksUri = `${ISS}/jwks`;
    const f = fakeFetch({
      [`${ISS}/.well-known/openid-configuration`]: () => ({
        body: JSON.stringify({ issuer: ISS, jwks_uri: jwksUri }),
      }),
      [jwksUri]: () => ({ body: JSON.stringify({ keys: [rsa.publicJwk] }) }),
    });
    const settings = oidc();
    delete settings.issuers[0]?.jwks;
    const { call } = await setup(settings, f.fetch);
    expect(
      (await call("/api/0/", bearer(await mint(rsa, claims())))).status,
    ).toBe(200);
    const down = await setup(settings, fakeFetch({}).fetch);
    expect(
      (await down.call("/api/0/", bearer(await mint(rsa, claims())))).status,
    ).toBe(401);
  });
});

describe("signed proxy assertions", () => {
  const grants = [
    { claim: "email", value: "a@example.test", org: "org", scopes: [...write] },
  ];
  const proxy = (extra: Partial<SignedProxySettings>): AuthSettings => ({
    issuers: [],
    proxy: { kind: "signed", grants, ...extra } as SignedProxySettings,
  });
  const csrfWrite = {
    "x-errtraq-csrf": "1",
    "content-type": "application/json",
  };

  it("Google IAP: ES256 in x-goog-iap-jwt-assertion, iss https://cloud.google.com/iap, audience path", async () => {
    const aud = "/projects/123/global/backendServices/456";
    const auth = proxy({
      preset: "google-iap",
      audience: aud,
      jwks: { keys: [ec.publicJwk] },
    });
    const { call } = await setup(auth);
    const iap = {
      iss: "https://cloud.google.com/iap",
      aud,
      sub: "accounts.google.com:1",
      email: "a@example.test",
      iat: NOW - 5,
      exp: NOW + 300,
    };
    const ok = await call("/api/0/", {
      "x-goog-iap-jwt-assertion": await mint(ec, iap),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      errtraq: { principal: { kind: "proxy" } },
      user: { email: "a@example.test" },
    });
    for (const bad of [
      { ...iap, aud: "/projects/1/global/backendServices/9" },
      { ...iap, iss: "https://accounts.google.com" },
      { ...iap, exp: NOW - 500 },
    ])
      expect(
        (
          await call("/api/0/", {
            "x-goog-iap-jwt-assertion": await mint(ec, bad),
          })
        ).status,
      ).toBe(401);
    // RS256 is not an IAP algorithm.
    expect(
      (
        await call("/api/0/", {
          "x-goog-iap-jwt-assertion": await mint(rsa, iap),
        })
      ).status,
    ).toBe(401);
  });
  it("Google IAP preset fetches the documented key URL", async () => {
    const aud = "/projects/1/locations/r/services/s";
    const f = fakeFetch({
      "https://www.gstatic.com/iap/verify/public_key-jwk": () => ({
        body: JSON.stringify({ keys: [ec.publicJwk] }),
      }),
    });
    const { call } = await setup(
      proxy({ preset: "google-iap", audience: aud }),
      f.fetch,
    );
    const token = await mint(ec, {
      iss: "https://cloud.google.com/iap",
      aud,
      email: "a@example.test",
      iat: NOW,
      exp: NOW + 300,
    });
    expect(
      (await call("/api/0/", { "x-goog-iap-jwt-assertion": token })).status,
    ).toBe(200);
    expect(f.calls).toEqual([
      "https://www.gstatic.com/iap/verify/public_key-jwk",
    ]);
  });
  it("Cloudflare Access: RS256 in cf-access-jwt-assertion, certs under the team domain", async () => {
    const aud = "abc123tag";
    const iss = "https://acme.cloudflareaccess.com";
    const f = fakeFetch({
      [`${iss}/cdn-cgi/access/certs`]: () => ({
        body: JSON.stringify({
          keys: [rsa.publicJwk],
          public_cert: {},
          public_certs: [],
        }),
      }),
    });
    const { call } = await setup(
      proxy({ preset: "cloudflare-access", team: "acme", audience: aud }),
      f.fetch,
    );
    const cf = {
      iss,
      aud: [aud],
      email: "a@example.test",
      iat: NOW,
      exp: NOW + 300,
    };
    expect(
      (
        await call("/api/0/", {
          "cf-access-jwt-assertion": await mint(rsa, cf),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("/api/0/", {
          "cf-access-jwt-assertion": await mint(rsa, { ...cf, aud: ["other"] }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call("/api/0/", {
          "cf-access-jwt-assertion": await mint(rsa, {
            ...cf,
            iss: "https://evil.cloudflareaccess.com",
          }),
        })
      ).status,
    ).toBe(401);
  });
  describe("AWS ALB", () => {
    const signer =
      "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/web/abc";
    const keyUrl = "https://public-keys.auth.elb.eu-west-1.amazonaws.com/ec-1";
    const alb = {
      sub: "s1",
      email: "a@example.test",
      email_verified: true,
      exp: NOW + 60,
      iss: "https://idp.example.test",
    };
    const setupAlb = async (extra: Partial<SignedProxySettings> = {}) => {
      const pem = await pemOf(ec);
      const f = fakeFetch({ [keyUrl]: () => ({ body: pem }) });
      return {
        ...(await setup(
          proxy({ preset: "aws-alb", signer, ...extra }),
          f.fetch,
        )),
        f,
      };
    };
    it("verifies a padded standard-base64 ES256 token against the PEM fetched by kid", async () => {
      const { call, f } = await setupAlb();
      const token = await mint(ec, alb, {
        albEncoding: true,
        header: { signer, iss: alb.iss, client: "c" },
      });
      expect(token).toMatch(/=/);
      expect(
        (await call("/api/0/", { "x-amzn-oidc-data": token })).status,
      ).toBe(200);
      expect(
        (await call("/api/0/", { "x-amzn-oidc-data": token })).status,
      ).toBe(200);
      expect(f.calls).toEqual([keyUrl]);
    });
    it("rejects a wrong signer, an expired token and a bad signature", async () => {
      const { call } = await setupAlb();
      const header = { signer, iss: alb.iss };
      const wrong = await mint(ec, alb, {
        albEncoding: true,
        header: { ...header, signer: signer.replace("web", "other") },
      });
      const old = await mint(
        ec,
        { ...alb, exp: NOW - 600 },
        { albEncoding: true, header },
      );
      const forged = await mint(ec, alb, {
        albEncoding: true,
        header,
        tamper: true,
      });
      for (const t of [wrong, old, forged])
        expect((await call("/api/0/", { "x-amzn-oidc-data": t })).status).toBe(
          401,
        );
    });
    it("uses the header exp when the payload carries none", async () => {
      const { call } = await setupAlb();
      const { exp: _exp, ...noExp } = alb;
      const token = await mint(ec, noExp, {
        albEncoding: true,
        header: { signer, exp: String(NOW + 60) },
      });
      expect(
        (await call("/api/0/", { "x-amzn-oidc-data": token })).status,
      ).toBe(200);
    });
    it("requires the signer and a keyUrl for a non-commercial ARN", () => {
      expect(() =>
        createApiApp({
          store: new MemoryActiveStore(),
          clock: new FakeClock(),
          auth: proxy({
            preset: "aws-alb",
            audience: "x",
            signer:
              "arn:aws-us-gov:elasticloadbalancing:us-gov-west-1:123456789012:loadbalancer/app/a/b",
          }),
        }),
      ).toThrow(/keyUrl/);
    });
  });
  it("Pomerium: assertion header, service-domain audience and issuer, JWKS under /.well-known/pomerium", async () => {
    const host = "errtraq.corp.example.test";
    const f = fakeFetch({
      [`https://${host}/.well-known/pomerium/jwks.json`]: () => ({
        body: JSON.stringify({ keys: [ec.publicJwk] }),
      }),
    });
    const { call } = await setup(
      proxy({ preset: "pomerium", audience: host }),
      f.fetch,
    );
    const p = {
      iss: host,
      aud: host,
      sub: "u",
      email: "a@example.test",
      iat: NOW,
      exp: NOW + 300,
    };
    expect(
      (await call("/api/0/", { "x-pomerium-jwt-assertion": await mint(ec, p) }))
        .status,
    ).toBe(200);
    expect(
      (
        await call("/api/0/", {
          "x-pomerium-jwt-assertion": await mint(ec, {
            ...p,
            aud: "x.example.test",
          }),
        })
      ).status,
    ).toBe(401);
  });
  it("generic: any header with its own key source", async () => {
    const { call } = await setup(
      proxy({
        preset: "generic",
        header: "x-assert",
        issuer: ISS,
        audience: "errtraq",
        jwks: { keys: [rsa.publicJwk] },
        assumeEmailVerified: true,
      }),
    );
    const t = await mint(rsa, claims({ email_verified: undefined }));
    expect((await call("/api/0/", { "x-assert": t })).status).toBe(200);
  });
  it("does not trust the email of a proxy that does not assert verification unless told to", async () => {
    const { call } = await setup(
      proxy({
        preset: "generic",
        header: "x-assert",
        issuer: ISS,
        audience: "errtraq",
        jwks: { keys: [rsa.publicJwk] },
      }),
    );
    expect(
      (
        await call("/api/0/", {
          "x-assert": await mint(rsa, claims({ email_verified: undefined })),
        })
      ).status,
    ).toBe(403);
  });

  it("requires the CSRF header and a JSON content type for proxy writes only", async () => {
    const auth: AuthSettings = {
      ...proxy({
        preset: "generic",
        header: "x-assert",
        issuer: ISS,
        audience: "errtraq",
        jwks: { keys: [rsa.publicJwk] },
        assumeEmailVerified: true,
      }),
    };
    const { call, boot } = await setup(auth);
    const assertion = { "x-assert": await mint(rsa, claims()) };
    const url = `/api/0/projects/org/project/issues/nope`;
    const put = (headers: Record<string, string>) =>
      call(url, { ...assertion, ...headers }, { method: "PUT", body: "{}" });
    expect((await put({})).status).toBe(403);
    expect(
      (await put({ "x-errtraq-csrf": "1", "content-type": "text/plain" }))
        .status,
    ).toBe(403);
    expect(
      (await put({ "x-errtraq-csrf": "0", "content-type": "application/json" }))
        .status,
    ).toBe(403);
    // Past the CSRF check the request reaches the route (404 for an unknown issue).
    expect((await put(csrfWrite)).status).not.toBe(403);
    expect(((await (await put({})).json()) as { detail: string }).detail).toBe(
      "CSRF check failed",
    );
    // Reads and Bearer API tokens are unaffected.
    expect((await call("/api/0/", assertion)).status).toBe(200);
    const token = await call(url, bearer(await secret()), {
      method: "PUT",
      body: "{}",
      headers: { "content-type": "text/plain" },
    });
    expect(token.status).not.toBe(403);
    void boot;
  });

  it("precedence: the proxy, then a Bearer JWT; a failed assertion is final", async () => {
    const auth: AuthSettings = {
      ...oidc(),
      proxy: proxy({
        preset: "generic",
        header: "x-assert",
        issuer: ISS,
        audience: "errtraq",
        jwks: { keys: [ec.publicJwk] },
        assumeEmailVerified: true,
      }).proxy,
    };
    const { call } = await setup(auth);
    const jwt = await mint(rsa, claims());
    const good = await mint(ec, claims({ sub: "proxy-user" }));
    const bad = await mint(ec, claims({ sub: "proxy-user" }), { tamper: true });
    const kindOf = async (h: Record<string, string>) =>
      (
        (await (await call("/api/0/", h)).json()) as {
          errtraq?: { principal: { kind: string } };
        }
      ).errtraq?.principal.kind;
    expect(await kindOf({ ...bearer(await secret()), "x-assert": good })).toBe(
      "proxy",
    );
    expect(await kindOf(bearer(await secret()))).toBe("errtraq");
    expect(await kindOf({ ...bearer(jwt), "x-assert": good })).toBe("proxy");
    expect(await kindOf(bearer(jwt))).toBe("oidc");
    // A forged assertion is a 401 even beside a valid Bearer JWT.
    expect(
      (await call("/api/0/", { ...bearer(jwt), "x-assert": bad })).status,
    ).toBe(401);
    // The proxy comes first: a valid assertion is answered before any Bearer is looked at.
    expect(
      (await call("/api/0/", { ...bearer("errtraq_nope"), "x-assert": good }))
        .status,
    ).toBe(200);
    // Without an assertion, a Bearer that is not a JWT is refused.
    expect((await call("/api/0/", bearer("errtraq_nope"))).status).toBe(401);
    // An unconfigured header is never read.
    expect(
      (await call("/api/0/", { "x-goog-iap-jwt-assertion": good })).status,
    ).toBe(401);
  });
});

describe("proxyTrusted: the platform says the request did not come through the proxy", () => {
  const secret = "s3cret-shared-value-123";
  const auth: AuthSettings = {
    issuers: [],
    proxy: {
      kind: "unsigned",
      trustUnsignedHeaders: true,
      preset: "oauth2-proxy",
      secretHeader: "x-errtraq-proxy-secret",
      secret,
      grants: [
        { claim: "groups", value: "ops", org: "org", scopes: [...write] },
      ],
    },
  };
  const headers = {
    "x-forwarded-user": "alice",
    "x-forwarded-groups": "ops",
    "x-errtraq-proxy-secret": secret,
  };
  async function appFor(trusted: (env: unknown) => boolean) {
    const store = new MemoryActiveStore();
    const clock = new FakeClock("2025-01-01T00:00:00.000Z");
    await bootstrapProject({
      store,
      kv: new MemoryKV(clock),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "project",
    });
    return createApiApp({
      store,
      clock,
      auth: { ...auth, issuers: [...ta.settings.issuers] },
      proxyTrusted: trusted,
    });
  }
  const viaProxy = (env: unknown) =>
    (env as { via?: string } | undefined)?.via === "proxy";
  it("skips the proxy source for an untrusted request and falls through to a Bearer JWT", async () => {
    const app = await appFor(viaProxy);
    const proxy = { via: "proxy" };
    const direct = { via: "direct" };
    expect((await app.request("/api/0/", { headers }, proxy)).status).toBe(200);
    // Not through the proxy: the headers authenticate nobody and are not an error by themselves.
    expect((await app.request("/api/0/", { headers }, direct)).status).toBe(
      401,
    );
    expect((await app.request("/api/0/", { headers }, undefined)).status).toBe(
      401,
    );
    const jwt = bearer(await mintErrtraq());
    expect(
      (
        await app.request(
          "/api/0/",
          { headers: { ...headers, ...jwt } },
          direct,
        )
      ).status,
    ).toBe(200);
    // A client cannot say it came through the proxy: only the platform's env decides.
    expect(
      (
        await app.request(
          "/api/0/?via=proxy",
          { headers: { ...headers, via: "proxy", "x-via": "proxy" } },
          direct,
        )
      ).status,
    ).toBe(401);
  });
});
describe("unsigned identity headers", () => {
  const secret = "s3cret-shared-value-123";
  const grants = [
    { claim: "groups", value: "ops", org: "org", scopes: [...write] },
  ];
  const unsigned = (
    extra: Partial<UnsignedProxySettings> = {},
  ): AuthSettings => ({
    issuers: [],
    proxy: {
      kind: "unsigned",
      trustUnsignedHeaders: true,
      preset: "oauth2-proxy",
      secretHeader: "x-errtraq-proxy-secret",
      secret,
      grants,
      ...extra,
    },
  });
  const forwarded = {
    "x-forwarded-user": "alice",
    "x-forwarded-email": "alice@example.test",
    "x-forwarded-groups": " dev , ops,, ",
  };
  it("accepts oauth2-proxy headers carrying the shared secret", async () => {
    const { call } = await setup(unsigned());
    const res = await call("/api/0/", {
      ...forwarded,
      "x-errtraq-proxy-secret": secret,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      user: { id: "alice" },
      errtraq: { principal: { kind: "proxy" } },
    });
  });
  it("answers 401 to forged headers: no secret, a wrong secret, a prefix, a longer secret", async () => {
    const { call } = await setup(unsigned());
    for (const headers of [
      forwarded,
      { ...forwarded, "x-errtraq-proxy-secret": "wrong" },
      { ...forwarded, "x-errtraq-proxy-secret": secret.slice(0, -1) },
      { ...forwarded, "x-errtraq-proxy-secret": `${secret}x` },
      { "x-errtraq-proxy-secret": secret },
    ])
      expect((await call("/api/0/", headers)).status).toBe(401);
  });
  it("does not fall through to a Bearer JWT when forged headers are present", async () => {
    const both: AuthSettings = { ...oidc(), proxy: unsigned().proxy };
    const { call } = await setup(both);
    const jwt = await mint(rsa, claims());
    expect(
      (await call("/api/0/", { ...bearer(jwt), ...forwarded })).status,
    ).toBe(401);
    expect((await call("/api/0/", bearer(jwt))).status).toBe(200);
  });
  it("caps the group list (count and length) before matching", async () => {
    const { call } = await setup(unsigned());
    const many = [
      ...Array.from({ length: 150 }, (_, i) => `g${i}`),
      "ops",
    ].join(",");
    const res = await call("/api/0/", {
      ...forwarded,
      "x-forwarded-groups": many,
      "x-errtraq-proxy-secret": secret,
    });
    expect(res.status).toBe(403);
    const long = await call("/api/0/", {
      ...forwarded,
      "x-forwarded-groups": `${"o".repeat(300)}`,
      "x-errtraq-proxy-secret": secret,
    });
    expect(long.status).toBe(403);
  });
  it("decodes Azure App Service X-MS-CLIENT-PRINCIPAL (base64 JSON) and role_typ", async () => {
    const principal = btoa(
      JSON.stringify({
        auth_typ: "aad",
        name_typ: "name",
        role_typ:
          "http://schemas.microsoft.com/ws/2008/06/identity/claims/role",
        claims: [
          { typ: "groups", val: "g-1" },
          { typ: "groups", val: "g-ops" },
          {
            typ: "http://schemas.microsoft.com/ws/2008/06/identity/claims/role",
            val: "Reader",
          },
        ],
      }),
    );
    const azure = (claim: string, value: string) =>
      setup(
        unsigned({
          preset: "azure-app-service",
          grants: [{ claim, value, org: "org", scopes: [...read] }],
        }),
      );
    const headers = {
      "x-ms-client-principal": principal,
      "x-ms-client-principal-id": "oid-1",
      "x-errtraq-proxy-secret": secret,
    };
    expect(
      (await (await azure("groups", "g-ops")).call("/api/0/", headers)).status,
    ).toBe(200);
    expect(
      (await (await azure("roles", "Reader")).call("/api/0/", headers)).status,
    ).toBe(200);
    expect(
      (
        await (
          await azure("groups", "g-ops")
        ).call("/api/0/", { ...headers, "x-errtraq-proxy-secret": "no" })
      ).status,
    ).toBe(401);
  });
  it("supports a custom header-to-claim mapping and emailVerified", async () => {
    const { call } = await setup(
      unsigned({
        preset: "custom",
        mapping: [
          { header: "x-user", claim: "sub" },
          { header: "x-mail", claim: "email" },
        ],
        emailVerified: true,
        grants: [
          {
            claim: "email",
            value: "bob@example.test",
            org: "org",
            scopes: [...read],
          },
        ],
      }),
    );
    const res = await call("/api/0/", {
      "x-user": "bob",
      "x-mail": "bob@example.test",
      "x-errtraq-proxy-secret": secret,
    });
    expect(res.status).toBe(200);
  });
});

describe("whoami identity and caching", () => {
  const NO_STORE = "private, no-store";
  const SECRET = "s3cret-shared-value-123";
  type Who = {
    auth: { scopes: string[] };
    user: Record<string, unknown> | null;
    errtraq: {
      principal: {
        kind: string;
        organization?: { id: string; slug: string };
      };
    };
  };
  const who = async (res: Response) => (await res.json()) as Who;
  const unsigned = (
    extra: Partial<UnsignedProxySettings> = {},
  ): AuthSettings => ({
    issuers: [],
    proxy: {
      kind: "unsigned",
      trustUnsignedHeaders: true,
      preset: "oauth2-proxy",
      secretHeader: "x-errtraq-proxy-secret",
      secret: SECRET,
      grants: [
        { claim: "groups", value: "ops", org: "org", scopes: [...read] },
      ],
      ...extra,
    },
  });
  const forwarded = (extra: Record<string, string> = {}) => ({
    "x-forwarded-user": "alice",
    "x-forwarded-email": "alice@example.test",
    "x-forwarded-groups": "ops",
    "x-errtraq-proxy-secret": SECRET,
    ...extra,
  });

  it("errtraq-signed JWT: the subject under user, no display name, the organization is resolved", async () => {
    const { call, boot } = await setup();
    const res = await call("/api/0/", bearer(await secret()));
    const body = await who(res);
    expect(body.user).toEqual({ id: "errtraq" });
    expect(body.errtraq.principal).toEqual({
      kind: "errtraq",
      organization: { id: boot.org.id, slug: "org" },
    });
    expect(body.auth.scopes).toEqual(["event:read", "event:write"]);
  });

  it("OIDC: name, email and id under user, organization beside the kind", async () => {
    const { call, boot } = await setup(oidc());
    const res = await call(
      "/api/0/",
      bearer(await mint(rsa, claims({ name: "  Ann\u0007 Lee  " }))),
    );
    const body = await who(res);
    expect(body.user).toEqual({
      id: "user-1",
      email: "a@example.test",
      name: "Ann Lee",
    });
    expect(body.errtraq.principal).toEqual({
      kind: "oidc",
      organization: { id: boot.org.id, slug: "org" },
    });
  });

  it("signed proxy: the same shape with kind proxy", async () => {
    const { call } = await setup({
      issuers: [],
      proxy: {
        kind: "signed",
        preset: "generic",
        header: "x-assertion",
        jwks: { keys: [rsa.publicJwk] },
        issuer: ISS,
        audience: "errtraq",
        grants: [
          {
            claim: "email",
            value: "a@example.test",
            org: "org",
            scopes: [...read],
          },
        ],
      } as unknown as SignedProxySettings,
    });
    const res = await call("/api/0/", {
      "x-assertion": await mint(
        rsa,
        claims({ preferred_username: "ann", nickname: "annie" }),
      ),
    });
    expect(res.status).toBe(200);
    const body = await who(res);
    expect(body.user).toEqual({
      id: "user-1",
      email: "a@example.test",
      name: "ann",
    });
    expect(body.errtraq.principal.kind).toBe("proxy");
    expect(body.errtraq.principal.organization?.slug).toBe("org");
  });

  it("unsigned proxy: X-Forwarded-Preferred-Username becomes the display name", async () => {
    const { call } = await setup(unsigned());
    const withName = await who(
      await call(
        "/api/0/",
        forwarded({ "x-forwarded-preferred-username": "alice.p" }),
      ),
    );
    expect(withName.user).toEqual({
      id: "alice",
      email: "alice@example.test",
      name: "alice.p",
    });
    expect(withName.errtraq.principal.kind).toBe("proxy");
    const without = await who(await call("/api/0/", forwarded()));
    expect(without.user).toEqual({ id: "alice", email: "alice@example.test" });
  });

  it("display name: allow-list order, strings only, trimmed, no control characters, 256 cap", async () => {
    const { call } = await setup(oidc());
    const name = async (extra: Record<string, unknown>) =>
      (await who(await call("/api/0/", bearer(await mint(rsa, claims(extra))))))
        .user?.name;
    expect(
      await name({ name: "N", preferred_username: "P", nickname: "K" }),
    ).toBe("N");
    expect(await name({ preferred_username: "P", nickname: "K" })).toBe("P");
    expect(await name({ nickname: "K" })).toBe("K");
    // A non-string or empty value is dropped and the next claim is used.
    expect(await name({ name: 42, preferred_username: "P" })).toBe("P");
    expect(await name({ name: ["A"], nickname: "K" })).toBe("K");
    expect(await name({ name: "   ", nickname: "K" })).toBe("K");
    expect(await name({ name: "\u0000\u001f\u007f", nickname: "K" })).toBe("K");
    expect(await name({ name: "a\nb\tc\u0085d" })).toBe("abcd");
    expect(await name({ given_name: "G", family_name: "F" })).toBeUndefined();
    const long = await name({ name: "x".repeat(1000) });
    expect(long).toBe("x".repeat(256));
  });

  it("never returns claims outside the allow-list, the raw assertion or groups", async () => {
    const { call } = await setup(oidc());
    const token = await mint(
      rsa,
      claims({
        groups: ["viewers", "secret-group"],
        hd: "corp.example.test",
        custom_claim: "do-not-leak",
        roles: ["admin"],
        name: "Ann",
      }),
    );
    const res = await call("/api/0/", bearer(token));
    const text = await res.text();
    for (const leaked of [
      "secret-group",
      "viewers",
      "corp.example.test",
      "do-not-leak",
      "admin",
      token,
      "custom_claim",
      "groups",
    ])
      expect(text).not.toContain(leaked);
    expect(Object.keys((JSON.parse(text) as Who).user ?? {}).sort()).toEqual([
      "email",
      "id",
      "name",
    ]);
    // The unsigned proxy's forwarded groups and secret do not leak either.
    const px = await setup(unsigned());
    const forwardedText = await (await px.call("/api/0/", forwarded())).text();
    expect(forwardedText).not.toContain("ops");
    expect(forwardedText).not.toContain(SECRET);
  });

  it("omits the organization instead of failing when it cannot be resolved", async () => {
    const { call, store } = await setup();
    const spy = vi.spyOn(store.projects, "getOrg").mockResolvedValue(null);
    const res = await call("/api/0/", bearer(await secret()));
    expect(res.status).toBe(200);
    expect((await who(res)).errtraq.principal).toEqual({ kind: "errtraq" });
    spy.mockRestore();
  });

  it("sets Cache-Control: private, no-store on success, 401, 403 and 404", async () => {
    const { call } = await setup(oidc());
    const ok = await call("/api/0/", bearer(await secret()));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe(NO_STORE);
    const anon = await call("/api/0/");
    expect(anon.status).toBe(401);
    expect(anon.headers.get("cache-control")).toBe(NO_STORE);
    const bad = await call("/api/0/", bearer("errtraq_wrong"));
    expect(bad.status).toBe(401);
    expect(bad.headers.get("cache-control")).toBe(NO_STORE);
    // 403: a valid identity without enough scope for a write.
    const forbidden = await call(
      "/api/0/organizations/org/releases",
      bearer(await mint(rsa, claims())),
      { method: "POST", body: "{}" },
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("cache-control")).toBe(NO_STORE);
    // 403 from the grant resolution.
    const noGrant = await call(
      "/api/0/",
      bearer(await mint(rsa, claims({ groups: ["nobody"] }))),
    );
    expect(noGrant.status).toBe(403);
    expect(noGrant.headers.get("cache-control")).toBe(NO_STORE);
    // 404 after authentication, from a handler and from no route at all.
    const missing = await call(
      "/api/0/organizations/nope/projects/",
      bearer(await secret()),
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe(NO_STORE);
    const unrouted = await call("/api/0/no-such-route", bearer(await secret()));
    expect(unrouted.status).toBe(404);
    expect(unrouted.headers.get("cache-control")).toBe(NO_STORE);
  });
});
