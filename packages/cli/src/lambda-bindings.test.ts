import { describe, expect, it } from "vitest";
import { lambdaEnvironmentReader } from "./lambda-bindings.js";

const credentials = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret",
};

describe("lambdaEnvironmentReader", () => {
  it("signs GetFunctionConfiguration and returns the string variables only", async () => {
    const requests: Request[] = [];
    const read = lambdaEnvironmentReader(credentials, async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        FunctionName: "stack-ingest",
        Environment: { Variables: { ERRTRAQ_STORE_TABLE: "t", N: 1 } },
      });
    });
    expect(await read("stack-ingest")).toEqual({ ERRTRAQ_STORE_TABLE: "t" });
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe(
      "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/stack-ingest/configuration",
    );
    expect(requests[0]?.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/lambda\/aws4_request/,
    );
  });
  it("reports the error code without the provider text", async () => {
    const read = lambdaEnvironmentReader(credentials, async () =>
      Response.json(
        { __type: "AccessDeniedException", message: "user arn:aws:iam::1:x" },
        { status: 403 },
      ),
    );
    const error = await read("stack-ingest").catch((value: unknown) => value);
    expect(String(error)).toContain(
      "GetFunctionConfiguration on stack-ingest failed (403)",
    );
    expect(String(error)).not.toContain("arn:aws:iam");
  });
  it("refuses a malformed function name and a missing region", async () => {
    await expect(lambdaEnvironmentReader(credentials)("a/b")).rejects.toThrow(
      "Invalid Lambda function name",
    );
    await expect(lambdaEnvironmentReader({})("stack-ingest")).rejects.toThrow(
      "Missing or invalid AWS region",
    );
  });
});
