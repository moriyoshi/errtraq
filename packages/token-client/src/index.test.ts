import { describe, expect, it } from "vitest";
import {
  type AssertionSigner,
  createClientAssertion,
  fetchErrtraqToken,
  type PrivateJwk,
  TokenRequestError,
  tokenSource,
} from "./index.js";

const URL_ = "https://tokens.example.com/token";

async function keyPair() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  return {
    privateJwk: { ...jwk, kid: "client-key" } as unknown as PrivateJwk,
    publicKey: pair.publicKey,
  };
}
const decode = (segment: string) =>
  JSON.parse(atob(segment.replaceAll("-", "+").replaceAll("_", "/"))) as Record<
    string,
    unknown
  >;

/** A fake issuer endpoint: records the posted forms and answers from a queue. */
function fakeIssuer(
  answers: (call: number, form: URLSearchParams) => Response,
) {
  const forms: URLSearchParams[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    // As workerd: redirect "error" is a TypeError there (seen on a real account, 2026-12-01).
    if (
      init.redirect !== undefined &&
      init.redirect !== "follow" &&
      init.redirect !== "manual"
    )
      throw new TypeError(`Invalid redirect value ${init.redirect}`);
    const form = new URLSearchParams(String(init.body));
    forms.push(form);
    requests.push({ url, init });
    return answers(forms.length, form);
  }) as typeof fetch;
  return { fetch: fetchFn, forms, requests };
}
const tokenResponse = (token: string, expiresIn = 100, scope = "event:write") =>
  Response.json({
    access_token: token,
    token_type: "Bearer",
    expires_in: expiresIn,
    scope,
  });

describe("createClientAssertion", () => {
  it("signs a 60 second ES256 assertion for the token endpoint", async () => {
    const { privateJwk, publicKey } = await keyPair();
    const jwt = await createClientAssertion({
      privateJwk,
      tokenUrl: URL_,
      clientId: "release-bot",
      now: () => 1_700_000_000_000,
    });
    const [h, p, s] = jwt.split(".") as [string, string, string];
    expect(decode(h)).toEqual({ alg: "ES256", typ: "JWT", kid: "client-key" });
    const claims = decode(p);
    expect(claims).toMatchObject({
      iss: "release-bot",
      sub: "release-bot",
      aud: URL_,
      iat: 1_700_000_000,
      exp: 1_700_000_060,
    });
    expect(typeof claims.jti).toBe("string");
    const signature = Uint8Array.from(
      atob(s.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.charCodeAt(0),
    );
    expect(signature).toHaveLength(64);
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        signature,
        new TextEncoder().encode(`${h}.${p}`),
      ),
    ).toBe(true);
  });
  it("uses a fresh jti every time, and signs through a supplied signer", async () => {
    const { privateJwk } = await keyPair();
    const a = await createClientAssertion({
      privateJwk,
      tokenUrl: URL_,
      clientId: "c",
    });
    const b = await createClientAssertion({
      privateJwk,
      tokenUrl: URL_,
      clientId: "c",
    });
    expect(decode(a.split(".")[1] as string).jti).not.toBe(
      decode(b.split(".")[1] as string).jti,
    );
    let seen = "";
    const signer: AssertionSigner = {
      kid: "kms-1",
      alg: "ES256",
      async sign(input) {
        seen = new TextDecoder().decode(input);
        return new Uint8Array(64);
      },
    };
    const jwt = await createClientAssertion({
      signer,
      tokenUrl: URL_,
      clientId: "c",
    });
    expect(seen).toBe(jwt.split(".").slice(0, 2).join("."));
    expect(decode(jwt.split(".")[0] as string).kid).toBe("kms-1");
    await expect(
      createClientAssertion({
        signer: { alg: "ES256", sign: async () => new Uint8Array(70) },
        tokenUrl: URL_,
        clientId: "c",
      }),
    ).rejects.toThrow(/64-byte/);
  });
  it("rejects a key that is not an ES256 private JWK", async () => {
    const { privateJwk } = await keyPair();
    await expect(
      createClientAssertion({
        privateJwk: { ...privateJwk, d: "" },
        tokenUrl: URL_,
        clientId: "c",
      }),
    ).rejects.toThrow(/private JWK/);
  });
});

describe("fetchErrtraqToken", () => {
  it("posts the client_credentials form and reads the token", async () => {
    const { privateJwk } = await keyPair();
    const issuer = fakeIssuer(() =>
      tokenResponse("tok", 3600, "event:read event:write"),
    );
    const issued = await fetchErrtraqToken({
      privateJwk,
      tokenUrl: URL_,
      clientId: "release-bot",
      scope: ["event:read", "event:write"],
      fetch: issuer.fetch,
      now: () => 1_000_000,
    });
    expect(issued).toEqual({
      accessToken: "tok",
      expiresIn: 3600,
      expiresAt: 1_000_000 + 3_600_000,
      scope: ["event:read", "event:write"],
    });
    const form = issuer.forms[0] as URLSearchParams;
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("client_assertion_type")).toBe(
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    );
    expect(form.get("client_id")).toBe("release-bot");
    expect(form.get("scope")).toBe("event:read event:write");
    expect(issuer.requests[0]?.init.method).toBe("POST");
    expect(issuer.requests[0]?.init.redirect).toBe("manual");
  });
  it("refuses a redirecting issuer without following it", async () => {
    const { privateJwk } = await keyPair();
    const issuer = fakeIssuer(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/token" },
        }),
    );
    const error = await fetchErrtraqToken({
      privateJwk,
      tokenUrl: URL_,
      clientId: "c",
      fetch: issuer.fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TokenRequestError);
    expect(error).toMatchObject({ status: 302 });
    expect(issuer.requests.map((r) => r.url)).toEqual([URL_]);
  });
  it("omits scope when none is asked for", async () => {
    const { privateJwk } = await keyPair();
    const issuer = fakeIssuer(() => tokenResponse("t"));
    await fetchErrtraqToken({
      privateJwk,
      tokenUrl: URL_,
      clientId: "c",
      fetch: issuer.fetch,
    });
    expect(issuer.forms[0]?.has("scope")).toBe(false);
  });
  it("turns an OAuth error into a TokenRequestError that never carries the assertion", async () => {
    const { privateJwk } = await keyPair();
    const issuer = fakeIssuer(() =>
      Response.json(
        { error: "invalid_scope", error_description: "nope" },
        { status: 400 },
      ),
    );
    const error = await fetchErrtraqToken({
      privateJwk,
      tokenUrl: URL_,
      clientId: "c",
      fetch: issuer.fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TokenRequestError);
    expect(error).toMatchObject({ status: 400, code: "invalid_scope" });
    expect((error as Error).message).toContain("invalid_scope");
    expect((error as Error).message).not.toContain(
      issuer.forms[0]?.get("client_assertion") as string,
    );
  });
  it("rejects answers that are not bearer tokens", async () => {
    const { privateJwk } = await keyPair();
    for (const answer of [
      Response.json({ access_token: "t", token_type: "mac", expires_in: 5 }),
      Response.json({ access_token: "", token_type: "Bearer", expires_in: 5 }),
      Response.json({ access_token: "t", token_type: "Bearer" }),
      new Response("<html>", { status: 502 }),
    ]) {
      const issuer = fakeIssuer(() => answer);
      await expect(
        fetchErrtraqToken({
          privateJwk,
          tokenUrl: URL_,
          clientId: "c",
          fetch: issuer.fetch,
        }),
      ).rejects.toBeInstanceOf(TokenRequestError);
    }
  });
  it("refuses a token URL that is not HTTPS (loopback excepted)", async () => {
    const { privateJwk } = await keyPair();
    const issuer = fakeIssuer(() => tokenResponse("t"));
    for (const tokenUrl of [
      "http://tokens.example.com/token",
      "ftp://x/y",
      "nope",
    ])
      await expect(
        fetchErrtraqToken({
          privateJwk,
          tokenUrl,
          clientId: "c",
          fetch: issuer.fetch,
        }),
      ).rejects.toThrow(TypeError);
    await expect(
      fetchErrtraqToken({
        privateJwk,
        tokenUrl: "http://127.0.0.1:8788/token",
        clientId: "c",
        fetch: issuer.fetch,
      }),
    ).resolves.toMatchObject({ accessToken: "t" });
  });
});

describe("tokenSource", () => {
  const setup = async (answers: (n: number) => Response) => {
    const { privateJwk } = await keyPair();
    let clock = 0;
    const issuer = fakeIssuer((n) => answers(n));
    const get = tokenSource({
      privateJwk,
      tokenUrl: URL_,
      clientId: "c",
      fetch: issuer.fetch,
      now: () => clock,
    });
    return {
      get,
      issuer,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  };
  it("caches the token and refreshes at 80 percent of its lifetime", async () => {
    const t = await setup((n) => tokenResponse(`tok${n}`, 100));
    expect(await t.get()).toBe("tok1");
    t.advance(79_000);
    expect(await t.get()).toBe("tok1");
    expect(t.issuer.forms).toHaveLength(1);
    t.advance(1_000);
    expect(await t.get()).toBe("tok2");
    expect(t.issuer.forms).toHaveLength(2);
  });
  it("shares one in-flight fetch between concurrent callers", async () => {
    const t = await setup((n) => tokenResponse(`tok${n}`));
    expect(await Promise.all([t.get(), t.get(), t.get()])).toEqual([
      "tok1",
      "tok1",
      "tok1",
    ]);
    expect(t.issuer.forms).toHaveLength(1);
  });
  it("keeps serving the cached token while it still works if a refresh fails, then throws once it is expired", async () => {
    const t = await setup((n) =>
      n === 1
        ? tokenResponse("tok1", 100)
        : new Response("down", { status: 503 }),
    );
    expect(await t.get()).toBe("tok1");
    t.advance(85_000);
    expect(await t.get()).toBe("tok1");
    t.advance(20_000);
    await expect(t.get()).rejects.toBeInstanceOf(TokenRequestError);
  });
  it("does not cache a failure: the next call asks again", async () => {
    const t = await setup((n) =>
      n === 1 ? new Response("down", { status: 503 }) : tokenResponse("tok2"),
    );
    await expect(t.get()).rejects.toBeInstanceOf(TokenRequestError);
    expect(await t.get()).toBe("tok2");
  });
  it("validates the refresh fraction", async () => {
    const { privateJwk } = await keyPair();
    expect(() =>
      tokenSource({
        privateJwk,
        tokenUrl: URL_,
        clientId: "c",
        refreshFraction: 1,
      }),
    ).toThrow(RangeError);
  });
});

describe("fetchErrtraqToken with a client secret", () => {
  const SECRET = "k3JdQ9sT0xv7Yc2LmN8pRz4WbHf6AeUg1iOq5XtVyDs";
  it("sends HTTP Basic with form-encoded id and secret by default, and no assertion", async () => {
    const issuer = fakeIssuer(() => tokenResponse("tok"));
    const issued = await fetchErrtraqToken({
      tokenUrl: URL_,
      clientId: "my bot",
      clientSecret: `${SECRET}+/ &`,
      fetch: issuer.fetch,
    });
    expect(issued.accessToken).toBe("tok");
    const headers = issuer.requests[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${btoa(`my+bot:${encodeURIComponent(SECRET)}%2B%2F+%26`)}`,
    );
    expect(Object.fromEntries(issuer.forms[0] ?? [])).toEqual({
      grant_type: "client_credentials",
    });
  });
  it("can send the secret in the body, and never puts it in an error", async () => {
    const issuer = fakeIssuer(() =>
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );
    const error = await fetchErrtraqToken({
      tokenUrl: URL_,
      clientId: "bot",
      clientSecret: SECRET,
      secretIn: "body",
      fetch: issuer.fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TokenRequestError);
    expect(String(error)).not.toContain(SECRET);
    expect(issuer.forms[0]?.get("client_secret")).toBe(SECRET);
    expect(issuer.forms[0]?.get("client_id")).toBe("bot");
  });
  it("refuses an empty secret", async () => {
    await expect(
      fetchErrtraqToken({ tokenUrl: URL_, clientId: "bot", clientSecret: "" }),
    ).rejects.toThrow(TypeError);
  });
});
