import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { resolveSignedProxy } from "../../../packages/http/src/identity-proxy.ts";
import { JwksKeySource, verifyJwt } from "../../../packages/http/src/jwt.ts";
import { cloudRunEnvironment, mapUiMount } from "./environment.mjs";
import { createIapIdentity, createIapProxy } from "./iap.mjs";
import { startPubsubRelay } from "./pubsub-relay.mjs";

const audience =
  "/projects/123456789012/locations/europe-west1/services/gcp-ui-emulated-api";
const now = 1_800_000_000;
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
  vi.unstubAllEnvs();
  for (const server of servers.splice(0))
    await new Promise((done) => server.close(done));
});

it("signs valid ES256 IAP assertions with the production issuer, audience and identity", async () => {
  const identity = createIapIdentity(audience, () => now);
  const jwt = identity.assertion();
  const [header, payload, signature] = jwt.split(".");
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
    alg: "ES256",
    kid: "local-iap",
    typ: "JWT",
  });
  expect(Buffer.from(signature, "base64url")).toHaveLength(64);
  expect(
    JSON.parse(Buffer.from(payload, "base64url").toString()),
  ).toMatchObject({
    iss: "https://cloud.google.com/iap",
    aud: audience,
    email: "proxy@example.test",
    sub: "local-iap-user",
    iat: now,
    exp: now + 300,
  });
  const defaults = resolveSignedProxy({
    kind: "signed",
    preset: "google-iap",
    audience,
    grants: [],
    jwks: identity.jwks,
  });
  expect(defaults.header).toBe("x-goog-iap-jwt-assertion");
  expect(
    resolveSignedProxy({
      kind: "signed",
      preset: "google-iap",
      audience,
      grants: [],
    }).keys,
  ).toMatchObject({
    jwksUri: "https://www.gstatic.com/iap/verify/public_key-jwk",
  });
  const source = new JwksKeySource({ jwks: identity.jwks });
  await expect(
    verifyJwt(jwt, source, { ...defaults.rules, now: () => now }),
  ).resolves.toMatchObject({ claims: { email: "proxy@example.test" } });
  await expect(
    verifyJwt(jwt, source, {
      ...defaults.rules,
      audience: "wrong",
      now: () => now,
    }),
  ).rejects.toThrow();
  await expect(
    verifyJwt(jwt, source, { ...defaults.rules, now: () => now + 1000 }),
  ).rejects.toThrow();
});
it("replaces a forged IAP assertion and forwards the request", async () => {
  let seen;
  const upstream = await listen(
    createServer((req, res) => {
      seen = {
        assertion: req.headers["x-goog-iap-jwt-assertion"],
        path: req.url,
        email: req.headers["x-goog-authenticated-user-email"],
      };
      res.writeHead(200).end("ok");
    }),
  );
  const identity = createIapIdentity(audience, () => now);
  const origin = await listen(createIapProxy(upstream, identity));
  expect(
    (
      await fetch(`${origin}/api/0/?a=1`, {
        headers: {
          "x-goog-iap-jwt-assertion": "forged",
          "x-goog-authenticated-user-email": "attacker",
        },
      })
    ).status,
  ).toBe(200);
  expect(seen).toMatchObject({ path: "/api/0/?a=1", email: undefined });
  expect(seen.assertion).not.toBe("forged");
  await expect(
    verifyJwt(seen.assertion, new JwksKeySource({ jwks: identity.jwks }), {
      algorithms: ["ES256"],
      issuer: "https://cloud.google.com/iap",
      audience,
      now: () => now,
    }),
  ).resolves.toBeTruthy();
  expect(() => createIapProxy("https://example.com", identity)).toThrow(
    /loopback/,
  );
});
it("matches the generated Cloud Run environment and fills the IAP audience", async () => {
  const identity = createIapIdentity(audience, () => now);
  for (const [key, value] of Object.entries({
    ERRTRAQ_UI_GCP_JWKS: JSON.stringify(identity.jwks),
    ERRTRAQ_UI_GCP_IAP_JWKS: JSON.stringify(identity.jwks),
    ERRTRAQ_UI_GCP_IAP: "1",
    ERRTRAQ_UI_GCP_DIRECTORY: "/tmp/site",
    ERRTRAQ_UI_GCP_GCS: "http://127.0.0.1:1234",
    ERRTRAQ_UI_GCP_INGEST: "http://127.0.0.1:1235",
  }))
    vi.stubEnv(key, value);
  const { default: stack } = await import("./stack.ts");
  const { generate } = await import("../../../packages/infra-gen/src/index.ts");
  const generated = generate(stack, {
    outputDirectory: "infra/generated/gcp-ui",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: {
      api: "build/api/index.mjs",
      ingest: "build/ingest/index.mjs",
      consumer: "build/consumer/index.mjs",
      cron: "build/cron/index.mjs",
    },
    buildValues: {
      "ui-shell-template-sha256":
        "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
    },
  });
  if (generated.kind !== "terraform") throw new Error("Expected Terraform");
  const platform = JSON.parse(generated.files["main.tf.json"]).module.platform;
  const outputs = {
    "${module.blob.bucket_name}": "bucket",
    "${module.store.database_id}": "(default)",
    "${module.kv.database_id}": "(default)",
    '${module.queue.queues["shared"]["topic"]}': "topic",
    '${module.queue.queues["shared"]["subscription"]}': "subscription",
  };
  const api = cloudRunEnvironment(
    platform,
    "api",
    outputs,
    "123456789012",
    "<!doctype html><title>rendered</title>",
  );
  expect(api).toMatchObject({
    ERRTRAQ_BLOB_BUCKET: "bucket",
    ERRTRAQ_STORE_DATABASE: "(default)",
    ERRTRAQ_UI_DIR: "/app/ui",
    ERRTRAQ_UI_SHELL: "<!doctype html><title>rendered</title>",
    ERRTRAQ_PUBLIC_INGEST_URL: "http://127.0.0.1:1235",
  });
  // Behind IAP the UI is in proxy mode; the module renders the shell from this.
  expect(platform.ui_config).toEqual({ auth: "proxy" });
  expect(JSON.parse(api.ERRTRAQ_AUTH_CONFIG)).toMatchObject({
    proxy: { preset: "google-iap", audience, jwks: identity.jwks },
  });
  expect(mapUiMount(api, "/local/site").ERRTRAQ_UI_DIR).toBe("/local/site");
  const consumer = cloudRunEnvironment(
    platform,
    "consumer",
    outputs,
    "123456789012",
    "x",
  );
  expect(consumer).not.toHaveProperty("ERRTRAQ_AUTH_CONFIG");
  expect(consumer).not.toHaveProperty("ERRTRAQ_UI_SHELL");
  expect(() =>
    cloudRunEnvironment(platform, "api", {}, "123456789012"),
  ).toThrow(/Unresolved binding/);
});

it("relays container-local Pub/Sub deliveries only to the loopback consumer", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  const fetchStub = vi.fn(async () => new Response(null, { status: 204 }));
  let sent = "";
  child.stdin.on("data", (chunk) => {
    sent += chunk;
  });
  child.stdin.on("finish", () => {
    child.exitCode = 0;
    child.emit("exit", 0);
  });
  const start = startPubsubRelay("owned-container", 9876, {
    spawn: () => child,
    fetch: fetchStub,
  });
  await new Promise((done) => setImmediate(done));
  child.stdout.write(`${JSON.stringify({ type: "ready", port: 8765 })}\n`);
  const relay = await start;
  expect(relay.port).toBe(8765);
  child.stdout.write(
    `${JSON.stringify({ type: "delivery", id: "one", path: "/_errtraq/push/shared", contentType: "application/json", body: Buffer.from("payload").toString("base64") })}\n`,
  );
  await vi.waitFor(() => expect(sent).toContain('"status":204'));
  expect(fetchStub).toHaveBeenCalledWith(
    "http://127.0.0.1:9876/_errtraq/push/shared",
    expect.objectContaining({ method: "POST", body: Buffer.from("payload") }),
  );
  await relay.close();
});
