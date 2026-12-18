import { describe, expect, it } from "vitest";
import {
  AwsError,
  canonicalQuery,
  child,
  children,
  createAws,
  descendants,
  parseXml,
  resolveCredentials,
  signRequest,
  textOf,
} from "./aws.mjs";
import { AWS_ENV, awsRouter } from "./testing.mjs";

describe("SigV4", () => {
  it("matches the AWS test-suite vector (get-vanilla)", () => {
    const signed = signRequest({
      method: "GET",
      url: "https://example.amazonaws.com/",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      region: "us-east-1",
      service: "service",
      date: new Date("2015-08-30T12:36:00Z"),
    });
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });
  it("sorts and encodes the canonical query", () => {
    expect(canonicalQuery({ b: "x y", a: ["2", "1"], "c d": "!" })).toBe(
      "a=1&a=2&b=x%20y&c%20d=%21",
    );
  });
  it("signs the session token", () => {
    const signed = signRequest({
      method: "POST",
      url: "https://dynamodb.eu-west-1.amazonaws.com/",
      body: "{}",
      credentials: {
        accessKeyId: "A",
        secretAccessKey: "S",
        sessionToken: "T",
      },
      region: "eu-west-1",
      service: "dynamodb",
    });
    expect(signed["x-amz-security-token"]).toBe("T");
    expect(signed.authorization).toContain("x-amz-security-token");
  });
});

describe("credentials", () => {
  it("prefers the environment", async () => {
    expect(await resolveCredentials({ env: AWS_ENV })).toMatchObject({
      accessKeyId: AWS_ENV.AWS_ACCESS_KEY_ID,
      sessionToken: AWS_ENV.AWS_SESSION_TOKEN,
    });
  });
  it("exports an SSO profile through the AWS CLI", async () => {
    const calls = [];
    const credentials = await resolveCredentials({
      profile: "sso-profile",
      run: async (command, args) => {
        calls.push([command, ...args]);
        return JSON.stringify({
          AccessKeyId: "A",
          SecretAccessKey: "S",
          SessionToken: "T",
        });
      },
    });
    expect(credentials).toEqual({
      accessKeyId: "A",
      secretAccessKey: "S",
      sessionToken: "T",
    });
    expect(calls[0]).toEqual([
      "aws",
      "configure",
      "export-credentials",
      "--profile",
      "sso-profile",
      "--format",
      "process",
    ]);
  });
  it("explains a missing source and a failed export", async () => {
    await expect(resolveCredentials({})).rejects.toThrow("No AWS credentials");
    await expect(
      resolveCredentials({
        profile: "p",
        run: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("aws sso login");
  });
});

describe("XML", () => {
  const tree = parseXml(
    '<?xml version="1.0"?><R><Items><member><N>a&amp;b</N></member><member><N>c</N></member></Items><T/><C><![CDATA[x<y]]></C></R>',
  );
  it("reads nested members, entities, empty elements and CDATA", () => {
    const items = children(child(tree, "R/Items"), "member");
    expect(items.map((m) => textOf(m, "N"))).toEqual(["a&b", "c"]);
    expect(textOf(tree, "R/C")).toBe("x<y");
    expect(descendants(tree, "N")).toHaveLength(2);
    expect(child(tree, "R/Missing/Deeper")).toBeUndefined();
  });
});

describe("createAws", () => {
  const credentials = { accessKeyId: "A", secretAccessKey: "S" };
  it("calls the JSON protocol with a target and a signature", async () => {
    const fetcher = awsRouter([
      {
        target: "DynamoDB_20120810.ListTables",
        handle: () => ({ TableNames: ["t"] }),
      },
    ]);
    const aws = createAws({ credentials, region: "eu-west-1", fetch: fetcher });
    expect(
      await aws.json(
        "dynamodb",
        "DynamoDB_20120810.ListTables",
        {},
        { version: "1.0" },
      ),
    ).toEqual({ TableNames: ["t"] });
    const [request] = fetcher.log;
    expect(request.host).toBe("dynamodb.eu-west-1.amazonaws.com");
    expect(request.headers.authorization).toContain(
      "/eu-west-1/dynamodb/aws4_request",
    );
    expect(request.headers["content-type"]).toBe("application/x-amz-json-1.0");
  });
  it("calls IAM globally and parses XML", async () => {
    const fetcher = awsRouter([
      {
        action: "ListRoles",
        handle: () => "<ListRolesResponse><X>1</X></ListRolesResponse>",
      },
    ]);
    const aws = createAws({ credentials, region: "eu-west-1", fetch: fetcher });
    const tree = await aws.query("iam", "ListRoles", {});
    expect(textOf(tree, "ListRolesResponse/X")).toBe("1");
    expect(fetcher.log[0].host).toBe("iam.amazonaws.com");
    expect(fetcher.log[0].headers.authorization).toContain(
      "/us-east-1/iam/aws4_request",
    );
  });
  it("raises an error carrying the code and never the response text", async () => {
    const fetcher = awsRouter([
      {
        handle: () => ({
          status: 400,
          body: {
            __type: "com.amazon#AccessDeniedException",
            message: "secret-detail",
          },
        }),
      },
    ]);
    const aws = createAws({ credentials, region: "eu-west-1", fetch: fetcher });
    const error = await aws.json("logs", "x", {}).catch((e) => e);
    expect(error).toBeInstanceOf(AwsError);
    expect(error.code).toBe("AccessDeniedException");
    expect(error.message).not.toContain("secret-detail");
  });
  it("retries throttling with backoff when asked to, and gives up after the limit", async () => {
    let calls = 0;
    const fetcher = awsRouter([
      {
        handle: () =>
          ++calls < 3
            ? { status: 400, body: { __type: "ThrottlingException" } }
            : { ok: true },
      },
    ]);
    const waits = [];
    const aws = createAws({
      credentials,
      region: "eu-west-1",
      fetch: fetcher,
      retries: 6,
      sleep: async (ms) => waits.push(ms),
    });
    await aws.json("logs", "x", {});
    expect(calls).toBe(3);
    expect(waits).toEqual([500, 1000]);
    calls = -10;
    const limited = createAws({
      credentials,
      region: "eu-west-1",
      fetch: fetcher,
      retries: 2,
      sleep: async () => {},
    });
    const error = await limited.json("logs", "x", {}).catch((e) => e);
    expect(error.code).toBe("ThrottlingException");
  });
  it("reads the code of an XML error", async () => {
    const fetcher = awsRouter([
      {
        handle: () => ({
          status: 403,
          body: "<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>",
        }),
      },
    ]);
    const aws = createAws({ credentials, region: "eu-west-1", fetch: fetcher });
    const error = await aws.query("iam", "ListRoles").catch((e) => e);
    expect(error.code).toBe("AccessDenied");
  });
  it("reports a network failure as an AwsError", async () => {
    const aws = createAws({
      credentials,
      region: "eu-west-1",
      fetch: async () => {
        throw new Error("ECONNREFUSED 10.0.0.1");
      },
    });
    const error = await aws
      .json("sqs", "AmazonSQS.ListQueues", {})
      .catch((e) => e);
    expect(error.code).toBe("NetworkError");
    expect(error.message).not.toContain("10.0.0.1");
  });
});
