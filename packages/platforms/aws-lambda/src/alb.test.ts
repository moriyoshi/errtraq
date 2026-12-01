import { gzipSync } from "node:zlib";
import { bootstrapProject, type Logger } from "@moriyoshi/errtraq-core";
import { createUiHandler } from "@moriyoshi/errtraq-http";
import {
  createTestAuth,
  DeterministicIdGen,
  FakeClock,
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
  type TestAuth,
} from "@moriyoshi/errtraq-testing";
import { Hono } from "hono";
import { handle } from "hono/aws-lambda";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ALB_RESPONSE_LIMIT_BYTES,
  finalizeHttpResult,
  type HttpResult,
  isAlbEvent,
  uiFileLimitBytes,
} from "./alb.js";
import {
  type AlbKey,
  albPublicKeyPem,
  generateAlbKey,
  signAlbAssertion,
} from "./alb-fixtures.js";
import { albEvent, functionUrlEvent } from "./aws-event-fixtures.js";
import { createHandler, lambdaAuthSettings } from "./handler.js";

// The assertion of "Authenticate users using an Application Load Balancer" (header x-amzn-oidc-data),
// verified by the `aws-alb` proxy preset through the real handler. The IdP's claims and the load
// balancer ARN are placeholders.
const SIGNER =
  "arn:aws:elasticloadbalancing:us-east-2:123456789012:loadbalancer/app/errtraq/50dc6c495c0c9188";
const KEY_URL = "https://public-keys.auth.elb.us-east-2.amazonaws.com/ec-1";
const NOW = Date.parse("2025-01-01T00:00:00.000Z") / 1000;
const ISSUER = "https://idp.example.com";
const claims = (extra: Record<string, unknown> = {}) => ({
  sub: "user-1",
  email: "a@example.com",
  email_verified: true,
  exp: NOW + 60,
  iss: ISSUER,
  ...extra,
});
const silent = (): Logger => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});
let key: AlbKey;
let ta: TestAuth;
beforeAll(async () => {
  key = await generateAlbKey("ec-1");
  ta = await createTestAuth({ now: NOW });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A stubbed key endpoint: the PEM per `kid` URL, counting requests. */
function stubKeyEndpoint(pem: string) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    const target = String(url instanceof Request ? url.url : url);
    calls.push(target);
    return target === KEY_URL
      ? new Response(pem, { status: 200 })
      : new Response("not found", { status: 404 });
  });
  return calls;
}
/** The settings exactly as the module delivers them: the aws-alb preset with the load balancer as signer. */
const delivered = () =>
  lambdaAuthSettings(
    JSON.stringify({
      proxy: {
        kind: "signed",
        preset: "aws-alb",
        signer: SIGNER,
        grants: [
          {
            claim: "email",
            value: "a@example.com",
            org: "org",
            scopes: ["event:read"],
          },
        ],
      },
      issuers: ta.settings.issuers,
    }),
  );
async function api() {
  const store = new MemoryActiveStore();
  const clock = new FakeClock("2025-01-01T00:00:00.000Z");
  await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const logger = silent();
  const handler = createHandler({
    roles: ["api"],
    http: ["api"],
    auth: delivered(),
    clock,
    logger,
    adapters: { store, blob: new MemoryBlobStore() },
  });
  return { handler, logger };
}
const whoami = (
  event: unknown,
  handler: (event: unknown) => Promise<unknown>,
) => handler(event) as Promise<HttpResult>;
const header = { signer: SIGNER, iss: ISSUER, client: "client-id" };

describe("ALB events through the handler: the signed assertion", () => {
  for (const multiValue of [false, true]) {
    it(`accepts a valid x-amzn-oidc-data assertion (${multiValue ? "multi-value" : "single-value"} headers)`, async () => {
      const { handler } = await api();
      const calls = stubKeyEndpoint(await albPublicKeyPem(key));
      const token = await signAlbAssertion(key, claims(), header);
      const result = await whoami(
        albEvent({
          method: "GET",
          path: "/api/0/",
          multiValue,
          headers: { "x-amzn-oidc-data": token },
        }),
        handler,
      );
      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body ?? "{}") as {
        auth: { scopes: string[] };
      };
      expect(body.auth.scopes).toEqual(["event:read"]);
      // The key is fetched by kid from the regional endpoint once, then cached.
      await whoami(
        albEvent({
          method: "GET",
          path: "/api/0/",
          multiValue,
          headers: { "x-amzn-oidc-data": token },
        }),
        handler,
      );
      expect(calls).toEqual([KEY_URL]);
      // The response uses the header shape of the request.
      expect("multiValueHeaders" in result).toBe(multiValue);
      expect("headers" in result).toBe(!multiValue);
    });
  }
  it("falls through to a Bearer JWT when the request has no assertion header", async () => {
    const { handler } = await api();
    stubKeyEndpoint(await albPublicKeyPem(key));
    const ok = await whoami(
      albEvent({
        method: "GET",
        path: "/api/0/",
        multiValue: true,
        headers: {
          authorization: `Bearer ${await ta.mint("org", ["event:read"], { now: NOW })}`,
        },
      }),
      handler,
    );
    expect(ok.statusCode).toBe(200);
    const none = await whoami(
      albEvent({ method: "GET", path: "/api/0/", multiValue: true }),
      handler,
    );
    expect(none.statusCode).toBe(401);
  });
  it("treats a bad assertion as final even with a valid Bearer JWT beside it", async () => {
    const { handler } = await api();
    stubKeyEndpoint(await albPublicKeyPem(key));
    const bearer = `Bearer ${await ta.mint("org", ["event:read"], { now: NOW })}`;
    const bad = {
      forged: await signAlbAssertion(key, claims(), header, { tamper: true }),
      expired: await signAlbAssertion(key, claims({ exp: NOW - 600 }), header),
      "other signer": await signAlbAssertion(key, claims(), {
        ...header,
        signer: SIGNER.replace("errtraq", "other"),
      }),
    };
    // A genuine assertion for a user without a grant is refused too (403), never retried as a Bearer JWT.
    const ungranted = await signAlbAssertion(
      key,
      claims({ email: "b@example.com" }),
      header,
    );
    expect(
      (
        await whoami(
          albEvent({
            method: "GET",
            path: "/api/0/",
            multiValue: true,
            headers: { "x-amzn-oidc-data": ungranted, authorization: bearer },
          }),
          handler,
        )
      ).statusCode,
    ).toBe(403);
    for (const [name, token] of Object.entries(bad)) {
      const result = await whoami(
        albEvent({
          method: "GET",
          path: "/api/0/",
          multiValue: true,
          headers: { "x-amzn-oidc-data": token, authorization: bearer },
        }),
        handler,
      );
      expect(result.statusCode, name).toBe(401);
    }
  });
  it("does not trust the unsigned identity headers the load balancer also sends", async () => {
    const { handler } = await api();
    stubKeyEndpoint(await albPublicKeyPem(key));
    const result = await whoami(
      albEvent({
        method: "GET",
        path: "/api/0/",
        multiValue: true,
        headers: {
          "x-amzn-oidc-identity": "user-1",
          "x-amzn-oidc-accesstoken": "opaque",
        },
      }),
      handler,
    );
    expect(result.statusCode).toBe(401);
  });
});

describe("the assertion is the load balancer's: a function URL does not accept it", () => {
  const urlEvent = (headers: Record<string, string>) =>
    functionUrlEvent({ method: "GET", rawPath: "/api/0/", headers });
  it("ignores a genuine assertion replayed to the function URL, with and without a Bearer JWT", async () => {
    const { handler } = await api();
    const calls = stubKeyEndpoint(await albPublicKeyPem(key));
    const token = await signAlbAssertion(key, claims(), header);
    // The same token that an ALB event accepts.
    expect(
      (
        await whoami(
          albEvent({
            method: "GET",
            path: "/api/0/",
            multiValue: true,
            headers: { "x-amzn-oidc-data": token },
          }),
          handler,
        )
      ).statusCode,
    ).toBe(200);
    calls.length = 0;
    expect(
      (await whoami(urlEvent({ "x-amzn-oidc-data": token }), handler))
        .statusCode,
    ).toBe(401);
    // The header is not even looked at: no key fetch.
    expect(calls).toEqual([]);
    // A JWT client keeps working, whether or not it also carries the (ignored) header, and the
    // principal is the JWT's, not the assertion's.
    const bearer = `Bearer ${await ta.mint("org", ["event:read"], { now: NOW })}`;
    for (const extra of [
      {} as Record<string, string>,
      { "x-amzn-oidc-data": token },
      { "x-amzn-oidc-data": "garbage" },
    ]) {
      const result = await whoami(
        urlEvent({ authorization: bearer, ...extra }),
        handler,
      );
      expect(result.statusCode).toBe(200);
    }
  });
  it("cannot be turned on by a client: no header, query or body field makes a function URL event trusted", async () => {
    const { handler } = await api();
    stubKeyEndpoint(await albPublicKeyPem(key));
    const token = await signAlbAssertion(key, claims(), header);
    for (const spoof of [
      { "x-amzn-elb": "1", "x-elb": "1", elb: "1" },
      { "x-forwarded-for": "10.0.0.1", "x-amzn-trace-id": "Self=elb" },
      { "x-errtraq-proxy-trusted": "1", "x-amzn-requestcontext-elb": "{}" },
    ] as Record<string, string>[]) {
      const result = await whoami(
        functionUrlEvent({
          method: "GET",
          rawPath: "/api/0/",
          rawQueryString: "requestContext.elb=1&elb=1",
          headers: { "x-amzn-oidc-data": token, ...spoof },
        }),
        handler,
      );
      expect(result.statusCode).toBe(401);
    }
  });
  it("trusts only requestContext.elb as the event's own property", () => {
    expect(
      isAlbEvent({ requestContext: { elb: { targetGroupArn: "x" } } }),
    ).toBe(true);
    expect(
      isAlbEvent({ requestContext: { http: {} }, headers: { elb: "1" } }),
    ).toBe(false);
    expect(isAlbEvent({ requestContext: Object.create({ elb: {} }) })).toBe(
      false,
    );
  });
  it("leaves another proxy kind alone: an unsigned source still runs on a function URL event", async () => {
    // Only the aws-alb preset is gated by the platform.
    const store = new MemoryActiveStore();
    const clock = new FakeClock("2025-01-01T00:00:00.000Z");
    await bootstrapProject({
      store,
      kv: new MemoryKV(clock),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "project",
    });
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      auth: lambdaAuthSettings(
        JSON.stringify({
          proxy: {
            kind: "unsigned",
            preset: "oauth2-proxy",
            trustUnsignedHeaders: true,
            secretHeader: "x-proxy-secret",
            secret: "s".repeat(32),
            grants: [
              { claim: "sub", value: "u", org: "org", scopes: ["event:read"] },
            ],
          },
          issuers: [],
        }),
      ),
      clock,
      logger: silent(),
      adapters: { store, blob: new MemoryBlobStore() },
    });
    const through = async (secret: string) =>
      (
        (await handler(
          functionUrlEvent({
            method: "GET",
            rawPath: "/api/0/",
            headers: { "x-forwarded-user": "u", "x-proxy-secret": secret },
          }),
        )) as HttpResult
      ).statusCode;
    expect(await through("s".repeat(32))).toBe(200);
    expect(await through("w".repeat(32))).toBe(401);
  });
});

describe("ALB events: what the Hono adapter does with the documented shapes", () => {
  const echo = new Hono({ strict: false });
  echo.all("/echo/*", async (c) =>
    c.json({
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      host: new URL(c.req.url).host,
      query: Object.fromEntries(
        [...new URL(c.req.url).searchParams.keys()].map((name) => [
          name,
          new URL(c.req.url).searchParams.getAll(name),
        ]),
      ),
      cookie: c.req.header("cookie") ?? null,
      body: Buffer.from(await c.req.arrayBuffer()).toString("base64"),
    }),
  );
  echo.get("/cookies", (c) => {
    c.header("set-cookie", "a=1; Path=/; HttpOnly", { append: true });
    c.header("set-cookie", "b=2; Path=/; Secure", { append: true });
    return c.text("ok");
  });
  const run = handle(echo);
  const call = (event: unknown) =>
    run(event as never, {} as never) as Promise<HttpResult>;
  it("decodes a base64 body and the percent-encoded query string, single and multi-value", async () => {
    const payload = Buffer.from([0, 1, 2, 250, 251]);
    for (const multiValue of [false, true]) {
      const result = await call(
        albEvent({
          method: "POST",
          path: "/echo/x",
          query: { q: ["a%20b", "c"], plain: ["1"] },
          headers: { cookie: ["s=1", "t=2"] },
          body: payload.toString("base64"),
          isBase64Encoded: true,
          multiValue,
        }),
      );
      const body = JSON.parse(result.body ?? "{}") as {
        method: string;
        host: string;
        query: Record<string, string[]>;
        cookie: string;
        body: string;
      };
      expect(body.method).toBe("POST");
      expect(body.host).toBe("errtraq.example.com");
      expect(Buffer.from(body.body, "base64")).toEqual(payload);
      expect(body.query.plain).toEqual(["1"]);
      // Single-value mode keeps the last value of a repeated name.
      expect(body.query.q).toEqual(multiValue ? ["a b", "c"] : ["c"]);
      expect(body.cookie).toBe(multiValue ? "s=1; t=2" : "t=2");
    }
  });
  it("returns every Set-Cookie value in multi-value mode and the first one otherwise", async () => {
    const multi = await call(
      albEvent({ method: "GET", path: "/cookies", multiValue: true }),
    );
    expect(multi.multiValueHeaders?.["set-cookie"]).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Path=/; Secure",
    ]);
    const single = await call(
      albEvent({ method: "GET", path: "/cookies", multiValue: false }),
    );
    // Single-value mode cannot carry two cookies: the reason errtraq's target group turns multi-value on.
    expect(single.headers?.["set-cookie"]).toBe("a=1; Path=/; HttpOnly");
  });
  it("recognises a load balancer event by its request context", () => {
    expect(isAlbEvent(albEvent({ method: "GET", path: "/" }))).toBe(true);
    expect(isAlbEvent(functionUrlEvent({ method: "GET", rawPath: "/" }))).toBe(
      false,
    );
    expect(isAlbEvent(undefined)).toBe(false);
    expect(isAlbEvent({ requestContext: null })).toBe(false);
  });
});

describe("ALB events: the ingest path still works for a body-carrying request", () => {
  it("accepts a base64 gzip envelope in an ALB event", async () => {
    const store = new MemoryActiveStore();
    const clock = new FakeClock("2025-01-01T00:00:00.000Z");
    const boot = await bootstrapProject({
      store,
      kv: new MemoryKV(clock),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "project",
    });
    const sent: unknown[] = [];
    const memory = new MemoryQueue();
    const handler = createHandler({
      roles: ["ingest"],
      http: ["ingest"],
      clock,
      logger: silent(),
      adapters: {
        store,
        blob: new MemoryBlobStore(),
        kv: new MemoryKV(clock),
        queue: {
          ...memory,
          producer: {
            send: async (_topic, messages) => {
              sent.push(...messages);
            },
          },
        },
      },
    });
    const id = "0123456789abcdef0123456789abcdef";
    const envelope = `${JSON.stringify({ event_id: id })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: id, message: "via alb" })}\n`;
    const result = await whoami(
      albEvent({
        method: "POST",
        path: `/api/${boot.project.id}/envelope/`,
        query: { sentry_key: [boot.key.publicKey], sentry_version: ["7"] },
        headers: {
          "content-type": "application/x-sentry-envelope",
          "content-encoding": "gzip",
        },
        body: Buffer.from(gzipSync(envelope)).toString("base64"),
        isBase64Encoded: true,
        multiValue: true,
      }),
      handler,
    );
    expect(result.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
  });
});

describe("the response-size guard and the UI marker", () => {
  const uiWith = (size: number) =>
    createUiHandler({
      read: async (path, encoding) =>
        path === "index.html" && !encoding
          ? { body: new Uint8Array(size).fill(65), size }
          : undefined,
    });
  async function serve(event: unknown, size: number) {
    const logger = silent();
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: { store: new MemoryActiveStore(), blob: new MemoryBlobStore() },
      ui: uiWith(size),
      logger,
    });
    // The generated entry applies finalizeHttpResult after the handler; applying it again is idempotent.
    const result = finalizeHttpResult(
      (await handler(event)) as HttpResult,
      event,
      logger,
    );
    return { result, logger };
  }
  const html = { accept: "text/html" };
  it("passes a UI file that fits the 1 MB envelope after base64, in either header shape", async () => {
    const size = uiFileLimitBytes({ alb: {} });
    for (const multiValue of [false, true]) {
      const { result, logger } = await serve(
        albEvent({ method: "GET", path: "/", headers: html, multiValue }),
        size,
      );
      expect(result.statusCode).toBe(200);
      expect(result.isBase64Encoded).toBe(true);
      expect(Buffer.from(result.body ?? "", "base64")).toHaveLength(size);
      expect(
        new TextEncoder().encode(JSON.stringify(result)).byteLength,
      ).toBeLessThanOrEqual(ALB_RESPONSE_LIMIT_BYTES);
      // The internal marker never reaches the load balancer.
      expect(JSON.stringify(result)).not.toContain("x-errtraq-internal-ui");
      expect(logger.error).not.toHaveBeenCalled();
    }
  });
  it("turns a response over the limit into a logged 502 with a JSON body", async () => {
    for (const multiValue of [false, true]) {
      const { result, logger } = await serve(
        albEvent({ method: "GET", path: "/", headers: html, multiValue }),
        800_000,
      );
      expect(result.statusCode).toBe(502);
      expect(result.statusDescription).toBe("502 Bad Gateway");
      expect(result.isBase64Encoded).toBe(false);
      const contentType = multiValue
        ? result.multiValueHeaders?.["content-type"]
        : result.headers?.["content-type"];
      expect(contentType).toEqual(
        multiValue ? ["application/json"] : "application/json",
      );
      expect(JSON.parse(result.body ?? "{}")).toMatchObject({
        error: "response_too_large",
        limit: ALB_RESPONSE_LIMIT_BYTES,
      });
      expect(logger.error).toHaveBeenCalledWith(
        "Response exceeds the load balancer limit",
        expect.objectContaining({ method: "GET", path: "/", status: 200 }),
      );
    }
  });
  it("counts the JSON-escaped size, not the body length", () => {
    // 200,000 control characters are 200 KB as text but 1.2 MB once JSON-escaped.
    const logger = silent();
    const result = finalizeHttpResult(
      {
        statusCode: 200,
        body: "\u0000".repeat(200_000),
        isBase64Encoded: false,
        headers: {},
      },
      albEvent({ method: "GET", path: "/api/0/big" }),
      logger,
    );
    expect(result.statusCode).toBe(502);
  });
  it("leaves function URL behaviour unchanged: no guard, base64 UI, marker removed", async () => {
    // The same 800 KB file is fine for a function URL (6 MB envelope).
    const { result, logger } = await serve(
      functionUrlEvent({ method: "GET", rawPath: "/", headers: html }),
      800_000,
    );
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(true);
    expect(result.headers).not.toHaveProperty("x-errtraq-internal-ui");
    expect(Buffer.from(result.body ?? "", "base64")).toHaveLength(800_000);
    expect(logger.error).not.toHaveBeenCalled();
    // And a small ALB response is returned as is.
    const small = { statusCode: 200, body: "{}", headers: {} };
    expect(
      finalizeHttpResult(
        small,
        albEvent({ method: "GET", path: "/" }),
        silent(),
      ),
    ).toBe(small);
  });
  it("sizes the UI file limit so a file fits the envelope after base64", () => {
    const limit = uiFileLimitBytes({ alb: {} });
    expect(limit).toBeLessThan(ALB_RESPONSE_LIMIT_BYTES);
    expect(Math.ceil(limit / 3) * 4).toBeLessThan(
      ALB_RESPONSE_LIMIT_BYTES - 8_000,
    );
    expect(uiFileLimitBytes({})).toBe(4_000_000);
    // packages/cli/src/build.test.ts spells the same number (tests may not import a platform).
    expect(limit).toBe(737_712);
  });
});
