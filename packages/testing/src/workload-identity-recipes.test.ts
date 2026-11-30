import { bootstrapProject, parseAuthSettings } from "@moriyoshi/errtraq-core";
import { createApiApp, type FetchLike } from "@moriyoshi/errtraq-http";
import { beforeAll, describe, expect, it } from "vitest";
import {
  fakeFetch,
  generateKey,
  mint,
  NOW,
  type TestKey,
} from "./jwt-fixtures.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

/**
 * The workload-identity recipes of docs/content/docs/auth/machine-clients.mdx (TI-e). Each
 * `issuers` entry below is the one the recipe shows (example values), parsed by the real settings
 * parser and exercised through the real API app. The tokens are synthetic: claims follow each
 * provider's published shape, signed with a local key. Nothing here talks to a real provider.
 */
const RO = ["event:read"] as const;
let key: TestKey;
beforeAll(async () => {
  key = await generateKey("RS256", "wi-1");
});

async function setup(entry: Record<string, unknown>, fetchFn?: FetchLike) {
  const store = new MemoryActiveStore();
  const clock = new FakeClock("2025-01-01T00:00:00.000Z");
  await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "my-org",
    projectSlug: "project",
  });
  const settings = parseAuthSettings({ issuers: [entry] });
  const app = createApiApp({
    store,
    clock,
    auth: settings,
    ...(fetchFn ? { authFetch: fetchFn } : {}),
  });
  const status = async (token: string) =>
    (
      await app.request("/api/0/", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;
  return { settings, status };
}
const timing = (life = 3600) => ({
  iat: NOW - 5,
  nbf: NOW - 5,
  exp: NOW - 5 + life,
});
const discovery = (iss: string, jwksUri: string) =>
  fakeFetch({
    [`${iss.replace(/\/+$/, "")}/.well-known/openid-configuration`]: () => ({
      body: JSON.stringify({ issuer: iss, jwks_uri: jwksUri }),
    }),
    [jwksUri]: () => ({ body: JSON.stringify({ keys: [key.publicJwk] }) }),
  });

describe("GCP service-account ID tokens", () => {
  const ISS = "https://accounts.google.com";
  const SA = "errtraq-client@example-project.iam.gserviceaccount.com";
  const entry = {
    issuer: ISS,
    audience: "https://errtraq.example.com",
    algorithms: ["RS256"],
    grants: [{ claim: "email", value: SA, org: "my-org", scopes: [...RO] }],
  };
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: ISS,
    aud: "https://errtraq.example.com",
    azp: "123456789012345678901",
    sub: "123456789012345678901",
    email: SA,
    email_verified: true,
    ...timing(),
    ...extra,
  });
  it("accepts the token, with keys found by discovery, and rejects the wrong ones", async () => {
    const f = discovery(ISS, "https://www.googleapis.com/oauth2/v3/certs");
    const { status } = await setup(entry, f.fetch);
    expect(await status(await mint(key, claims()))).toBe(200);
    expect(f.calls[0]).toBe(`${ISS}/.well-known/openid-configuration`);
    expect(
      await status(
        await mint(key, claims({ aud: "https://other.example.com" })),
      ),
    ).toBe(401);
    expect(
      await status(
        await mint(key, claims({ exp: NOW - 400, iat: NOW - 4000 })),
      ),
    ).toBe(401);
    expect(
      await status(
        await mint(key, claims({ iss: "https://evil.example.com" })),
      ),
    ).toBe(401);
    expect(
      await status(
        await mint(
          key,
          claims({ email: "other@example-project.iam.gserviceaccount.com" }),
        ),
      ),
    ).toBe(403);
  });
  it("needs email_verified true for an email grant", async () => {
    const f = discovery(ISS, "https://www.googleapis.com/oauth2/v3/certs");
    const { status } = await setup(entry, f.fetch);
    expect(
      await status(await mint(key, claims({ email_verified: false }))),
    ).toBe(403);
    expect(
      await status(await mint(key, claims({ email_verified: undefined }))),
    ).toBe(403);
  });
  it("can grant on the numeric sub instead", async () => {
    const f = discovery(ISS, "https://www.googleapis.com/oauth2/v3/certs");
    const { status } = await setup(
      {
        ...entry,
        grants: [
          {
            claim: "sub",
            value: "123456789012345678901",
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    expect(
      await status(await mint(key, claims({ email_verified: false }))),
    ).toBe(200);
    expect(await status(await mint(key, claims({ sub: "999" })))).toBe(403);
  });
});

describe("Kubernetes projected service-account tokens", () => {
  const SUB = "system:serviceaccount:apps:reporter";
  const claims = (iss: string, extra: Record<string, unknown> = {}) => ({
    iss,
    aud: ["https://errtraq.example.com"],
    sub: SUB,
    "kubernetes.io": {
      namespace: "apps",
      serviceaccount: {
        name: "reporter",
        uid: "11111111-2222-3333-4444-555555555555",
      },
      pod: {
        name: "reporter-abc",
        uid: "66666666-7777-8888-9999-000000000000",
      },
    },
    ...timing(),
    ...extra,
  });
  const grants = [{ claim: "sub", value: SUB, org: "my-org", scopes: [...RO] }];

  it("public discovery (EKS style issuer)", async () => {
    const ISS =
      "https://oidc.eks.eu-west-1.amazonaws.com/id/ABCDEF0123456789ABCDEF0123456789";
    const f = discovery(ISS, `${ISS}/keys`);
    const { status } = await setup(
      {
        issuer: ISS,
        audience: "https://errtraq.example.com",
        algorithms: ["RS256"],
        grants,
      },
      f.fetch,
    );
    expect(await status(await mint(key, claims(ISS)))).toBe(200);
    expect(
      await status(
        await mint(
          key,
          claims(ISS, { aud: ["https://kubernetes.default.svc"] }),
        ),
      ),
    ).toBe(401);
    expect(
      await status(
        await mint(
          key,
          claims(ISS, { sub: "system:serviceaccount:apps:other" }),
        ),
      ),
    ).toBe(403);
    expect(
      await status(
        await mint(key, claims(ISS, { exp: NOW - 400, iat: NOW - 4000 })),
      ),
    ).toBe(401);
  });
  it("inline JWKS (issuer not reachable): no network is used", async () => {
    const ISS = "https://kubernetes.default.svc.cluster.local";
    const f = fakeFetch({});
    const { status } = await setup(
      {
        issuer: ISS,
        audience: "https://errtraq.example.com",
        algorithms: ["RS256"],
        // the output of `kubectl get --raw /openid/v1/jwks`
        jwks: { keys: [key.publicJwk] },
        grants,
      },
      f.fetch,
    );
    expect(await status(await mint(key, claims(ISS)))).toBe(200);
    expect(
      await status(await mint(key, claims(ISS, { aud: ["errtraq-other"] }))),
    ).toBe(401);
    expect(f.calls).toEqual([]);
  });
  it("a plain kubernetes.io claim is one exact key, not a path, so it matches nothing", async () => {
    const ISS = "https://kubernetes.default.svc.cluster.local";
    const { status } = await setup({
      issuer: ISS,
      audience: "https://errtraq.example.com",
      jwks: { keys: [key.publicJwk] },
      grants: [
        {
          claim: "kubernetes.io",
          value: "apps",
          org: "my-org",
          scopes: [...RO],
        },
      ],
    });
    expect(await status(await mint(key, claims(ISS)))).toBe(403);
  });
  it("namespace and service account through the nested claim", async () => {
    const ISS = "https://kubernetes.default.svc.cluster.local";
    const { status } = await setup({
      issuer: ISS,
      audience: "https://errtraq.example.com",
      jwks: { keys: [key.publicJwk] },
      grants: [
        {
          all: [
            { claim: ["kubernetes.io", "namespace"], value: "apps" },
            {
              claim: ["kubernetes.io", "serviceaccount", "name"],
              value: "reporter",
            },
          ],
          org: "my-org",
          scopes: [...RO],
        },
      ],
    });
    expect(await status(await mint(key, claims(ISS)))).toBe(200);
    const k = (ns: string, sa: string) => ({
      "kubernetes.io": { namespace: ns, serviceaccount: { name: sa } },
    });
    expect(
      await status(await mint(key, claims(ISS, k("other", "reporter")))),
    ).toBe(403);
    expect(await status(await mint(key, claims(ISS, k("apps", "other"))))).toBe(
      403,
    );
    expect(
      await status(
        await mint(key, claims(ISS, { "kubernetes.io": undefined })),
      ),
    ).toBe(403);
  });
});

describe("GitHub Actions and GitLab CI presets for machine clients", () => {
  const GH = "https://token.actions.githubusercontent.com";
  const GL = "https://gitlab.example.test";
  it("github-actions: grant on sub to restrict by branch or environment", async () => {
    const f = discovery(GH, `${GH}/.well-known/jwks`);
    const { status, settings } = await setup(
      {
        preset: "github-actions",
        audience: "https://errtraq.example.com",
        grants: [
          {
            claim: "sub",
            value: "repo:acme/web:ref:refs/heads/main",
            org: "my-org",
            scopes: [...RO],
          },
          {
            claim: "sub",
            value: "repo:acme/web:environment:production",
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    expect(settings.issuers[0]).toMatchObject({
      issuer: GH,
      algorithms: ["RS256"],
    });
    const c = (sub: string, extra: Record<string, unknown> = {}) => ({
      iss: GH,
      aud: "https://errtraq.example.com",
      sub,
      repository: "acme/web",
      repository_owner: "acme",
      ...timing(300),
      ...extra,
    });
    expect(
      await status(await mint(key, c("repo:acme/web:ref:refs/heads/main"))),
    ).toBe(200);
    expect(
      await status(await mint(key, c("repo:acme/web:environment:production"))),
    ).toBe(200);
    expect(
      await status(await mint(key, c("repo:acme/web:ref:refs/heads/feature"))),
    ).toBe(403);
    expect(await status(await mint(key, c("repo:acme/web:pull_request")))).toBe(
      403,
    );
    expect(
      await status(
        await mint(
          key,
          c("repo:acme/other:ref:refs/heads/main", {
            repository: "acme/other",
          }),
        ),
      ),
    ).toBe(403);
    expect(
      await status(
        await mint(
          key,
          c("repo:acme/web:ref:refs/heads/main", {
            aud: "https://github.com/acme",
          }),
        ),
      ),
    ).toBe(401);
    expect(
      await status(
        await mint(
          key,
          c("repo:acme/web:ref:refs/heads/main", {
            exp: NOW - 400,
            iat: NOW - 700,
          }),
        ),
      ),
    ).toBe(401);
  });
  it("two grants are alternatives, not a conjunction: repository plus ref admits every branch", async () => {
    const f = discovery(GH, `${GH}/.well-known/jwks`);
    const { status } = await setup(
      {
        preset: "github-actions",
        audience: "https://errtraq.example.com",
        grants: [
          {
            claim: "repository",
            value: "acme/web",
            org: "my-org",
            scopes: [...RO],
          },
          {
            claim: "ref",
            value: "refs/heads/main",
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    const token = await mint(key, {
      iss: GH,
      aud: "https://errtraq.example.com",
      sub: "repo:acme/web:ref:refs/heads/feature",
      repository: "acme/web",
      ref: "refs/heads/feature",
      ...timing(300),
    });
    expect(await status(token)).toBe(200);
  });
  it("github-actions: repository AND ref in one grant, and repository AND environment", async () => {
    const f = discovery(GH, `${GH}/.well-known/jwks`);
    const { status } = await setup(
      {
        preset: "github-actions",
        audience: "https://errtraq.example.com",
        grants: [
          {
            claim: "repository",
            value: "acme/web",
            all: [{ claim: "ref", value: "refs/heads/main" }],
            org: "my-org",
            scopes: [...RO],
          },
          {
            all: [
              { claim: "repository", value: "acme/web" },
              { claim: "environment", value: "production" },
            ],
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    const c = (extra: Record<string, unknown>) => ({
      iss: GH,
      aud: "https://errtraq.example.com",
      sub: "repo:acme/web:x",
      repository: "acme/web",
      ...timing(300),
      ...extra,
    });
    expect(await status(await mint(key, c({ ref: "refs/heads/main" })))).toBe(
      200,
    );
    expect(
      await status(await mint(key, c({ environment: "production" }))),
    ).toBe(200);
    expect(
      await status(await mint(key, c({ ref: "refs/heads/feature" }))),
    ).toBe(403);
    expect(
      await status(
        await mint(
          key,
          c({ repository: "acme/other", ref: "refs/heads/main" }),
        ),
      ),
    ).toBe(403);
    expect(await status(await mint(key, c({ environment: "staging" })))).toBe(
      403,
    );
  });
  it("gitlab: grant on sub for a branch of one project", async () => {
    const f = discovery(GL, `${GL}/oauth/discovery/keys`);
    const { status, settings } = await setup(
      {
        preset: "gitlab",
        issuer: GL,
        audience: "https://errtraq.example.com",
        grants: [
          {
            claim: "sub",
            value: "project_path:acme/web:ref_type:branch:ref:main",
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    expect(settings.issuers[0]).toMatchObject({
      issuer: GL,
      algorithms: ["RS256"],
    });
    const c = (sub: string, extra: Record<string, unknown> = {}) => ({
      iss: GL,
      aud: "https://errtraq.example.com",
      sub,
      project_path: "acme/web",
      ref_protected: "true",
      ...timing(300),
      ...extra,
    });
    expect(
      await status(
        await mint(key, c("project_path:acme/web:ref_type:branch:ref:main")),
      ),
    ).toBe(200);
    expect(
      await status(
        await mint(key, c("project_path:acme/web:ref_type:branch:ref:dev")),
      ),
    ).toBe(403);
    expect(
      await status(
        await mint(
          key,
          c("project_path:acme/web:ref_type:branch:ref:main", { aud: "x" }),
        ),
      ),
    ).toBe(401);
  });
  it("gitlab: ref_protected is a string claim", async () => {
    const f = discovery(GL, `${GL}/oauth/discovery/keys`);
    const { status } = await setup(
      {
        preset: "gitlab",
        issuer: GL,
        audience: "https://errtraq.example.com",
        grants: [
          {
            claim: "ref_protected",
            value: "true",
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    const c = (v: unknown) => ({
      iss: GL,
      aud: "https://errtraq.example.com",
      sub: "project_path:acme/web:ref_type:branch:ref:main",
      ref_protected: v,
      ...timing(300),
    });
    expect(await status(await mint(key, c("true")))).toBe(200);
    expect(await status(await mint(key, c(true)))).toBe(403);
    expect(await status(await mint(key, c("false")))).toBe(403);
  });
  it("gitlab: project AND protected ref in one grant", async () => {
    const f = discovery(GL, `${GL}/oauth/discovery/keys`);
    const { status } = await setup(
      {
        preset: "gitlab",
        issuer: GL,
        audience: "https://errtraq.example.com",
        grants: [
          {
            claim: "project_path",
            value: "acme/web",
            all: [{ claim: "ref_protected", value: "true" }],
            org: "my-org",
            scopes: [...RO],
          },
        ],
      },
      f.fetch,
    );
    const c = (extra: Record<string, unknown>) => ({
      iss: GL,
      aud: "https://errtraq.example.com",
      sub: "project_path:acme/web:ref_type:branch:ref:main",
      project_path: "acme/web",
      ref_protected: "true",
      ...timing(300),
      ...extra,
    });
    expect(await status(await mint(key, c({})))).toBe(200);
    expect(await status(await mint(key, c({ ref_protected: "false" })))).toBe(
      403,
    );
    expect(
      await status(await mint(key, c({ project_path: "acme/other" }))),
    ).toBe(403);
  });
  it("both presets refuse a missing audience", () => {
    for (const preset of ["github-actions", "gitlab"])
      expect(() =>
        parseAuthSettings({
          issuers: [
            {
              preset,
              issuer: GL,
              grants: [{ claim: "sub", value: "x", org: "o", scopes: [...RO] }],
            },
          ],
        }),
      ).toThrow(/audience is required/);
  });
});

describe("Azure managed identity tokens", () => {
  const TENANT = "00000000-1111-2222-3333-444444444444";
  const OID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const APP_ID = "99999999-8888-7777-6666-555555555555";
  const AUD = "api://errtraq-example";
  const V1 = `https://sts.windows.net/${TENANT}/`;
  const KEYS = `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`;
  const v1 = (extra: Record<string, unknown> = {}) => ({
    iss: V1,
    aud: AUD,
    sub: OID,
    oid: OID,
    appid: APP_ID,
    tid: TENANT,
    idtyp: "app",
    ver: "1.0",
    ...timing(86400),
    ...extra,
  });
  const entry = {
    issuer: V1,
    audience: AUD,
    algorithms: ["RS256"],
    jwksUri: KEYS,
    grants: [{ claim: "oid", value: OID, org: "my-org", scopes: [...RO] }],
  };
  const keys = () =>
    fakeFetch({
      [KEYS]: () => ({ body: JSON.stringify({ keys: [key.publicJwk] }) }),
    });
  it("v1 token (the managed identity default): issuer with a trailing slash, explicit key URL, grant on oid", async () => {
    const f = keys();
    const { status } = await setup(entry, f.fetch);
    expect(await status(await mint(key, v1()))).toBe(200);
    expect(await status(await mint(key, v1({ aud: "api://other" })))).toBe(401);
    expect(await status(await mint(key, v1({ oid: "other-oid" })))).toBe(403);
    expect(
      await status(await mint(key, v1({ exp: NOW - 400, iat: NOW - 86800 }))),
    ).toBe(401);
    // another tenant's tokens name another issuer
    expect(
      await status(
        await mint(
          key,
          v1({
            iss: "https://sts.windows.net/ffffffff-0000-0000-0000-000000000000/",
          }),
        ),
      ),
    ).toBe(401);
    // the issuer must match without the trailing slash being dropped
    expect(
      await status(
        await mint(key, v1({ iss: `https://sts.windows.net/${TENANT}` })),
      ),
    ).toBe(401);
  });
  it("can grant on appid", async () => {
    const f = keys();
    const { status } = await setup(
      {
        ...entry,
        grants: [
          { claim: "appid", value: APP_ID, org: "my-org", scopes: [...RO] },
        ],
      },
      f.fetch,
    );
    expect(await status(await mint(key, v1()))).toBe(200);
    expect(await status(await mint(key, v1({ appid: "other" })))).toBe(403);
  });
  it("v2 token: issuer .../v2.0 by discovery, azp instead of appid", async () => {
    const V2 = `https://login.microsoftonline.com/${TENANT}/v2.0`;
    const f = discovery(V2, KEYS);
    const { status } = await setup(
      {
        issuer: V2,
        audience: APP_ID, // v2 tokens carry the API's client id as aud
        algorithms: ["RS256"],
        grants: [{ claim: "oid", value: OID, org: "my-org", scopes: [...RO] }],
      },
      f.fetch,
    );
    const v2 = (extra: Record<string, unknown> = {}) => ({
      iss: V2,
      aud: APP_ID,
      sub: OID,
      oid: OID,
      azp: APP_ID,
      tid: TENANT,
      ver: "2.0",
      ...timing(86400),
      ...extra,
    });
    expect(await status(await mint(key, v2()))).toBe(200);
    expect(await status(await mint(key, v2({ aud: "x" })))).toBe(401);
  });
});
