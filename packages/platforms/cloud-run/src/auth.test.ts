import { GcpTokenVerificationError } from "@moriyoshi/errtraq-gcp-auth";
import { describe, expect, it, vi } from "vitest";
import {
  bearerToken,
  createGcpRuntimeAuth,
  createOidcVerifier,
  gcpHostBindings,
  SQL_LOGIN_SCOPE,
} from "./auth.js";

describe("bearerToken", () => {
  it("reads Headers and plain records, case-insensitively", () => {
    expect(bearerToken(new Headers({ Authorization: "Bearer a.b.c" }))).toBe(
      "a.b.c",
    );
    expect(bearerToken({ Authorization: "bearer a.b.c" })).toBe("a.b.c");
    expect(bearerToken({ authorization: "Basic xyz" })).toBeUndefined();
    expect(bearerToken({})).toBeUndefined();
  });
});
describe("OIDC verifier", () => {
  const headers = { authorization: "Bearer tok.en.sig" };
  it("passes audience and invoker email to the Google verifier", async () => {
    const verify = vi.fn(async () => ({}) as never);
    const ok = createOidcVerifier({
      audience: "aud",
      email: "push@p.iam.gserviceaccount.com",
      requireEmail: true,
      verify,
    });
    expect(await ok(headers)).toBe(true);
    expect(verify).toHaveBeenCalledWith("tok.en.sig", {
      audience: "aud",
      email: "push@p.iam.gserviceaccount.com",
    });
  });
  it("rejects a token that fails verification without logging it", async () => {
    const warn = vi.fn();
    const verify = vi.fn(async () => {
      throw new GcpTokenVerificationError("Unexpected ID token audience");
    });
    const result = await createOidcVerifier({
      audience: "aud",
      verify,
      logger: { warn },
    })(headers);
    expect(result).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("tok.en.sig");
  });
  it("logs only the bounded verified push token age and audience result", async () => {
    const debug = vi.fn();
    const verify = vi.fn(
      async () =>
        ({
          iat: Math.floor(Date.now() / 1000) - 123,
          sub: "secret-subject",
          email: "secret-email",
        }) as never,
    );
    const check = createOidcVerifier({
      audience: "aud",
      verify,
      logger: { warn: vi.fn(), debug },
      logPushTokenAge: true,
    });
    expect(await check(headers)).toBe(true);
    expect(debug).toHaveBeenCalledWith(
      'Pub/Sub push token verification {"ageSeconds":123,"audienceMatch":true};',
    );
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(
      /tok\.en\.sig|secret|authorization/i,
    );
    const rejected = createOidcVerifier({
      audience: "aud",
      verify: async () => {
        throw new GcpTokenVerificationError("Unexpected ID token audience");
      },
      logger: { warn: vi.fn(), debug },
      logPushTokenAge: true,
    });
    expect(await rejected(headers)).toBe(false);
    expect(debug).toHaveBeenCalledTimes(1);
  });
  it("fails closed on a missing token or binding", async () => {
    const verify = vi.fn();
    const call = (options: object, h: Record<string, string> = headers) =>
      createOidcVerifier({ audience: "aud", verify, ...options })(h);
    expect(await call({}, {})).toBe(false);
    expect(await call({ audience: undefined })).toBe(false);
    expect(await call({ requireEmail: true })).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });
  it("propagates non-verification failures (a network fault is a retry, not a 401)", async () => {
    const verify = vi.fn(async () => {
      throw new Error("jwks unreachable");
    });
    await expect(
      createOidcVerifier({ audience: "aud", verify })(headers),
    ).rejects.toThrow("jwks unreachable");
  });
});
describe("metadata-backed runtime auth", () => {
  const fetchFake = () => {
    const urls: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/email"))
        return new Response("fn@p.iam.gserviceaccount.com");
      return Response.json({ access_token: "ya29.x", expires_in: 3600 });
    }) as unknown as typeof fetch;
    return { urls, fetcher };
  };
  it("asks for cloud-platform by default and the Cloud SQL login scope for SQL", async () => {
    const { urls, fetcher } = fetchFake();
    const auth = createGcpRuntimeAuth(
      { GCE_METADATA_HOST: "metadata.test" },
      fetcher,
    );
    expect(await auth.accessToken()).toBe("ya29.x");
    expect(await auth.sqlAccessToken()).toBe("ya29.x");
    expect(await auth.serviceAccountEmail()).toBe(
      "fn@p.iam.gserviceaccount.com",
    );
    expect(urls.every((url) => url.startsWith("http://metadata.test/"))).toBe(
      true,
    );
    expect(
      urls.some((url) => url.includes(encodeURIComponent(SQL_LOGIN_SCOPE))),
    ).toBe(true);
  });
  it("wires token sources into exactly the adapters that declare them", async () => {
    const { fetcher } = fetchFake();
    const auth = createGcpRuntimeAuth({}, fetcher);
    const verifyPush = vi.fn(async () => true);
    const bindings = gcpHostBindings(auth, verifyPush);
    const at = (id: string) =>
      bindings({ path: id, id, kind: "store" }) as Record<string, unknown>;
    expect(Object.keys(at("store-firestore"))).toEqual(["accessToken"]);
    expect(Object.keys(at("kv-firestore"))).toEqual(["accessToken"]);
    expect(Object.keys(at("queue-pubsub")).sort()).toEqual([
      "accessToken",
      "verifyPush",
    ]);
    expect(Object.keys(at("postgres")).sort()).toEqual([
      "accessToken",
      "serviceAccountEmail",
    ]);
    expect(at("blob-gcs")).toEqual({});
    expect(await (at("postgres").accessToken as () => Promise<string>)()).toBe(
      "ya29.x",
    );
  });
  it("mints the archive catalog's ID token for the audience and the bucket access token from the metadata server, cached", async () => {
    const urls: string[] = [];
    const part = (value: object) =>
      btoa(JSON.stringify(value))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
    const jwt = `${part({ alg: "RS256" })}.${part({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return String(input).includes("/identity")
        ? new Response(jwt)
        : Response.json({ access_token: "ya29.bucket", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const auth = createGcpRuntimeAuth({}, fetcher);
    const selection = {
      path: "archive",
      id: "archive-iceberg-gcs",
      kind: "archive",
    };
    const bindings = gcpHostBindings(
      auth,
      vi.fn(async () => true),
    )(selection) as {
      googleIdToken: (audience: string) => Promise<string>;
      googleAccessToken: (scopes?: readonly string[]) => Promise<string>;
    };
    expect(Object.keys(bindings).sort()).toEqual([
      "googleAccessToken",
      "googleIdToken",
    ]);
    const audience = "https://catalog-abc-ew.a.run.app";
    expect(await bindings.googleIdToken(audience)).toBe(jwt);
    expect(await bindings.googleIdToken(audience)).toBe(jwt);
    expect(
      urls.filter((url) =>
        url.includes(`identity?audience=${encodeURIComponent(audience)}`),
      ),
    ).toHaveLength(1);
    expect(
      await bindings.googleAccessToken([
        "https://www.googleapis.com/auth/devstorage.read_write",
      ]),
    ).toBe("ya29.bucket");
    expect(urls.some((url) => url.includes("devstorage.read_write"))).toBe(
      true,
    );
  });
  it("delivers the platform's grant user list to the Postgres adapter, which declares no binding for it", () => {
    const auth = createGcpRuntimeAuth({}, fetchFake().fetcher);
    const verifyPush = vi.fn(async () => true);
    const selection = { path: "store", id: "postgres", kind: "store" };
    const withList = gcpHostBindings(auth, verifyPush, {
      ERRTRAQ_POSTGRES_GRANT_USERS: "a@p.iam,b@p.iam",
      ERRTRAQ_POSTGRES_GRANT_ROLES: "a@p.iam=api,b@p.iam=cron",
      ERRTRAQ_UNRELATED: "x",
    })(selection);
    expect(withList.ERRTRAQ_POSTGRES_GRANT_USERS).toBe("a@p.iam,b@p.iam");
    expect(withList.ERRTRAQ_POSTGRES_GRANT_ROLES).toBe(
      "a@p.iam=api,b@p.iam=cron",
    );
    expect(withList).not.toHaveProperty("ERRTRAQ_UNRELATED");
    // Functions other than bootstrap have no list; nothing is added for them or for other adapters.
    expect(gcpHostBindings(auth, verifyPush, {})(selection)).not.toHaveProperty(
      "ERRTRAQ_POSTGRES_GRANT_USERS",
    );
    expect(
      gcpHostBindings(auth, verifyPush, {
        ERRTRAQ_POSTGRES_GRANT_USERS: "a@p.iam",
      })({ path: "kv", id: "kv-firestore", kind: "kv" }),
    ).not.toHaveProperty("ERRTRAQ_POSTGRES_GRANT_USERS");
    expect(
      gcpHostBindings(auth, verifyPush, {
        ERRTRAQ_POSTGRES_GRANT_ROLES: "a@p.iam=api",
      })({ path: "kv", id: "kv-firestore", kind: "kv" }),
    ).not.toHaveProperty("ERRTRAQ_POSTGRES_GRANT_ROLES");
  });
  it("gives the MySQL adapter the same token source, identity and grant lists under its own names", async () => {
    const auth = createGcpRuntimeAuth({}, fetchFake().fetcher);
    const verifyPush = vi.fn(async () => true);
    const selection = { path: "store", id: "mysql", kind: "store" };
    const bindings = gcpHostBindings(auth, verifyPush, {
      ERRTRAQ_MYSQL_GRANT_USERS: "errtraq-api,errtraq-boot",
      ERRTRAQ_MYSQL_GRANT_ROLES: "errtraq-api=api,errtraq-boot=bootstrap",
      // Another engine's names and unrelated settings are not delivered to this adapter.
      ERRTRAQ_POSTGRES_GRANT_USERS: "a@p.iam",
      ERRTRAQ_UNRELATED: "x",
    })(selection);
    expect(Object.keys(bindings).sort()).toEqual([
      "ERRTRAQ_MYSQL_GRANT_ROLES",
      "ERRTRAQ_MYSQL_GRANT_USERS",
      "accessToken",
      "serviceAccountEmail",
    ]);
    expect(bindings.ERRTRAQ_MYSQL_GRANT_USERS).toBe("errtraq-api,errtraq-boot");
    expect(typeof bindings.accessToken).toBe("function");
    // Functions other than bootstrap have no list.
    expect(
      Object.keys(gcpHostBindings(auth, verifyPush, {})(selection)).sort(),
    ).toEqual(["accessToken", "serviceAccountEmail"]);
  });
});
