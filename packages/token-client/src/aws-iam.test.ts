import { describe, expect, it } from "vitest";
import {
  AWS_IAM_ASSERTION_TYPE,
  AWS_IAM_AUDIENCE_HEADER,
  awsCredentialsFromEnv,
  awsRegionFromEnv,
  createAwsIamAssertion,
  fetchErrtraqTokenWithAwsIam,
  stsEndpointOf,
} from "./aws-iam.js";

const credentials = {
  accessKeyId: "AKIAEXAMPLE000000000",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "IQoJb3JpZ2luX2VjEXAMPLE",
};
const tokenUrl = "https://tokens.example.com/token";
const decode = (value: string) =>
  JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/"))) as {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string;
  };

describe("createAwsIamAssertion", () => {
  it("signs a GetCallerIdentity POST that binds the issuer, and never carries the secret key", async () => {
    const assertion = await createAwsIamAssertion({
      tokenUrl,
      region: "eu-west-1",
      credentials,
      now: () => Date.UTC(2027, 0, 15, 8, 0, 0),
    });
    expect(assertion).toMatch(/^[A-Za-z0-9_-]+$/);
    const request = decode(assertion);
    expect(request).toMatchObject({
      method: "POST",
      url: "https://sts.eu-west-1.amazonaws.com/",
      body: "Action=GetCallerIdentity&Version=2011-06-15",
    });
    expect(request.headers["x-amz-date"]).toBe("20270115T080000Z");
    expect(request.headers[AWS_IAM_AUDIENCE_HEADER]).toBe(tokenUrl);
    expect(request.headers["x-amz-security-token"]).toBe(
      credentials.sessionToken,
    );
    const authorization = request.headers.authorization as string;
    expect(authorization).toContain(
      "Credential=AKIAEXAMPLE000000000/20270115/eu-west-1/sts/aws4_request",
    );
    expect(authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-errtraq-issuer",
    );
    expect(JSON.stringify(request)).not.toContain(credentials.secretAccessKey);
  });
  it("reads a credential function fresh each time and refuses a malformed region or URL", async () => {
    let calls = 0;
    const options = {
      tokenUrl,
      region: "us-east-1",
      credentials: () => {
        calls++;
        return credentials;
      },
    };
    await createAwsIamAssertion(options);
    await createAwsIamAssertion(options);
    expect(calls).toBe(2);
    await expect(
      createAwsIamAssertion({ ...options, region: "evil.example.com/" }),
    ).rejects.toThrow(/region/);
    await expect(
      createAwsIamAssertion({
        ...options,
        tokenUrl: "http://tokens.example.com/token",
      }),
    ).rejects.toThrow(/HTTPS/);
    expect(stsEndpointOf("cn-north-1")).toBe(
      "https://sts.cn-north-1.amazonaws.com.cn/",
    );
  });
});

describe("environment credentials", () => {
  it("reads the standard variables and fails without naming values", () => {
    expect(
      awsCredentialsFromEnv({
        AWS_ACCESS_KEY_ID: "AK",
        AWS_SECRET_ACCESS_KEY: "SK",
        AWS_SESSION_TOKEN: "T",
      }),
    ).toEqual({ accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "T" });
    expect(
      awsCredentialsFromEnv({
        AWS_ACCESS_KEY_ID: "AK",
        AWS_SECRET_ACCESS_KEY: "SK",
      }),
    ).toEqual({ accessKeyId: "AK", secretAccessKey: "SK" });
    expect(() => awsCredentialsFromEnv({ AWS_ACCESS_KEY_ID: "AK" })).toThrow(
      /not set/,
    );
    expect(awsRegionFromEnv({ AWS_DEFAULT_REGION: "eu-west-1" })).toBe(
      "eu-west-1",
    );
    expect(awsRegionFromEnv({})).toBeUndefined();
  });
});

describe("fetchErrtraqTokenWithAwsIam", () => {
  it("posts the assertion with its own type and no client id", async () => {
    let seen: URLSearchParams | undefined;
    const issued = await fetchErrtraqTokenWithAwsIam({
      tokenUrl,
      region: "eu-west-1",
      credentials,
      scope: ["event:read"],
      now: () => 1_800_000_000_000,
      fetch: async (_url, init) => {
        seen = init?.body as URLSearchParams;
        return Response.json({
          access_token: "t",
          token_type: "Bearer",
          expires_in: 900,
          scope: "event:read",
        });
      },
    });
    expect(seen?.get("client_assertion_type")).toBe(AWS_IAM_ASSERTION_TYPE);
    expect(seen?.get("grant_type")).toBe("client_credentials");
    expect(seen?.get("scope")).toBe("event:read");
    expect(seen?.has("client_id")).toBe(false);
    expect(issued.accessToken).toBe("t");
  });
});
