import { describe, expect, it } from "vitest";
import {
  generateAlbKey,
  signAlbAssertion,
} from "../../../packages/platforms/aws-lambda/src/alb-fixtures.ts";
import {
  albEvent,
  functionUrlEvent,
} from "../../../packages/platforms/aws-lambda/src/aws-event-fixtures.ts";
import { handler } from "./lambda/index.mjs";
import { scan } from "./lambda/patterns.mjs";
import { deriveAssertion, redactEvent, safeKey } from "./lambda/redact.mjs";

// Everything below is invented: the account id is the documentation placeholder and the hosts are example.com.
const SIGNER =
  "arn:aws:elasticloadbalancing:us-east-2:123456789012:loadbalancer/app/errtraq/50dc6c495c0c9188";
const TARGET_GROUP =
  "arn:aws:elasticloadbalancing:us-east-2:123456789012:targetgroup/capture-target/6d0ecf831eec9f09";
const NOW = 1_735_689_600;
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const jwt = (header, payload) =>
  `${b64({ alg: "ES256", typ: "JWT", kid: "11111111-2222-3333-4444-555555555555", signer: SIGNER, iss: "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_Pool", client: "client-id-1", exp: NOW + 60, ...header })}.${b64({ sub: "user-sub-1", email: "alice@example.com", email_verified: "true", username: "alice", exp: NOW + 60, iss: "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_Pool", ...payload })}.${"S".repeat(86)}`;
const assertion = jwt({}, {});
const COOKIE_SECRET = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA";

const hostile = () => ({
  requestContext: { elb: { targetGroupArn: TARGET_GROUP } },
  httpMethod: "GET",
  path: "/__capture/probe",
  queryStringParameters: {
    probe: "a%20b",
    probeJwt: assertion,
    code: "authcode-123456",
    "alice@example.com": "x",
  },
  multiValueQueryStringParameters: {
    probe: ["a%20b", "c"],
    token: [`Bearer ${assertion}`],
  },
  headers: {
    host: "errtraq.internal.example.org",
    "x-forwarded-for": "198.51.100.77, 2001:db8::1",
    "x-forwarded-proto": "https",
    "x-forwarded-port": "443",
    "x-amzn-trace-id": "Root=1-67748b00-0123456789abcdef01234567",
    "user-agent": "Mozilla/5.0 (Macintosh) alice@example.com",
    cookie: `AWSELBAuthSessionCookie-0=${COOKIE_SECRET}; AWSELBAuthSessionCookie-1=${COOKIE_SECRET}2; other=${assertion}`,
    authorization: `Bearer ${assertion}`,
    "x-amzn-oidc-data": assertion,
    "x-amzn-oidc-accesstoken": jwt({}, { token_use: "access" }),
    "x-amzn-oidc-identity": "user-sub-1",
    "x-probe-note": "hello world",
    "x-leak": "123456789012 arn:aws:iam::123456789012:role/x 10.0.0.12",
    "x-amzn-requestcontext": "ip=10.1.2.3",
    "content-type": "application/json",
    accept: "text/html,application/xhtml+xml",
  },
  multiValueHeaders: {
    host: ["errtraq.internal.example.org"],
    cookie: [
      `AWSELBAuthSessionCookie-0=${COOKIE_SECRET}`,
      `AWSELBAuthSessionCookie-1=${COOKIE_SECRET}2`,
    ],
    "X-Amzn-Oidc-Data": [assertion],
    "x-forwarded-for": ["198.51.100.77"],
    "x-probe-note": ["hello"],
    "x-other": ["fe80::1", "bob@example.com"],
  },
  body: "email=alice%40example.com&password=hunter2",
  isBase64Encoded: false,
  somethingNew: {
    account: "123456789012",
    list: ["alice@example.com", 7, true, null],
  },
});

describe("redactEvent", () => {
  const result = redactEvent(hostile(), { expectedSigner: SIGNER, now: NOW });
  const text = JSON.stringify(result);

  it("leaves nothing for the deny rules, whatever the input", () => {
    expect(scan(text)).toEqual([]);
    for (const secret of [
      assertion,
      COOKIE_SECRET,
      "alice",
      "example.org",
      "198.51.100.77",
      "2001:db8",
      "10.0.0.12",
      "10.1.2.3",
      "hunter2",
      "user-sub-1",
      "us-east-2",
      "50dc6c495c0c9188",
      "6d0ecf831eec9f09",
      "Pool",
      "Mozilla",
      "client-id-1",
      "11111111-2222",
      "67748b00",
      "authcode",
      "hello",
    ])
      expect(text, secret).not.toContain(secret);
    expect(text).not.toContain("eyJ");
    expect(text).not.toContain("123456789012 ");
  });
  it("keeps key names as received, in order, with array shapes", () => {
    const r = result.redacted;
    expect(Object.keys(r)).toEqual(Object.keys(hostile()));
    expect(Object.keys(r.headers)).toContain("x-amzn-oidc-data");
    expect(Object.keys(r.multiValueHeaders)).toContain("X-Amzn-Oidc-Data");
    expect(r.multiValueHeaders["x-forwarded-for"]).toEqual(["203.0.113.10"]);
    expect(r.multiValueHeaders.cookie).toEqual([
      "AWSELBAuthSessionCookie-0=<redacted:30>",
      "AWSELBAuthSessionCookie-1=<redacted:31>",
    ]);
    expect(r.headers.cookie).toMatch(
      /^AWSELBAuthSessionCookie-0=<redacted:30>; AWSELBAuthSessionCookie-1=<redacted:31>; other=<redacted:\d+>$/,
    );
    expect(r.requestContext.elb.targetGroupArn).toBe(
      "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/example/0000000000000000",
    );
  });
  it("keeps only what the plan allows", () => {
    const h = result.redacted.headers;
    expect(h.host).toBe("example.com");
    expect(h["x-forwarded-for"]).toBe("203.0.113.10");
    expect(h["x-amzn-trace-id"]).toBe(
      "Root=1-00000000-000000000000000000000000",
    );
    expect(h["user-agent"]).toBe("example-agent");
    expect(h["x-forwarded-proto"]).toBe("https");
    expect(h["x-forwarded-port"]).toBe("443");
    expect(h["content-type"]).toBe("application/json");
    expect(h.accept).toBe("text/html,application/xhtml+xml");
    // Unknown headers and the Authorization header keep a length only; the assertion keeps a marker.
    expect(h.authorization).toMatch(/^<redacted:\d+>$/);
    expect(h["x-leak"]).toMatch(/^<redacted:\d+>$/);
    expect(h["x-amzn-oidc-data"]).toMatch(/^<derived:\d+>$/);
    expect(result.redacted.body).toBe(`<redacted:${hostile().body.length}>`);
    expect(result.redacted.path).toBe("/__capture/probe");
    expect(result.redacted.httpMethod).toBe("GET");
  });
  it("keeps a clean probe input as received and drops a probe input that is not clean", () => {
    const q = result.redacted.queryStringParameters;
    expect(q.probe).toBe("a%20b");
    expect(q.probeJwt).toMatch(/^<redacted:\d+>$/);
    expect(q.code).toMatch(/^<redacted:\d+>$/);
    expect(Object.keys(q)).toContain("<key:17>");
    expect(result.redacted.multiValueQueryStringParameters.probe).toEqual([
      "a%20b",
      "c",
    ]);
    expect(result.redacted.multiValueQueryStringParameters.token).toEqual([
      expect.stringMatching(/^<redacted:\d+>$/),
    ]);
  });
  it("denies an unknown field by default but keeps its key and the array shape", () => {
    expect(result.redacted.somethingNew).toEqual({
      account: "<redacted:12>",
      list: [
        "<redacted:17>",
        "<redacted:number>",
        "<redacted:boolean>",
        "<redacted:null>",
      ],
    });
  });
  it("derives facts from the assertion without copying any of it", () => {
    const a = result.derived.assertion;
    expect(a).toMatchObject({
      present: true,
      headerKey: "x-amzn-oidc-data",
      segments: 3,
      signatureLength: 86,
      header: {
        alg: "ES256",
        typ: "JWT",
        kid: "<kid:36>",
        signerMatchesLoadBalancerArn: true,
        iss: "https-url",
        client: "string:11",
        exp: { present: true, integer: true, lifetimeSeconds: 60 },
      },
      payload: {
        exp: { present: true, integer: true, lifetimeSeconds: 60 },
        iat: { present: false },
        otherClaims: { sub: "string:10", email: "string:17" },
      },
    });
    expect(a.header.keys).toEqual([
      "alg",
      "typ",
      "kid",
      "signer",
      "iss",
      "client",
      "exp",
    ]);
    expect(result.derived.identity).toMatchObject({
      present: true,
      equalsPayloadSub: true,
    });
    expect(result.derived.accessToken).toMatchObject({ present: true });
  });
  it("reports a signer that is not the load balancer, and an absent or malformed assertion", () => {
    const other = redactEvent(hostile(), {
      expectedSigner: SIGNER.replace("errtraq", "other"),
      now: NOW,
    });
    expect(other.derived.assertion.header.signerMatchesLoadBalancerArn).toBe(
      false,
    );
    const unset = redactEvent(hostile(), { now: NOW });
    expect(
      unset.derived.assertion.header.signerMatchesLoadBalancerArn,
    ).toBeNull();
    expect(deriveAssertion(undefined, { now: NOW })).toEqual({
      present: false,
    });
    expect(
      deriveAssertion({ key: "x", value: "a.b" }, { now: NOW }),
    ).toMatchObject({ segments: 2, decodable: false });
    expect(
      deriveAssertion({ key: "x", value: "a.b.c" }, { now: NOW }),
    ).toMatchObject({ decodable: false });
  });
  it("replaces a target group ARN of an unexpected shape instead of passing it through", () => {
    const event = hostile();
    event.requestContext.elb.targetGroupArn = "arn:aws:s3:::secret-bucket";
    const out = JSON.stringify(redactEvent(event, { now: NOW }));
    expect(out).not.toContain("secret-bucket");
  });
  it("sanitises key names that look like data", () => {
    expect(safeKey("accept")).toBe("accept");
    expect(safeKey("alice@example.com")).toBe("<key:17>");
    expect(safeKey("cognito:username")).toBe("<key:16>");
    expect(safeKey("eyJhbGciOiJFUzI1NiJ9")).toBe("<key:20>");
    expect(safeKey("x".repeat(65))).toBe("<key:65>");
  });
  it("refuses a path that is not the operator's probe path", () => {
    const event = hostile();
    event.path = "/api/0/organizations/acme/";
    expect(redactEvent(event, { now: NOW }).redacted.path).toMatch(
      /^<redacted:\d+>$/,
    );
  });
  it("throws (fails closed) for what it cannot handle", () => {
    expect(() => redactEvent(null)).toThrow();
    expect(() => redactEvent([])).toThrow();
  });
});

describe("the capture function", () => {
  it("answers the redacted structure for a capture path, in the header shape of the event", async () => {
    const single = await handler({
      ...hostile(),
      multiValueHeaders: undefined,
    });
    expect(single.statusCode).toBe(200);
    expect(single.headers).toEqual({ "content-type": "application/json" });
    const multi = await handler(hostile());
    expect(multi.multiValueHeaders).toEqual({
      "content-type": ["application/json"],
    });
    expect(scan(multi.body)).toEqual([]);
    expect(JSON.parse(multi.body)).toHaveProperty(
      "derived.assertion.present",
      true,
    );
  });
  it("fails closed and logs the class only", async () => {
    const lines = [];
    const original = console.error;
    console.error = (line) => lines.push(String(line));
    try {
      const event = hostile();
      Object.defineProperty(event, "boom", {
        enumerable: true,
        get() {
          throw new Error(`secret ${assertion}`);
        },
      });
      const result = await handler(event);
      expect(result.statusCode).toBe(500);
      expect(result.body).toBe('{"error":"redaction_failed"}');
    } finally {
      console.error = original;
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      message: "capture failed",
      class: "Error",
    });
    expect(lines[0]).not.toContain("secret");
  });
  it("serves the size probe with exactly the bytes asked for, and bounds it", async () => {
    const ok = await handler({
      path: "/__capture/size",
      queryStringParameters: { bytes: "1234" },
      multiValueHeaders: {},
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toHaveLength(1234);
    expect(ok.multiValueHeaders["content-type"]).toEqual(["text/plain"]);
    for (const bytes of ["-1", "abc", "", "99999999", "3000001"])
      expect(
        (
          await handler({
            path: "/__capture/size",
            queryStringParameters: { bytes },
          })
        ).statusCode,
      ).toBe(400);
  });
  it("answers 404 for any other path and never echoes it", async () => {
    const result = await handler({ path: "/api/0/secret" });
    expect(result.statusCode).toBe(404);
    expect(result.body).not.toContain("secret");
  });
  it("logs nothing on success", async () => {
    const lines = [];
    const original = console.log;
    console.log = (line) => lines.push(line);
    try {
      await handler(hostile());
    } finally {
      console.log = original;
    }
    expect(lines).toEqual([]);
  });
});

describe("the ALB-a fixtures", () => {
  it("redact clean, in either header shape, with a genuine-shaped assertion", async () => {
    const key = await generateAlbKey("kid-1");
    const token = await signAlbAssertion(
      key,
      {
        sub: "user-1",
        email: "a@example.com",
        exp: NOW + 60,
        iss: "https://idp.example.com",
      },
      { signer: SIGNER, iss: "https://idp.example.com", client: "client-id" },
    );
    for (const multiValue of [false, true]) {
      const event = albEvent({
        method: "GET",
        path: "/__capture/probe",
        multiValue,
        query: { probe1: ["a%20b"], other: ["x"] },
        headers: {
          "x-amzn-oidc-data": token,
          "x-amzn-oidc-identity": "user-1",
          cookie: [
            "AWSELBAuthSessionCookie-0=abcdefgh",
            "AWSELBAuthSessionCookie-1=ijklmnop",
          ],
        },
      });
      const result = redactEvent(event, { expectedSigner: SIGNER, now: NOW });
      const text = JSON.stringify(result);
      expect(scan(text)).toEqual([]);
      expect(text).not.toContain(token.slice(0, 20));
      expect(result.derived.assertion.header.signerMatchesLoadBalancerArn).toBe(
        true,
      );
      expect(result.derived.assertion.signatureLength).toBeGreaterThan(40);
      expect(Object.keys(result.redacted)).toEqual(Object.keys(event));
    }
  });
  it("redacts a function URL event too, so a wrong target is still safe", () => {
    const event = functionUrlEvent({
      method: "GET",
      rawPath: "/__capture/probe",
      headers: { cookie: "a=b" },
    });
    expect(scan(JSON.stringify(redactEvent(event, { now: NOW })))).toEqual([]);
  });
});
