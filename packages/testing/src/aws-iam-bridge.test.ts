import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
} from "@moriyoshi/errtraq-core";
import {
  AWS_IAM_ASSERTION_TYPE,
  awsIamAuthenticator,
  createIssuerApp,
  JwksKeySource,
  verifyJwt,
} from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { signAwsRequest } from "../../aws-signing/src/index.js";
import { fetchTokenWithAwsIam } from "../../cli/src/token.js";
import {
  awsIamTokenSource,
  createAwsIamAssertion,
  fetchErrtraqTokenWithAwsIam,
} from "../../token-client/src/aws-iam.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens.example.com";
const ENDPOINT = `${ORIGIN}/token`;
const REGION = "eu-west-1";
const STS = `https://sts.${REGION}.amazonaws.com/`;
const BODY = "Action=GetCallerIdentity&Version=2011-06-15";

/** Identities the fake STS knows, by access key id. */
const KEYS: Record<
  string,
  { secret: string; arn: string; account: string; userId: string }
> = {
  AKIAROLEBATCH000000: {
    secret: "secret-batch/0000000000000000000000000000000",
    arn: "arn:aws:sts::111122223333:assumed-role/batch/session-a",
    account: "111122223333",
    userId: "AROAEXAMPLE:session-a",
  },
  AKIAROLEOTHER000000: {
    secret: "secret-other/0000000000000000000000000000000",
    arn: "arn:aws:sts::111122223333:assumed-role/other/session-a",
    account: "111122223333",
    userId: "AROAEXAMPLF:session-a",
  },
  AKIAROLEFOREIGN0000: {
    secret: "secret-foreign/000000000000000000000000000000",
    arn: "arn:aws:sts::444455556666:assumed-role/batch/session-a",
    account: "444455556666",
    userId: "AROAEXAMPLG:session-a",
  },
  AKIAROLESESSION0000: {
    secret: "secret-session/000000000000000000000000000000",
    arn: "arn:aws:sts::111122223333:assumed-role/batch/session-b",
    account: "111122223333",
    userId: "AROAEXAMPLE:session-b",
  },
  AKIAUSERCI000000000: {
    secret: "secret-user/00000000000000000000000000000000",
    arn: "arn:aws:iam::111122223333:user/ci",
    account: "111122223333",
    userId: "AIDAEXAMPLE",
  },
  AKIAROOT00000000000: {
    secret: "secret-root/0000000000000000000000000000000",
    arn: "arn:aws:iam::111122223333:root",
    account: "111122223333",
    userId: "111122223333",
  },
};
const creds = (id: keyof typeof KEYS | string) => ({
  accessKeyId: id,
  secretAccessKey: (KEYS[id] as { secret: string }).secret,
  sessionToken: "FwoGZXIvYXdzEXAMPLETOKEN",
});

const errorXml = (code: string) =>
  `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${code}</Code><Message>nope</Message></Error><RequestId>req-1</RequestId></ErrorResponse>`;

/**
 * A fake STS that verifies the SigV4 signature for real: it re-signs the request it received with
 * the secret it knows for the access key and compares the Authorization header, and it enforces
 * STS's five minute clock window, then answers with the realistic XML.
 */
function fakeSts(nowSec: () => number) {
  const calls: Request[] = [];
  let forced: Response | undefined;
  const handler = async (url: string | URL, init?: RequestInit) => {
    // As workerd: redirect "error" is a TypeError there, so the bridge must not use it.
    if (
      init?.redirect !== undefined &&
      init.redirect !== "follow" &&
      init.redirect !== "manual"
    )
      throw new TypeError(`Invalid redirect value ${init.redirect}`);
    const request = new Request(url, init);
    calls.push(request.clone());
    if (forced) return forced.clone();
    const text = await request.text();
    const authorization = request.headers.get("authorization") ?? "";
    const m =
      /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(
        authorization,
      );
    const fail = (status: number, code: string) =>
      new Response(errorXml(code), {
        status,
        headers: { "content-type": "text/xml" },
      });
    if (!m) return fail(403, "IncompleteSignature");
    const [, accessKeyId, , region, service, signedHeaders] = m as unknown as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const known = KEYS[accessKeyId];
    if (!known) return fail(403, "InvalidClientTokenId");
    const amzDate = request.headers.get("x-amz-date") ?? "";
    const signedAt =
      Date.parse(
        amzDate.replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          "$1-$2-$3T$4:$5:$6Z",
        ),
      ) / 1000;
    if (Math.abs(nowSec() - signedAt) > 300)
      return fail(403, "SignatureDoesNotMatch");
    const headers: Record<string, string> = {};
    for (const name of signedHeaders.split(";"))
      if (name !== "host" && name !== "x-amz-date")
        headers[name] = request.headers.get(name) ?? "";
    const sessionToken = headers["x-amz-security-token"];
    delete headers["x-amz-security-token"];
    const expected = await signAwsRequest({
      accessKeyId,
      secretAccessKey: known.secret,
      ...(sessionToken ? { sessionToken } : {}),
      method: request.method,
      url: request.url,
      service,
      region,
      datetime: amzDate,
      allHeaders: true,
      headers,
      body: text,
    });
    if (expected.headers.get("authorization") !== authorization)
      return fail(403, "SignatureDoesNotMatch");
    if (text !== BODY) return fail(400, "InvalidAction");
    return new Response(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">\n  <GetCallerIdentityResult>\n    <Arn>${known.arn}</Arn>\n    <UserId>${known.userId}</UserId>\n    <Account>${known.account}</Account>\n  </GetCallerIdentityResult>\n  <ResponseMetadata>\n    <RequestId>01234567-89ab-cdef-0123-456789abcdef</RequestId>\n  </ResponseMetadata>\n</GetCallerIdentityResponse>\n`,
      { status: 200, headers: { "content-type": "text/xml" } },
    );
  };
  return {
    calls,
    handler,
    force: (response: Response | undefined) => {
      forced = response;
    },
  };
}

const b64 = (value: unknown) =>
  btoa(JSON.stringify(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const unb64 = (value: string) =>
  JSON.parse(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
  ) as AssertionJson;
interface AssertionJson {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

async function setup(
  clients: Record<string, unknown>[] = [
    {
      id: "batch",
      org: "acme",
      scopes: ["event:read"],
      auth: { method: "aws-iam", account: "111122223333", role: "batch" },
    },
  ],
  stsRegions: string[] = [REGION],
) {
  const signerKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const sts = fakeSts(() => NOW);
  const logs: { level: string; message: string; fields?: unknown }[] = [];
  const log =
    (level: string) => (message: string, fields?: Record<string, unknown>) =>
      logs.push({ level, message, fields });
  const app = createIssuerApp({
    settings: parseTokenIssuerSettings({
      publicUrl: ORIGIN,
      awsIam: { stsRegions },
      clients,
    }),
    signer,
    issuer: "errtraq:test",
    audience: "errtraq",
    now: () => NOW,
    fetch: sts.handler as typeof fetch,
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  const assertion = (
    key: string,
    options: { tokenUrl?: string; region?: string; at?: number } = {},
  ) =>
    createAwsIamAssertion({
      tokenUrl: options.tokenUrl ?? ENDPOINT,
      region: options.region ?? REGION,
      credentials: creds(key),
      now: () => (options.at ?? NOW) * 1000,
    });
  const post = (fields: Record<string, string>) =>
    app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion_type: AWS_IAM_ASSERTION_TYPE,
        ...fields,
      }),
    });
  const send = async (assertionValue: string) =>
    post({ client_assertion: assertionValue });
  const refused = async (res: Response) => {
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "invalid_client",
      error_description: "Client authentication failed",
    });
  };
  const reasons = () =>
    logs
      .filter((l) => l.message === "Token request refused")
      .map((l) => (l.fields as { reason?: string }).reason);
  return { app, signer, sts, logs, assertion, post, send, refused, reasons };
}

describe("AWS IAM bridge: issuing", () => {
  it("issues a token to the role the signed GetCallerIdentity proves, with the audit principal", async () => {
    const t = await setup();
    const res = await t.send(await t.assertion("AKIAROLEBATCH000000"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; scope: string };
    expect(body.scope).toBe("event:read");
    const verified = await verifyJwt(
      body.access_token,
      new JwksKeySource({ jwks: { keys: [t.signer.publicJwk] } }),
      {
        algorithms: ["ES256"],
        issuer: "errtraq:test",
        audience: "errtraq",
        now: () => NOW,
        maxLifetimeSec: 86400,
      },
    );
    expect(verified.claims).toMatchObject({
      sub: "client:batch",
      org: "acme",
    });
    expect(t.sts.calls).toHaveLength(1);
    const audit = t.logs.find((l) => l.message === "Token issued");
    expect(audit?.fields).toMatchObject({
      client: "batch",
      method: "aws-iam",
      principal: "arn:aws:sts::111122223333:assumed-role/batch/session-a",
    });
    expect(JSON.stringify(t.logs)).not.toContain("secret-batch");
    expect(JSON.stringify(t.logs)).not.toContain("FwoGZXIvYXdz");
  });

  it("forwards the signed request to the pinned endpoint unchanged and never sends the secret", async () => {
    const t = await setup();
    const assertion = await t.assertion("AKIAROLEBATCH000000");
    const sent = unb64(assertion);
    expect(assertion).not.toContain("secret-batch");
    expect(JSON.stringify(sent)).not.toContain("secret-batch");
    expect(sent.url).toBe(STS);
    expect(sent.body).toBe(BODY);
    const signed = /SignedHeaders=([^,]+)/.exec(
      sent.headers.authorization ?? "",
    )?.[1];
    expect(signed).toBe(
      "content-type;host;x-amz-date;x-amz-security-token;x-errtraq-issuer",
    );
    expect(sent.headers["x-errtraq-issuer"]).toBe(ENDPOINT);
    await t.send(assertion);
    const call = t.sts.calls[0] as Request;
    expect(call.url).toBe(STS);
    expect(call.method).toBe("POST");
    expect(call.redirect).toBe("manual");
    expect(call.headers.get("authorization")).toBe(sent.headers.authorization);
    expect(call.headers.get("x-amz-security-token")).toBe(
      sent.headers["x-amz-security-token"],
    );
    expect(call.headers.get("x-errtraq-issuer")).toBe(ENDPOINT);
    expect(await call.text()).toBe(BODY);
  });

  it("works through the client helper and its token source, with the explicit environment credentials", async () => {
    const t = await setup();
    const issued = await fetchErrtraqTokenWithAwsIam({
      tokenUrl: ENDPOINT,
      region: REGION,
      credentials: () => creds("AKIAROLEBATCH000000"),
      now: () => NOW * 1000,
      fetch: (url, init) => t.app.request(url as string, init) as never,
    });
    expect(issued.scope).toEqual(["event:read"]);
    let calls = 0;
    const source = awsIamTokenSource({
      tokenUrl: ENDPOINT,
      region: REGION,
      credentials: () => creds("AKIAROLEBATCH000000"),
      now: () => NOW * 1000,
      fetch: (url, init) => {
        calls++;
        return t.app.request(url as string, init) as never;
      },
    });
    const first = await source();
    expect(await source()).toBe(first);
    expect(calls).toBe(1);
    const cli = await fetchTokenWithAwsIam({
      tokenUrl: ENDPOINT,
      environment: {
        AWS_REGION: REGION,
        AWS_ACCESS_KEY_ID: "AKIAROLEBATCH000000",
        AWS_SECRET_ACCESS_KEY: creds("AKIAROLEBATCH000000").secretAccessKey,
        AWS_SESSION_TOKEN: "FwoGZXIvYXdzEXAMPLETOKEN",
      },
      now: () => NOW * 1000,
      fetch: (url, init) => t.app.request(url as string, init) as never,
    });
    expect(cli.scope).toEqual(["event:read"]);
  });

  it("maps an exact session name, falling back to the role-wide client", async () => {
    const t = await setup([
      {
        id: "batch-b",
        org: "acme",
        scopes: ["event:write"],
        auth: {
          method: "aws-iam",
          account: "111122223333",
          role: "batch",
          sessionName: "session-b",
        },
      },
      {
        id: "batch-any",
        org: "acme",
        scopes: ["event:read"],
        auth: { method: "aws-iam", account: "111122223333", role: "batch" },
      },
    ]);
    const b = await t.send(await t.assertion("AKIAROLESESSION0000"));
    expect(await b.json()).toMatchObject({ scope: "event:write" });
    const a = await t.send(await t.assertion("AKIAROLEBATCH000000"));
    expect(await a.json()).toMatchObject({ scope: "event:read" });
  });

  it("maps an IAM user only when one is configured", async () => {
    const t = await setup();
    await t.refused(await t.send(await t.assertion("AKIAUSERCI000000000")));
    expect(t.reasons()).toEqual(["unknown client"]);
    const u = await setup([
      {
        id: "ci",
        org: "acme",
        scopes: ["event:read"],
        auth: { method: "aws-iam", account: "111122223333", user: "ci" },
      },
    ]);
    expect(
      (await u.send(await u.assertion("AKIAUSERCI000000000"))).status,
    ).toBe(200);
    // A role is not the user, and the root user maps to nothing.
    await u.refused(await u.send(await u.assertion("AKIAROLEBATCH000000")));
    await u.refused(await u.send(await u.assertion("AKIAROOT00000000000")));
  });
});

describe("AWS IAM bridge: refusals", () => {
  it("refuses a request signed for another issuer, before STS is called", async () => {
    const t = await setup();
    await t.refused(
      await t.send(
        await t.assertion("AKIAROLEBATCH000000", {
          tokenUrl: "https://other.example.com/token",
        }),
      ),
    );
    expect(t.reasons()).toEqual(["audience mismatch"]);
    expect(t.sts.calls).toHaveLength(0);
  });

  it("refuses an assertion whose audience header is not signed", async () => {
    const t = await setup();
    const signed = await signAwsRequest({
      ...creds("AKIAROLEBATCH000000"),
      method: "POST",
      url: STS,
      service: "sts",
      region: REGION,
      datetime: "20270115T080000Z",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: BODY,
    });
    const headers: Record<string, string> = {
      host: `sts.${REGION}.amazonaws.com`,
    };
    signed.headers.forEach((v, k) => {
      headers[k] = v;
    });
    // Sending the audience header unsigned does not help either.
    const plain = b64({ method: "POST", url: STS, headers, body: BODY });
    const withHeader = b64({
      method: "POST",
      url: STS,
      headers: { ...headers, "x-errtraq-issuer": ENDPOINT },
      body: BODY,
    });
    await t.refused(await t.send(plain));
    await t.refused(await t.send(withHeader));
    expect(t.reasons()).toEqual([
      "audience header not signed",
      "audience header not signed",
    ]);
    expect(t.sts.calls).toHaveLength(0);
  });

  it("refuses an STS endpoint that is not on the list, and any other host", async () => {
    const t = await setup();
    await t.refused(
      await t.send(
        await t.assertion("AKIAROLEBATCH000000", { region: "us-west-2" }),
      ),
    );
    const good = unb64(await t.assertion("AKIAROLEBATCH000000"));
    for (const url of [
      "https://sts.amazonaws.com/",
      "https://evil.example.com/",
      "https://sts.eu-west-1.amazonaws.com.evil.example.com/",
      "https://sts.eu-west-1.amazonaws.com/?x=1",
      "https://sts.eu-west-1.amazonaws.com:8443/",
      "http://sts.eu-west-1.amazonaws.com/",
      "https://sts.eu-west-1.amazonaws.com//",
    ])
      await t.refused(await t.send(b64({ ...good, url })));
    expect(new Set(t.reasons())).toEqual(new Set(["endpoint"]));
    expect(t.sts.calls).toHaveLength(0);
  });

  it("refuses a stale or future signature date, before STS is called", async () => {
    const t = await setup();
    await t.refused(
      await t.send(await t.assertion("AKIAROLEBATCH000000", { at: NOW - 120 })),
    );
    await t.refused(
      await t.send(await t.assertion("AKIAROLEBATCH000000", { at: NOW + 120 })),
    );
    expect(t.reasons()).toEqual([
      "signed request too old",
      "signed in the future",
    ]);
    // Inside the window it is fine.
    expect(
      (await t.send(await t.assertion("AKIAROLEBATCH000000", { at: NOW - 50 })))
        .status,
    ).toBe(200);
    expect(t.sts.calls).toHaveLength(1);
  });

  it("refuses a tampered request: the body here, a signed header at STS", async () => {
    const t = await setup();
    const good = unb64(await t.assertion("AKIAROLEBATCH000000"));
    await t.refused(
      await t.send(
        b64({ ...good, body: "Action=AssumeRole&Version=2011-06-15" }),
      ),
    );
    await t.refused(await t.send(b64({ ...good, method: "GET" })));
    expect(t.reasons()).toEqual(["body", "method"]);
    expect(t.sts.calls).toHaveLength(0);
    // The session token is signed: swapping it makes STS refuse the signature.
    await t.refused(
      await t.send(
        b64({
          ...good,
          headers: { ...good.headers, "x-amz-security-token": "another-token" },
        }),
      ),
    );
    expect(t.reasons().at(-1)).toBe("sts 403 SignatureDoesNotMatch");
    expect(t.sts.calls).toHaveLength(1);
  });

  it("refuses an identity of another account, another role, or a mismatched session", async () => {
    const t = await setup([
      {
        id: "batch",
        org: "acme",
        scopes: ["event:read"],
        auth: {
          method: "aws-iam",
          account: "111122223333",
          role: "batch",
          sessionName: "session-a",
        },
      },
    ]);
    await t.refused(await t.send(await t.assertion("AKIAROLEFOREIGN0000")));
    await t.refused(await t.send(await t.assertion("AKIAROLEOTHER000000")));
    await t.refused(await t.send(await t.assertion("AKIAROLESESSION0000")));
    expect(t.reasons()).toEqual([
      "unknown client",
      "unknown client",
      "unknown client",
    ]);
    expect(
      (await t.send(await t.assertion("AKIAROLEBATCH000000"))).status,
    ).toBe(200);
  });

  it("refuses oversized or malformed assertions", async () => {
    const t = await setup();
    await t.refused(await t.send("A".repeat(7000)));
    expect((await t.send("***")).status).toBe(400);
    expect((await t.send(b64({ method: "POST" }))).status).toBe(400);
    expect((await t.send(b64([1]))).status).toBe(400);
    const good = unb64(await t.assertion("AKIAROLEBATCH000000"));
    await t.refused(
      await t.send(
        b64({
          ...good,
          headers: { ...good.headers, "x-extra": "y".repeat(5000) },
        }),
      ),
    );
    await t.refused(
      await t.send(
        b64({
          ...good,
          headers: { ...good.headers, "x-extra": "a\r\nhost: evil" },
        }),
      ),
    );
    expect(t.sts.calls).toHaveLength(0);
  });

  it("refuses when STS rejects the signature, and fails closed when STS is down", async () => {
    const t = await setup();
    const assertion = await t.assertion("AKIAROLEBATCH000000");
    t.sts.force(new Response(errorXml("ExpiredToken"), { status: 403 }));
    await t.refused(await t.send(assertion));
    expect(t.reasons()).toEqual(["sts 403 ExpiredToken"]);
    t.sts.force(new Response("oops", { status: 503 }));
    const down = await t.send(assertion);
    expect(down.status).toBe(500);
    expect(await down.json()).toMatchObject({ error: "server_error" });
    // STS never redirects: a redirect is not an answer either.
    t.sts.force(
      new Response(null, {
        status: 302,
        headers: { location: "https://example.com/" },
      }),
    );
    expect((await t.send(assertion)).status).toBe(500);
    // A 200 that is not a GetCallerIdentityResponse is not an identity.
    t.sts.force(new Response("<html></html>", { status: 200 }));
    expect((await t.send(assertion)).status).toBe(500);
    // An answer whose account disagrees with its ARN is refused.
    t.sts.force(
      new Response(
        "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::111122223333:assumed-role/batch/s1</Arn><Account>999999999999</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
        { status: 200 },
      ),
    );
    await t.refused(await t.send(assertion));
  });

  it("does not let a private_key_jwt or an unknown type reach the AWS method, nor the reverse", async () => {
    const t = await setup();
    const assertion = await t.assertion("AKIAROLEBATCH000000");
    const res = await t.app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      }),
    });
    expect(res.status).toBe(401);
    expect(t.sts.calls).toHaveLength(0);
    // client_id naming another client is a mismatch.
    const hinted = await t.post({
      client_assertion: assertion,
      client_id: "someone",
    });
    expect(hinted.status).toBe(401);
  });

  it("fails closed with no endpoints configured (the authenticator alone)", async () => {
    const authenticator = awsIamAuthenticator({
      clients: [
        {
          id: "batch",
          org: "acme",
          scopes: ["event:read"],
          auth: { method: "aws-iam", account: "111122223333", role: "batch" },
        },
      ],
    });
    const t = await setup();
    const result = await authenticator.authenticate({
      params: new URLSearchParams({
        client_assertion: await t.assertion("AKIAROLEBATCH000000"),
      }),
      headers: new Headers(),
      tokenEndpoint: ENDPOINT,
      now: NOW,
    });
    expect(result).toMatchObject({ ok: false, reason: "endpoint" });
  });
});

/** Opt in with `ERRTRAQ_TEST_AWS_IAM=1` plus real credentials, `AWS_REGION`, and the expected account and role. */
describe.skipIf(!process.env.ERRTRAQ_TEST_AWS_IAM)(
  "AWS IAM bridge against real STS",
  () => {
    it("maps the caller's real role through the real STS endpoint", async () => {
      const region = process.env.AWS_REGION as string;
      const account = process.env.ERRTRAQ_TEST_AWS_ACCOUNT as string;
      const role = process.env.ERRTRAQ_TEST_AWS_ROLE as string;
      const authenticator = awsIamAuthenticator({
        clients: [
          {
            id: "real",
            org: "acme",
            scopes: ["event:read"],
            auth: { method: "aws-iam", account, role },
          },
        ],
        awsIam: { stsRegions: [region] },
      });
      const assertion = await createAwsIamAssertion({
        tokenUrl: ENDPOINT,
        region,
        credentials: {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
          ...(process.env.AWS_SESSION_TOKEN
            ? { sessionToken: process.env.AWS_SESSION_TOKEN }
            : {}),
        },
      });
      const result = await authenticator.authenticate({
        params: new URLSearchParams({ client_assertion: assertion }),
        headers: new Headers(),
        tokenEndpoint: ENDPOINT,
        now: Math.floor(Date.now() / 1000),
      });
      expect(result).toMatchObject({ ok: true, clientId: "real" });
    });
  },
);
