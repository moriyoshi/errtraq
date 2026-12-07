import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveSignedProxy } from "../../../packages/http/src/identity-proxy.ts";
import { JwksKeySource, verifyJwt } from "../../../packages/http/src/jwt.ts";
import { createAccessIdentity, createEdge } from "./access.mjs";
import { miniflareAssets, miniflareWorkers } from "./environment.mjs";

const audience = "a".repeat(64);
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

it("signs valid RS256 Access assertions with the production issuer, audience and header", async () => {
  const identity = createAccessIdentity("emulated", audience, () => now);
  const jwt = identity.assertion();
  const [header, payload] = jwt.split(".");
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject(
    {
      alg: "RS256",
      typ: "JWT",
    },
  );
  expect(
    JSON.parse(Buffer.from(payload, "base64url").toString()),
  ).toMatchObject({
    iss: "https://emulated.cloudflareaccess.com",
    aud: [audience],
    type: "app",
    email: "proxy@example.test",
    iat: now,
    exp: now + 300,
  });
  const resolved = resolveSignedProxy({
    kind: "signed",
    preset: "cloudflare-access",
    team: "emulated",
    audience,
    grants: [],
    jwks: identity.jwks,
  });
  expect(resolved.header).toBe("cf-access-jwt-assertion");
  // Without inline keys the preset reads the team's certs endpoint.
  expect(
    resolveSignedProxy({
      kind: "signed",
      preset: "cloudflare-access",
      team: "emulated",
      audience,
      grants: [],
    }).keys,
  ).toMatchObject({
    jwksUri: "https://emulated.cloudflareaccess.com/cdn-cgi/access/certs",
  });
  const source = new JwksKeySource({ jwks: identity.jwks });
  const rules = { ...resolved.rules, now: () => now };
  await expect(verifyJwt(jwt, source, rules)).resolves.toMatchObject({
    claims: { email: "proxy@example.test" },
  });
  await expect(
    verifyJwt(jwt, source, { ...rules, audience: "b".repeat(64) }),
  ).rejects.toThrow();
  await expect(
    verifyJwt(jwt, source, { ...rules, now: () => now + 1000 }),
  ).rejects.toThrow();
  // Another team's key never verifies this team's token.
  await expect(
    verifyJwt(
      jwt,
      new JwksKeySource({
        jwks: createAccessIdentity("emulated", audience).jwks,
      }),
      rules,
    ),
  ).rejects.toThrow();
});
it("replaces every forged Access header at the edge and forwards the request", async () => {
  const seen = [];
  const identity = createAccessIdentity("emulated", audience, () => now);
  const origin = await listen(
    createEdge(async (url, init) => {
      seen.push({ url, init });
      return new Response("ok", { headers: { "content-encoding": "gzip" } });
    }, identity),
  );
  const response = await fetch(`${origin}/api/0/?a=1`, {
    headers: {
      "cf-access-jwt-assertion": "forged",
      "cf-access-authenticated-user-email": "attacker",
      "x-other": "kept",
    },
  });
  expect(response.status).toBe(200);
  expect(seen[0].url).toBe(`${origin}/api/0/?a=1`);
  expect(
    seen[0].init.headers["cf-access-authenticated-user-email"],
  ).toBeUndefined();
  expect(seen[0].init.headers["x-other"]).toBe("kept");
  expect(seen[0].init.headers["cf-access-jwt-assertion"]).not.toBe("forged");
  await expect(
    verifyJwt(
      seen[0].init.headers["cf-access-jwt-assertion"],
      new JwksKeySource({ jwks: identity.jwks }),
      {
        algorithms: ["RS256"],
        issuer: identity.issuer,
        audience,
        now: () => now,
      },
    ),
  ).resolves.toBeTruthy();
  // Without an identity (the workers.dev route) nothing is signed or removed: a forged header
  // reaches the Worker, which has to refuse it.
  seen.length = 0;
  const direct = await listen(
    createEdge(async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 204 });
    }),
  );
  await fetch(`${direct}/`, {
    headers: { "cf-access-jwt-assertion": "forged" },
  });
  expect(seen[0].init.headers["cf-access-jwt-assertion"]).toBe("forged");
});
it("maps the generated module input to Miniflare Workers and the assets of the API Worker", async () => {
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/ui-cf-test-"));
  try {
    const identity = createAccessIdentity("emulated", audience, () => now);
    for (const [key, value] of Object.entries({
      ERRTRAQ_UI_CF_JWKS: JSON.stringify(identity.jwks),
      ERRTRAQ_UI_CF_ACCESS_JWKS: JSON.stringify(identity.jwks),
      ERRTRAQ_UI_CF_ACCESS_AUDIENCE: audience,
      ERRTRAQ_UI_CF_ACCESS: "1",
      ERRTRAQ_UI_CF_DIRECTORY: "/tmp/site",
    }))
      vi.stubEnv(key, value);
    const { default: stack } = await import("./stack.ts");
    const { generate } = await import(
      "../../../packages/infra-gen/src/index.ts"
    );
    const generated = generate(stack, {
      outputDirectory: "infra/generated/cf-ui",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: Object.fromEntries(
        ["ingest", "api", "consumer", "cron", "bootstrap"].map((id) => [
          id,
          `build/${id}/index.mjs`,
        ]),
      ),
      buildValues: {
        "ui-shell-template-sha256":
          "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
      },
    });
    if (generated.kind !== "terraform") throw new Error("Expected Terraform");
    const platform = JSON.parse(generated.files["main.tf.json"]).module
      .platform;
    const outputs = {
      "${module.store.database_id}": "store-db",
      "${module.kv.database_id}": "kv-db",
      "${module.blob.bucket_name}": "blob",
      '${module.queue.queues["shared"]["name"]}': "shared-queue",
      '${module.queue.queues["shared"]["dlq_name"]}': "shared-queue-dlq",
    };
    const source = resolve(temp, "workers");
    mkdirSync(resolve(source, "assets"), { recursive: true });
    writeFileSync(resolve(source, "index.html"), "<!doctype html>");
    const scripts = Object.fromEntries(
      Object.keys(platform.functions).map((id) => [id, `/build/${id}.mjs`]),
    );
    const workers = miniflareWorkers(
      platform,
      outputs,
      scripts,
      source,
      resolve(temp, "assets"),
      "<!doctype html><title>rendered</title>",
    );
    const byName = Object.fromEntries(
      workers.map((worker) => [worker.name, worker]),
    );
    // The Worker with assets is first: it is Miniflare's HTTP entry (the router).
    expect(workers[0].name).toBe("api");
    expect(byName.api.assets).toMatchObject({
      routerConfig: {
        has_user_worker: true,
        static_routing: {
          user_worker: ["/", "/index.html", "/api", "/api/*", "/_errtraq/*"],
        },
      },
      assetConfig: { not_found_handling: "none" },
    });
    expect(byName.api.bindings.ERRTRAQ_UI_SHELL).toBe(
      "<!doctype html><title>rendered</title>",
    );
    // Behind Access the UI is in proxy mode; the module renders the shell from this.
    expect(platform.ui_config).toEqual({ auth: "proxy" });
    for (const id of ["ingest", "consumer", "cron", "bootstrap"]) {
      expect(byName[id].assets).toBeUndefined();
      expect(byName[id].bindings).not.toHaveProperty("ERRTRAQ_UI_SHELL");
    }
    expect(
      readFileSync(resolve(temp, "assets/api/_headers"), "utf8"),
    ).toContain("frame-ancestors 'none'");
    expect(JSON.parse(byName.api.bindings.ERRTRAQ_AUTH_CONFIG)).toMatchObject({
      proxy: { preset: "cloudflare-access", audience, team: "emulated" },
    });
    expect(byName.ingest.bindings).not.toHaveProperty("ERRTRAQ_AUTH_CONFIG");
    // The Access hostname reaches the API Worker only; the emulated edge answers on 127.0.0.1.
    expect(JSON.parse(byName.api.bindings.ERRTRAQ_PROXY_HOSTNAMES)).toEqual([
      "127.0.0.1",
    ]);
    expect(byName.ingest.bindings).not.toHaveProperty(
      "ERRTRAQ_PROXY_HOSTNAMES",
    );
    expect(byName.api.d1Databases).toEqual({ ERRTRAQ_STORE_D1: "store-db" });
    expect(byName.consumer.queueConsumers).toHaveProperty("shared-queue");
    expect(byName.ingest.queueProducers).toEqual({
      ERRTRAQ_QUEUE_SHARED: "shared-queue",
    });
    expect(() =>
      miniflareWorkers(platform, {}, scripts, source, resolve(temp, "assets2")),
    ).toThrow(/Unresolved binding/);
    // Worker-first rules with a negation go to the asset side.
    expect(
      miniflareAssets(
        { run_worker_first: ["/api/*", "!/api/static/*"] },
        source,
        resolve(temp, "assets3"),
      ).routerConfig.static_routing,
    ).toEqual({ user_worker: ["/api/*"], asset_worker: ["/api/static/*"] });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
