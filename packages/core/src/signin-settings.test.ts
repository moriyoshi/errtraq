import { describe, expect, it } from "vitest";
import {
  parseSigninSettings,
  resolveSignin,
  SIGNIN_DEFAULT_LIFETIME_SEC,
  type SigninIdentity,
  type SigninRule,
  signinMemberships,
} from "./signin-settings.js";
import { env, variable } from "./stack-model.js";
import {
  parseTokenIssuerSettings,
  tokenIssuerProblem,
} from "./token-issuer-settings.js";

const SEALING_KEY = "k".repeat(43);
const signin = (extra: Record<string, unknown> = {}) => ({
  clientId: "errtraq-ui",
  uiOrigins: ["https://errtraq.example.com"],
  github: { clientId: "Iv1.abc", clientSecret: "github-secret" },
  sealingKey: SEALING_KEY,
  rules: [{ githubOrg: "acme", org: "acme", scopes: ["event:read"] }],
  ...extra,
});
const parse = (raw: unknown, max = 24 * 3600) =>
  parseSigninSettings(raw, "signin", max);
const identity = (extra: Partial<SigninIdentity> = {}): SigninIdentity => ({
  provider: "github",
  id: "42",
  login: "Octocat",
  orgs: [],
  teams: [],
  ...extra,
});

describe("sign-in settings", () => {
  it("applies the defaults: 8 hours and the public GitHub", () => {
    const parsed = parse(signin());
    expect(parsed.lifetimeSec).toBe(SIGNIN_DEFAULT_LIFETIME_SEC);
    expect(parsed.github?.baseUrl).toBe("https://github.com");
    expect(parsed.github?.apiUrl).toBe("https://api.github.com");
    expect(parsed.uiOrigins).toEqual(["https://errtraq.example.com"]);
  });

  it("keeps the lifetime under the issuer's cap", () => {
    expect(parse(signin(), 3600).lifetimeSec).toBe(3600);
    expect(() => parse(signin({ lifetimeSec: 7200 }), 3600)).toThrow(
      /lifetimeSec/,
    );
    expect(() => parse(signin({ lifetimeSec: 60 }))).toThrow(/lifetimeSec/);
  });

  it("takes GitHub Enterprise Server roots", () => {
    const parsed = parse(
      signin({
        github: {
          clientId: "Iv1.abc",
          clientSecret: "s",
          baseUrl: "https://git.example.com/",
          apiUrl: "https://git.example.com/api/v3/",
        },
      }),
    );
    expect(parsed.github?.baseUrl).toBe("https://git.example.com");
    expect(parsed.github?.apiUrl).toBe("https://git.example.com/api/v3");
  });

  it("refuses a bad origin, an empty rule list and a sealing key of the wrong shape", () => {
    expect(() =>
      parse(signin({ uiOrigins: ["http://errtraq.example.com"] })),
    ).toThrow(/HTTPS/);
    expect(() =>
      parse(signin({ uiOrigins: ["https://errtraq.example.com/app"] })),
    ).toThrow(/path/);
    expect(() => parse(signin({ rules: [] }))).toThrow(/nobody signs in/);
    expect(() =>
      parse(signin({ sealingKey: `sha256:${"0".repeat(64)}` })),
    ).toThrow(/not the hash/);
  });

  it("needs exactly one matcher per rule and explicit scopes", () => {
    const bad = (r: Record<string, unknown>) =>
      expect(() => parse(signin({ rules: [r] }))).toThrow();
    bad({ org: "acme", scopes: ["event:read"] });
    bad({ user: "a", githubOrg: "b", org: "acme", scopes: ["event:read"] });
    bad({ user: "a", org: "acme", scopes: [] });
    bad({ user: "a", org: "acme", scopes: ["admin"] });
    bad({ team: "acme", org: "acme", scopes: ["event:read"] });
    bad({ team: "acme/x/y", org: "acme", scopes: ["event:read"] });
    bad({ userId: 0, org: "acme", scopes: ["event:read"] });
    bad({ user: "-bad", org: "acme", scopes: ["event:read"] });
  });
});

describe("sign-in rules", () => {
  const rules: SigninRule[] = [
    { githubOrg: "Acme", org: "acme", scopes: ["event:read"] },
    {
      team: "acme/OnCall",
      org: "acme",
      scopes: ["event:write", "alerts:read"],
    },
    { user: "octocat", org: "acme", scopes: ["erasure:read"] },
    { userId: 7, org: "other", scopes: ["event:read"] },
  ];

  it("asks GitHub only about the memberships the rules name", () => {
    expect(signinMemberships(rules)).toEqual({
      orgs: ["acme"],
      teams: ["acme/oncall"],
    });
    expect(signinMemberships([rules[2] as SigninRule])).toEqual({
      orgs: [],
      teams: [],
    });
  });

  it("unions the scopes of every matching rule in API order", () => {
    expect(
      resolveSignin(
        rules,
        identity({ orgs: ["acme"], teams: ["acme/oncall"] }),
      ),
    ).toEqual({
      ok: true,
      org: "acme",
      scopes: ["event:read", "event:write", "erasure:read", "alerts:read"],
      rules: [0, 1, 2],
    });
  });

  it("matches a login case-insensitively and a user id exactly", () => {
    expect(resolveSignin(rules, identity({ login: "OCTOCAT" }))).toMatchObject({
      ok: true,
      scopes: ["erasure:read"],
    });
    expect(
      resolveSignin(rules, identity({ id: "7", login: "someone" })),
    ).toMatchObject({ ok: true, org: "other" });
  });

  it("refuses nobody-matched and two organizations", () => {
    expect(
      resolveSignin(rules, identity({ login: "stranger", id: "1" })),
    ).toEqual({ ok: false, reason: "no_rule" });
    expect(resolveSignin(rules, identity({ id: "7" }))).toEqual({
      ok: false,
      reason: "two_orgs",
    });
  });
});

describe("tokenIssuer.signin", () => {
  const base = (extra: Record<string, unknown> = {}) => ({
    publicUrl: "https://tokens.example.com",
    signin: signin(),
    ...extra,
  });

  it("allows an issuer with sign-in and no machine clients", () => {
    const parsed = parseTokenIssuerSettings(base());
    expect(parsed.clients).toEqual([]);
    expect(parsed.signin?.clientId).toBe("errtraq-ui");
  });

  it("still needs clients without sign-in", () => {
    expect(() =>
      parseTokenIssuerSettings({ publicUrl: "https://tokens.example.com" }),
    ).toThrow(/clients must be a non-empty list/);
  });

  it("caps the sign-in lifetime by the issuer's", () => {
    expect(
      parseTokenIssuerSettings(base({ maxLifetimeSec: 3600 })).signin
        ?.lifetimeSec,
    ).toBe(3600);
  });

  const issuers = [
    {
      preset: "errtraq",
      issuer: "errtraq:prod",
      jwks: { keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B", kid: "k" }] },
    },
  ];
  it("needs the two secrets as references in a stack file", () => {
    const withRefs = base({
      signin: signin({
        github: { clientId: "Iv1.abc", clientSecret: variable("gh_secret") },
        sealingKey: env("ERRTRAQ_SIGNIN_SEALING_KEY"),
      }),
    });
    expect(tokenIssuerProblem({ tokenIssuer: withRefs, issuers })).toBe(
      undefined,
    );
    expect(tokenIssuerProblem({ tokenIssuer: base(), issuers })).toMatch(
      /clientSecret must be a config reference/,
    );
    expect(
      tokenIssuerProblem({ tokenIssuer: base(), issuers }, { resolved: true }),
    ).toBe(undefined);
  });
});

describe("Google sign-in settings and rules", () => {
  const google = (extra: Record<string, unknown> = {}) =>
    signin({
      github: undefined,
      google: {
        clientId: "123-abc.apps.googleusercontent.com",
        clientSecret: "google-secret",
      },
      rules: [{ domain: "Example.com", org: "acme", scopes: ["event:read"] }],
      ...extra,
    });
  const person = (extra: Partial<SigninIdentity> = {}): SigninIdentity => ({
    provider: "google",
    id: "1100",
    email: "ann@example.com",
    orgs: [],
    teams: [],
    ...extra,
  });

  it("defaults to Google's issuer and lowercases the domain", () => {
    const parsed = parse(google());
    expect(parsed.google?.issuer).toBe("https://accounts.google.com");
    expect(parsed.github).toBeUndefined();
    expect(parsed.rules[0]?.domain).toBe("example.com");
  });

  it("needs at least one provider, and takes both", () => {
    expect(() => parse(signin({ github: undefined }))).toThrow(
      /at least one of github and google/,
    );
    const both = parse(
      google({
        github: { clientId: "Iv1.abc", clientSecret: "s" },
        rules: [{ githubOrg: "acme", org: "acme", scopes: ["event:read"] }],
      }),
    );
    expect(both.github).toBeDefined();
    expect(both.google).toBeDefined();
  });

  it("refuses matchers of the other provider", () => {
    expect(() =>
      parse(
        google({
          rules: [{ githubOrg: "acme", org: "acme", scopes: ["event:read"] }],
        }),
      ),
    ).toThrow(/does not apply to Google/);
    expect(() =>
      parse(
        signin({
          rules: [
            { domain: "example.com", org: "acme", scopes: ["event:read"] },
          ],
        }),
      ),
    ).toThrow(/does not apply to GitHub/);
  });

  it("refuses a wildcard email and a bad domain", () => {
    for (const r of [
      { email: "*@example.com" },
      { email: "nobody" },
      { domain: "example" },
      { domain: "*.example.com" },
    ])
      expect(() =>
        parse(
          google({ rules: [{ ...r, org: "acme", scopes: ["event:read"] }] }),
        ),
      ).toThrow();
  });

  it("matches the Workspace domain and a verified email", () => {
    const rules: SigninRule[] = [
      { domain: "example.com", org: "acme", scopes: ["event:read"] },
      { email: "Boss@Example.com", org: "acme", scopes: ["event:write"] },
    ];
    expect(
      resolveSignin(rules, person({ domain: "example.com" })),
    ).toMatchObject({ ok: true, scopes: ["event:read"] });
    expect(
      resolveSignin(rules, person({ email: "boss@example.com" })),
    ).toMatchObject({ ok: true, scopes: ["event:write"] });
    // A personal account with an address at the domain carries no hd: not a member.
    expect(resolveSignin(rules, person())).toEqual({
      ok: false,
      reason: "no_rule",
    });
    // Without a verified email, an email rule never matches.
    expect(
      resolveSignin(rules, person({ email: undefined, id: "boss" })),
    ).toEqual({ ok: false, reason: "no_rule" });
  });

  it("needs Google's client secret as a reference in a stack file", () => {
    const issuers = [
      {
        preset: "errtraq",
        issuer: "errtraq:prod",
        jwks: { keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B", kid: "k" }] },
      },
    ];
    const tokenIssuer = (secret: unknown) => ({
      publicUrl: "https://tokens.example.com",
      signin: google({
        google: {
          clientId: "123-abc.apps.googleusercontent.com",
          clientSecret: secret,
        },
        sealingKey: env("ERRTRAQ_SIGNIN_SEALING_KEY"),
      }),
    });
    expect(
      tokenIssuerProblem({ tokenIssuer: tokenIssuer("literal"), issuers }),
    ).toMatch(/google.clientSecret must be a config reference/);
    expect(
      tokenIssuerProblem({
        tokenIssuer: tokenIssuer(variable("google_secret")),
        issuers,
      }),
    ).toBe(undefined);
  });
});

describe("sign-in with both providers", () => {
  const both = (rules: unknown[]) =>
    signin({
      google: {
        clientId: "123-abc.apps.googleusercontent.com",
        clientSecret: "g",
      },
      rules,
    });
  const ev = ["event:read"];

  it("takes rules of either provider and pins the provider where it is ambiguous", () => {
    const parsed = parse(
      both([
        { githubOrg: "acme", org: "acme", scopes: ev },
        { user: "octocat", org: "acme", scopes: ev },
        { domain: "example.com", org: "acme", scopes: ev },
        { provider: "github", email: "a@example.com", org: "acme", scopes: ev },
        { provider: "google", email: "b@example.com", org: "acme", scopes: ev },
      ]),
    );
    expect(parsed.rules.map((r) => r.provider)).toEqual([
      undefined,
      undefined,
      undefined,
      "github",
      "google",
    ]);
  });

  it("refuses an email rule that names no provider", () => {
    expect(() =>
      parse(both([{ email: "a@example.com", org: "acme", scopes: ev }])),
    ).toThrow(/provider is required with email/);
  });

  it("refuses a provider that is not configured and a matcher of the other provider", () => {
    expect(() =>
      parse(
        signin({
          rules: [
            {
              provider: "google",
              email: "a@example.com",
              org: "acme",
              scopes: ev,
            },
          ],
        }),
      ),
    ).toThrow(/provider is google, which is not configured/);
    expect(() =>
      parse(
        both([
          { provider: "google", githubOrg: "acme", org: "acme", scopes: ev },
        ]),
      ),
    ).toThrow(/githubOrg does not apply to Google/);
    expect(() =>
      parse(both([{ provider: "gitlab", user: "a", org: "acme", scopes: ev }])),
    ).toThrow(/provider must be/);
    // A provider-specific matcher without its provider stays refused.
    expect(() =>
      parse(
        signin({ rules: [{ domain: "example.com", org: "acme", scopes: ev }] }),
      ),
    ).toThrow(/does not apply to GitHub/);
  });

  it("keeps single-provider rules as they were: no provider added, email optional", () => {
    expect(parse(signin()).rules[0]).toEqual({
      githubOrg: "acme",
      org: "acme",
      scopes: ev,
    });
    const g = parse(
      signin({
        github: undefined,
        google: {
          clientId: "123-abc.apps.googleusercontent.com",
          clientSecret: "g",
        },
        rules: [{ email: "a@example.com", org: "acme", scopes: ev }],
      }),
    );
    expect(g.rules[0]?.provider).toBeUndefined();
  });

  it("matches a pinned email rule against its provider only", () => {
    const rules = parse(
      both([
        { provider: "google", email: "a@example.com", org: "acme", scopes: ev },
      ]),
    ).rules;
    const who = (provider: "github" | "google") => ({
      provider,
      id: "1",
      email: "a@example.com",
      orgs: [],
      teams: [],
    });
    expect(resolveSignin(rules, who("google")).ok).toBe(true);
    expect(resolveSignin(rules, who("github")).ok).toBe(false);
  });

  it("needs both client secrets as references in a stack file", () => {
    const issuers = [
      {
        preset: "errtraq",
        issuer: "errtraq:prod",
        jwks: { keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B", kid: "k" }] },
      },
    ];
    const tokenIssuer = (github: unknown, googleSecret: unknown) => ({
      publicUrl: "https://tokens.example.com",
      signin: {
        ...both([{ githubOrg: "acme", org: "acme", scopes: ev }]),
        github: { clientId: "Iv1.abc", clientSecret: github },
        google: {
          clientId: "123-abc.apps.googleusercontent.com",
          clientSecret: googleSecret,
        },
        sealingKey: env("ERRTRAQ_SIGNIN_SEALING_KEY"),
      },
    });
    expect(
      tokenIssuerProblem({
        tokenIssuer: tokenIssuer(variable("gh"), variable("g")),
        issuers,
      }),
    ).toBe(undefined);
    expect(
      tokenIssuerProblem({
        tokenIssuer: tokenIssuer(variable("gh"), "literal"),
        issuers,
      }),
    ).toMatch(/google.clientSecret must be a config reference/);
    expect(
      tokenIssuerProblem({
        tokenIssuer: tokenIssuer("literal", variable("g")),
        issuers,
      }),
    ).toMatch(/github.clientSecret must be a config reference/);
  });
});
