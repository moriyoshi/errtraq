import { createServer } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { createEdgeRouter } from "./edge.mjs";
import { functionEnvironment } from "./environment.mjs";
import { functionUrlEvent, functionUrlServer } from "./function-url.mjs";

const servers = [];
async function listen(server) {
  servers.push(server);
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return `http://127.0.0.1:${server.address().port}`;
}
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise((done) => server.close(done));
});

it("constructs the function URL event with raw query, cookies, duplicate headers and binary body", async () => {
  const request = Readable.from([Buffer.from([0, 255, 1])]);
  Object.assign(request, {
    method: "POST",
    url: "/api/1/%2e%2e/envelope/?x=a%2Fb&x=two",
    httpVersion: "1.1",
    headers: {
      host: "example.test",
      cookie: "a=1; b=two",
      "x-test": ["one", "two"],
    },
    socket: { remoteAddress: "127.0.0.1" },
  });
  const event = await functionUrlEvent(request);
  expect(event).toMatchObject({
    version: "2.0",
    rawPath: "/api/1/%2e%2e/envelope/",
    rawQueryString: "x=a%2Fb&x=two",
    queryStringParameters: { x: "two" },
    headers: { "x-test": "one,two" },
    cookies: ["a=1", "b=two"],
    isBase64Encoded: true,
  });
  expect(Buffer.from(event.body, "base64")).toEqual(Buffer.from([0, 255, 1]));
});
it("returns base64 binary, multi-value headers and response cookies", async () => {
  const url = await listen(
    functionUrlServer(async () => ({
      statusCode: 201,
      headers: { "content-type": "application/octet-stream" },
      multiValueHeaders: { "x-many": ["a", "b"] },
      cookies: ["a=1", "b=2"],
      isBase64Encoded: true,
      body: Buffer.from([0, 255]).toString("base64"),
    })),
  );
  const result = await fetch(url);
  expect(result.status).toBe(201);
  expect(result.headers.get("x-many")).toBe("a, b");
  expect(result.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  expect(Buffer.from(await result.arrayBuffer())).toEqual(
    Buffer.from([0, 255]),
  );
});
it("derives platform-delivered API environment and rejects unresolved resources", () => {
  const platform = {
    auth_config: { issuers: [{ issuer: "example" }] },
    ingest_public_url: "https://ingest.test",
    public_api_url: "https://ui.test",
    functions: {
      api: {
        environment: {
          STORE: "$" + "{module.store.table_name}",
          LITERAL: "literal",
        },
        secrets: {},
        http: ["api"],
      },
    },
  };
  expect(
    functionEnvironment(platform, "api", {
      "${module.store.table_name}": "test-table",
    }),
  ).toEqual({
    STORE: "test-table",
    LITERAL: "literal",
    ERRTRAQ_AUTH_CONFIG: JSON.stringify(platform.auth_config),
    ERRTRAQ_PUBLIC_INGEST_URL: "https://ingest.test",
    ERRTRAQ_PUBLIC_API_URL: "https://ui.test",
  });
  expect(() => functionEnvironment(platform, "api", {})).toThrow(
    /Unresolved binding/,
  );
  // A function-served UI gets the shell ui-shell.tf rendered; ingest never does.
  const served = {
    ...platform,
    ui: { cdn: false },
    ui_config: { auth: "token" },
  };
  expect(
    functionEnvironment(
      served,
      "api",
      { "${module.store.table_name}": "test-table" },
      "<!doctype html>",
    ).ERRTRAQ_UI_SHELL,
  ).toBe("<!doctype html>");
});
it("uses the real CloudFront rewrite and forwards only API paths with origin Host", async () => {
  let seen;
  const api = await listen(
    createServer((req, res) => {
      seen = {
        url: req.url,
        host: req.headers.host,
        auth: req.headers.authorization,
      };
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    }),
  );
  const edge = await listen(
    await createEdgeRouter(
      "infra/modules/aws/lambda-app/tests/ui-build",
      api,
      "<!doctype html><title>rendered</title>",
    ),
  );
  const page = await fetch(`${edge}/project/deep`, {
    headers: { accept: "text/html" },
  });
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-cache");
  // The object static-site uploads in place of the unrendered file.
  expect(await page.text()).toBe("<!doctype html><title>rendered</title>");
  expect((await fetch(`${edge}/missing.js`)).status).toBe(404);
  expect(
    (await fetch(`${edge}/assets/index-abc123.js`)).headers.get(
      "cache-control",
    ),
  ).toContain("immutable");
  expect(
    (
      await fetch(`${edge}/api/0/test?x=1`, {
        headers: { authorization: "Bearer token" },
      })
    ).status,
  ).toBe(200);
  expect(seen).toEqual({
    url: "/api/0/test?x=1",
    host: new URL(api).host,
    auth: "Bearer token",
  });
});

it("resolves the actual generated Lambda module environment", async () => {
  const { generate } = await import("../../../packages/infra-gen/src/index.ts");
  const { default: stack } = await import("../../../stacks/aws-dynamodb-ui.ts");
  const built = generate(stack, {
    outputDirectory: "infra/generated/aws-dynamodb-ui",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: {
      ingest: "build/ingest.zip",
      api: "build/api.zip",
      consumer: "build/consumer.zip",
      cron: "build/cron.zip",
      record: "build/record.zip",
    },
    buildValues: {
      "ui-shell-template-sha256":
        "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
    },
  });
  if (built.kind !== "terraform") throw new Error("Expected Terraform");
  const platform = JSON.parse(built.files["main.tf.json"]).module.platform;
  const outputs = {
    "${module.store.table_name}": "local-store",
    "${module.blob.bucket_name}": "local-blob",
    "${var.ingest_public_url}": "http://127.0.0.1:1234",
  };
  // Behind CloudFront the shell is the uploaded object, never a function variable.
  expect(functionEnvironment(platform, "api", outputs, "shell")).toEqual({
    ERRTRAQ_STORE_TABLE: "local-store",
    ERRTRAQ_BLOB_BUCKET: "local-blob",
    ERRTRAQ_LOG_LEVEL: "info",
    ERRTRAQ_PUBLIC_INGEST_URL: "http://127.0.0.1:1234",
  });
  expect(platform.ui_config).toEqual({ auth: "token" });
});
