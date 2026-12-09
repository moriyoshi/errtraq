import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapProject,
  createJwkTokenSigner,
  generateErrtraqKeyPair,
} from "@moriyoshi/errtraq-core";
import type { DeployedPlan, Logger } from "@moriyoshi/errtraq-core/runtime";
import {
  createTestAuth,
  DeterministicIdGen,
  FakeClock,
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { createRoleRuntime } from "./app.js";
import { parseEntryMode, runRole } from "./entry.js";
import { createEnvSecretSource } from "./secrets.js";

const silent = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  const write = (level: string) => (message: string, fields?: unknown) => {
    lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  };
  return {
    lines,
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  } as Logger & { lines: string[] };
};
/** A plan whose four ports are in-memory adapters, so the entry runs without a cluster. */
function fixture() {
  const instances = {
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
    kv: new MemoryKV(),
    queue: new MemoryQueue(),
  };
  const kinds = ["store", "blob", "kv", "queue"] as const;
  const plan: DeployedPlan = {
    recordMode: "direct",
    variables: undefined,
    selections: kinds.map((kind) => ({
      path: kind,
      id: `memory-${kind}`,
      kind,
      runtimeModule: `memory-${kind}`,
      config: {},
      dependsOn: {},
      bindings: [],
    })),
    topics: {},
    queueConsumers: [],
  };
  const modules = Object.fromEntries(
    kinds.map((kind) => [`memory-${kind}`, { create: () => instances[kind] }]),
  );
  return {
    instances,
    plan,
    modules,
    kinds: Object.fromEntries(kinds.map((kind) => [kind, kind])),
  };
}
const run = async (
  argv: string[],
  environment: Record<string, string> = {},
  roles: ("cron" | "bootstrap")[] = ["cron"],
) => {
  const f = fixture();
  const logger = silent();
  const codes: number[] = [];
  await runRole({
    stackName: "errtraq-test",
    plan: f.plan,
    modules: f.modules,
    kinds: f.kinds,
    roles,
    http: [],
    argv,
    environment,
    logger,
    exit: (code) => codes.push(code),
  });
  return { ...f, logger, codes };
};

describe("entry modes", () => {
  it("parses --job and --bootstrap, and refuses what it does not know", () => {
    expect(parseEntryMode([])).toEqual({ kind: "serve" });
    expect(parseEntryMode(["--job", "staged-recovery"])).toEqual({
      kind: "job",
      name: "staged-recovery",
    });
    expect(parseEntryMode(["--bootstrap"])).toEqual({ kind: "bootstrap" });
    expect(() => parseEntryMode(["--job"])).toThrow("job name");
    expect(() => parseEntryMode(["--job", "Bad Name"])).toThrow("job name");
    expect(() => parseEntryMode(["--job", "x", "--bootstrap"])).toThrow(
      "exclusive",
    );
    expect(() => parseEntryMode(["--verbose"])).toThrow("Unknown argument");
  });
  it("exits 64 on bad arguments, before touching any adapter", async () => {
    const { codes } = await run(["--bogus"]);
    expect(codes).toEqual([64]);
  });
});

describe("--job", () => {
  it("runs one cron job and exits 0", async () => {
    const { codes, logger } = await run(["--job", "staged-recovery"]);
    expect(codes).toEqual([0]);
    expect(logger.lines.join("\n")).not.toContain("Job failed");
  });
  it("runs the housekeeping sweep without an archive", async () => {
    expect((await run(["--job", "retention"])).codes).toEqual([0]);
    expect((await run(["--job", "bundle-cleanup"])).codes).toEqual([0]);
  });
  it("exits non-zero for a job this function does not host, so the CronJob retries", async () => {
    const { codes, logger } = await run(["--job", "archive-planner"]);
    expect(codes).toEqual([1]);
    expect(logger.lines.join("\n")).toContain("Job failed");
  });
  it("exits non-zero when an adapter fails to construct, naming the class only", async () => {
    const f = fixture();
    const logger = silent();
    const codes: number[] = [];
    await runRole({
      stackName: "x",
      plan: f.plan,
      modules: {
        ...f.modules,
        "memory-queue": {
          create: () => {
            throw new Error("connect postgres://user:hunter2@db/prod failed");
          },
        },
      },
      kinds: f.kinds,
      roles: ["cron"],
      http: [],
      argv: ["--job", "retention"],
      environment: {},
      logger,
      exit: (code) => codes.push(code),
    });
    expect(codes).toEqual([1]);
    expect(logger.lines.join("\n")).not.toContain("hunter2");
  });
});

describe("--bootstrap", () => {
  const environment = {
    ERRTRAQ_BOOTSTRAP_SECRET_NAME: "errtraq-bootstrap",
    ERRTRAQ_BOOTSTRAP_ORG_SLUG: "acme",
    ERRTRAQ_BOOTSTRAP_PROJECT_SLUG: "web",
    ERRTRAQ_PUBLIC_INGEST_URL: "https://ingest.example.com",
  };
  it("migrates, creates the org, project and DSN key once, and logs no DSN", async () => {
    const first = await run(["--bootstrap"], environment, ["bootstrap"]);
    expect(first.codes).toEqual([0]);
    const stored = await first.instances.store.kv.get(
      "bootstrap/errtraq-bootstrap",
    );
    expect(stored).toContain("https://");
    const dsn = (JSON.parse(stored ?? "{}") as { dsn: string }).dsn;
    expect(dsn).toMatch(/^https:\/\/[0-9a-f]+@ingest\.example\.com\//);
    const publicKey = new URL(dsn).username;
    expect(first.logger.lines.join("\n")).not.toContain(publicKey);
    expect(first.logger.lines.join("\n")).toContain(
      "Remote bootstrap complete",
    );
    const located = first.logger.lines.find((line) =>
      line.includes("Bootstrap DSN stored"),
    );
    expect(located).toContain("kv:bootstrap/errtraq-bootstrap");
    expect(located).toContain("/api/0/projects/acme/web/keys/");
  });
  it("fails closed without its configuration or with a non-HTTPS origin", async () => {
    expect((await run(["--bootstrap"], {}, ["bootstrap"])).codes).toEqual([1]);
    expect(
      (
        await run(
          ["--bootstrap"],
          {
            ...environment,
            ERRTRAQ_PUBLIC_INGEST_URL: "http://ingest.example.com",
          },
          ["bootstrap"],
        )
      ).codes,
    ).toEqual([1]);
  });
  it("is idempotent across runs of the same store", async () => {
    const f = fixture();
    const go = async () => {
      const codes: number[] = [];
      await runRole({
        stackName: "errtraq-test",
        plan: f.plan,
        modules: f.modules,
        kinds: f.kinds,
        roles: ["bootstrap"],
        http: [],
        argv: ["--bootstrap"],
        environment,
        logger: silent(),
        exit: (code) => codes.push(code),
      });
      return codes;
    };
    expect(await go()).toEqual([0]);
    // The vault lives in the durable group, served by the store's KV facet.
    const before = await f.instances.store.kv.get(
      "bootstrap/errtraq-bootstrap",
    );
    expect(before).not.toBeNull();
    expect(await go()).toEqual([0]);
    expect(await f.instances.store.kv.get("bootstrap/errtraq-bootstrap")).toBe(
      before,
    );
  });
});

describe("role runtime", () => {
  it("reports readiness from the backends and caches it briefly", async () => {
    const f = fixture();
    let calls = 0;
    const kv = {
      ...f.instances.kv,
      get: async (key: string) => {
        calls += 1;
        return f.instances.kv.get(key);
      },
    };
    const runtime = createRoleRuntime({
      roles: ["cron"],
      http: [],
      adapters: { ...f.instances, kv: kv as never },
      logger: silent(),
    });
    expect(await runtime.ready()).toBe(true);
    expect(await runtime.ready()).toBe(true);
    expect(calls).toBe(1);
    const failing = createRoleRuntime({
      roles: ["cron"],
      http: [],
      adapters: {
        ...f.instances,
        blob: {
          head: async () => {
            throw new Error("unreachable");
          },
        } as never,
      },
      logger: silent(),
    });
    expect(await failing.ready()).toBe(false);
  });
  it("probes an ingest-only workload by key lookup, so its database user needs no other table", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = {
      projects: {
        getKey: async () => {
          calls.push("getKey");
          return null;
        },
        list: async () => {
          calls.push("list");
          return { items: [], nextCursor: null };
        },
      },
    };
    const ready = (roles: ("ingest" | "api")[]) =>
      createRoleRuntime({
        roles,
        http: [],
        adapters: { ...f.instances, store: store as never },
        logger: silent(),
      }).ready();
    expect(await ready(["ingest"])).toBe(true);
    expect(calls).toEqual(["getKey"]);
    expect(await ready(["ingest", "api"])).toBe(true);
    expect(calls).toEqual(["getKey", "list"]);
  });
  it("probes the blob store under a delivered blob purpose and names the failing backend", async () => {
    // The S3 adapter refuses keys outside its purposes (envelopes/, cron/, ...) with
    // BlobAccessDeniedError, which kept every pod unready on a real cluster.
    const purposes = [
      "envelopes/",
      "payloads/",
      "artifacts/",
      "archive-overflow/",
      "cron/",
      "subject-index/",
      "erasure/",
    ];
    const f = fixture();
    const heads: string[] = [];
    const warnings: Array<[string, Record<string, unknown> | undefined]> = [];
    const logger = {
      ...silent(),
      warn: (m: string, x?: Record<string, unknown>) => warnings.push([m, x]),
    };
    const runtime = createRoleRuntime({
      roles: ["cron"],
      http: [],
      adapters: {
        ...f.instances,
        blob: {
          head: async (key: string) => {
            heads.push(key);
            if (!purposes.some((p) => key.startsWith(p)))
              throw Object.assign(new Error("denied"), {
                name: "BlobAccessDeniedError",
              });
            return null;
          },
        } as never,
      },
      logger,
    });
    expect(await runtime.ready()).toBe(true);
    expect(heads).toHaveLength(1);
    const broken = createRoleRuntime({
      roles: ["cron"],
      http: [],
      adapters: {
        ...f.instances,
        blob: {
          head: async () => {
            throw new Error("unreachable");
          },
        } as never,
      },
      logger,
    });
    expect(await broken.ready()).toBe(false);
    expect(warnings).toEqual([
      ["Readiness probe failed", expect.objectContaining({ backend: "blob" })],
    ]);
  });
  it("serves only the public routes and pulls only when a role consumes", async () => {
    const f = fixture();
    const api = createRoleRuntime({
      roles: ["api"],
      http: ["api"],
      adapters: f.instances,
      logger: silent(),
    });
    expect(api.pull).toBeUndefined();
    // Probes are answered by the platform's own listener, so the public app has no /health.
    expect((await api.fetch?.(new Request("http://x/health")))?.status).toBe(
      404,
    );
    const consumer = createRoleRuntime({
      roles: ["consumer"],
      http: [],
      adapters: f.instances,
      logger: silent(),
    });
    expect(consumer.fetch).toBeUndefined();
    expect(typeof consumer.pull).toBe("function");
    const abort = new AbortController();
    abort.abort();
    await consumer.pull?.(abort.signal);
  });
  it("refuses roles it cannot host here", () => {
    const f = fixture();
    expect(() =>
      createRoleRuntime({
        roles: ["archive"],
        http: [],
        adapters: f.instances,
        logger: silent(),
      }),
    ).toThrow("Archive adapters are missing");
    expect(() =>
      createRoleRuntime({
        roles: ["notifier"],
        http: [],
        adapters: f.instances,
        logger: silent(),
      }),
    ).toThrow("needs the stack's alerts");
  });
});

describe("secret source", () => {
  it("reads an environment variable or a mounted file, and never echoes the name", async () => {
    const source = createEnvSecretSource(
      { ERRTRAQ_KEY: "from-env" },
      undefined,
    );
    expect(await source.read("ERRTRAQ_KEY")).toBe("from-env");
    await expect(source.read("ERRTRAQ_MISSING")).rejects.toThrow(
      /^Unable to read secret$/,
    );
    await expect(source.read("not an env name")).rejects.toThrow(
      /^Unable to read secret$/,
    );
  });
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = netServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

describe("serving", () => {
  it("answers probes on their own port, serves the public app on another, and stops on SIGTERM", async () => {
    const f = fixture();
    const port = await freePort();
    const healthPort = await freePort();
    const codes: number[] = [];
    const exited = new Promise<void>((resolve) => {
      void runRole({
        stackName: "x",
        plan: f.plan,
        modules: f.modules,
        kinds: f.kinds,
        roles: ["ingest"],
        http: ["ingest"],
        argv: [],
        environment: {
          ERRTRAQ_HOST: "127.0.0.1",
          ERRTRAQ_PORT: String(port),
          ERRTRAQ_HEALTH_PORT: String(healthPort),
        },
        logger: silent(),
        exit: (code) => {
          codes.push(code);
          resolve();
        },
      });
    });
    const get = async (target: number, path: string) => {
      for (let attempt = 0; attempt < 50; attempt += 1)
        try {
          return await fetch(`http://127.0.0.1:${target}${path}`);
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      throw new Error("server did not start");
    };
    expect((await get(healthPort, "/health")).status).toBe(200);
    expect((await get(healthPort, "/ready")).status).toBe(200);
    expect((await get(healthPort, "/api/0/projects")).status).toBe(404);
    // The public listener never serves the probes.
    expect((await get(port, "/health")).status).toBe(404);
    process.emit("SIGTERM");
    await exited;
    expect(codes).toEqual([0]);
  });
  it("a pull worker keeps the heartbeat file the liveness probe reads", async () => {
    const f = fixture();
    const healthPort = await freePort();
    const directory = await mkdtemp(join(tmpdir(), "errtraq-k8s-"));
    const heartbeatFile = join(directory, "alive");
    const codes: number[] = [];
    const exited = new Promise<void>((resolve) => {
      void runRole({
        stackName: "x",
        plan: f.plan,
        modules: f.modules,
        kinds: f.kinds,
        roles: ["consumer"],
        http: [],
        argv: [],
        heartbeatFile,
        environment: {
          ERRTRAQ_HOST: "127.0.0.1",
          ERRTRAQ_HEALTH_PORT: String(healthPort),
        },
        logger: silent(),
        exit: (code) => {
          codes.push(code);
          resolve();
        },
      });
    });
    for (
      let attempt = 0;
      attempt < 50 && !existsSync(heartbeatFile);
      attempt += 1
    )
      await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(heartbeatFile)).toBe(true);
    process.emit("SIGTERM");
    await exited;
    expect(codes).toEqual([0]);
    await rm(directory, { recursive: true, force: true });
  });
});

describe("the issuer workload", () => {
  /** A plan with one `signer` selection and no store, queue, blob or KV: what the issuer holds. */
  async function issuerFixture(apiKeyIds?: string[]) {
    const key = await generateErrtraqKeyPair();
    const client = await generateErrtraqKeyPair();
    const signer = {
      ...(await createJwkTokenSigner(key.privateJwk)),
      publicJwk: key.publicJwks.keys[0],
    };
    const plan: DeployedPlan = {
      recordMode: "direct",
      variables: undefined,
      selections: [
        {
          path: "signer",
          id: "fake-signer",
          kind: "signer",
          runtimeModule: "fake-signer",
          config: {},
          dependsOn: {},
          bindings: [],
        },
      ],
      topics: {},
      queueConsumers: [],
    };
    const config = JSON.stringify({
      issuer: "errtraq:test",
      audience: "errtraq",
      apiMaxLifetimeSec: 86_400,
      tokenIssuer: {
        publicUrl: "https://tokens.example.com",
        clients: [
          {
            id: "bot",
            org: "acme",
            scopes: ["event:write"],
            auth: { method: "private_key_jwt", jwks: client.publicJwks },
          },
        ],
      },
      ...(apiKeyIds ? { apiKeyIds } : {}),
    });
    return {
      kid: signer.kid,
      plan,
      config,
      modules: { "fake-signer": { create: () => signer } },
    };
  }
  const start = async (
    f: Awaited<ReturnType<typeof issuerFixture>>,
    environment: Record<string, string>,
  ) => {
    const port = await freePort();
    const healthPort = await freePort();
    const codes: number[] = [];
    const logger = silent();
    const exited = new Promise<void>((resolve) => {
      void runRole({
        stackName: "x",
        plan: f.plan,
        modules: f.modules,
        kinds: { signer: "signer" },
        roles: ["issuer"],
        http: ["issuer"],
        argv: [],
        environment: {
          ERRTRAQ_HOST: "127.0.0.1",
          ERRTRAQ_PORT: String(port),
          ERRTRAQ_HEALTH_PORT: String(healthPort),
          ...environment,
        },
        logger,
        exit: (code) => {
          codes.push(code);
          resolve();
        },
      });
    });
    return { port, healthPort, codes, logger, exited };
  };
  const get = async (target: number, path: string) => {
    for (let attempt = 0; attempt < 50; attempt += 1)
      try {
        return await fetch(`http://127.0.0.1:${target}${path}`);
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    throw new Error("server did not start");
  };
  it("serves the issuer on the public port from the signer alone, ready without any backend", async () => {
    const f = await issuerFixture();
    const server = await start(f, { ERRTRAQ_ISSUER_CONFIG: f.config });
    expect((await get(server.healthPort, "/ready")).status).toBe(200);
    const jwks = await get(server.port, "/.well-known/jwks.json");
    expect(jwks.status).toBe(200);
    const body = (await jwks.json()) as { keys: { kid: string }[] };
    expect(body.keys.map((key) => key.kid)).toEqual([f.kid]);
    // No API or ingest route on the issuer's origin.
    expect((await get(server.port, "/api/0/projects/")).status).toBe(404);
    expect((await get(server.port, "/api/1/envelope/")).status).toBe(404);
    process.emit("SIGTERM");
    await server.exited;
    expect(server.codes).toEqual([0]);
  });
  it("exits when the delivered settings are missing or the API does not trust the signer", async () => {
    const f = await issuerFixture();
    const missing = await start(f, {});
    await missing.exited;
    expect(missing.codes).toEqual([1]);
    const untrusted = await issuerFixture(["some-other-key"]);
    const refused = await start(untrusted, {
      ERRTRAQ_ISSUER_CONFIG: untrusted.config,
    });
    await refused.exited;
    expect(refused.codes).toEqual([1]);
    expect(refused.logger.lines.join("\n")).toContain("Initialization failed");
  });
});

describe("the release workload (R2b)", () => {
  const send = async (
    runtime: { fetch?: (request: Request) => Promise<Response> },
    headers: Record<string, string>,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    (await runtime.fetch?.(
      new Request(`http://x${path}`, {
        method,
        headers: { ...headers, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )) as Response;
  async function setup() {
    const f = fixture();
    await bootstrapProject({
      store: f.instances.store,
      kv: new MemoryKV(new FakeClock()),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "web",
    });
    const ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
    const headers = await ta.headers("org", ["release:write", "event:read"]);
    return { f, ta, headers };
  }
  it("serves the release surface and whoami, and 404s everything else", async () => {
    const { f, ta, headers } = await setup();
    const release = createRoleRuntime({
      roles: ["release"],
      http: ["release"],
      adapters: f.instances,
      auth: ta.settings,
      logger: silent(),
    });
    expect(release.pull).toBeUndefined();
    expect((await send(release, headers, "GET", "/api/0/")).status).toBe(200);
    expect(
      (await send(release, headers, "GET", "/api/0/projects/org/web/keys/"))
        .status,
    ).toBe(404);
    expect(
      (await send(release, headers, "POST", "/api/1/envelope/", {})).status,
    ).toBe(404);
    expect(
      (
        await send(
          release,
          headers,
          "POST",
          "/api/0/organizations/org/releases/",
          {
            version: "1.0.0",
            projects: ["web"],
          },
        )
      ).status,
    ).toBe(201);
    expect(await release.ready()).toBe(true);
    expect(() =>
      createRoleRuntime({
        roles: ["release"],
        http: ["release"],
        adapters: {},
        logger: silent(),
      }),
    ).toThrow("Release adapters are missing");
  });
  it("makes the API refuse release writes, naming the origin when it is known", async () => {
    const { f, ta, headers } = await setup();
    const path = "/api/0/organizations/org/releases/";
    const api = (extra: { releaseUrl?: string; releaseElsewhere?: boolean }) =>
      createRoleRuntime({
        roles: ["api"],
        http: ["api"],
        adapters: f.instances,
        auth: ta.settings,
        logger: silent(),
        ...extra,
      });
    const named = await send(
      api({
        releaseUrl: "https://releases.example.test",
        releaseElsewhere: true,
      }),
      headers,
      "POST",
      path,
      { version: "2.0.0", projects: ["web"] },
    );
    expect(named.status).toBe(403);
    expect(await named.text()).toContain("https://releases.example.test");
    // Deployed role but no URL known: still refused.
    const unnamed = await send(
      api({ releaseElsewhere: true }),
      headers,
      "POST",
      path,
      { version: "2.0.1", projects: ["web"] },
    );
    expect(unnamed.status).toBe(403);
    // Reads keep working; without the role the API serves the surface itself.
    expect(
      (await send(api({ releaseElsewhere: true }), headers, "GET", path))
        .status,
    ).toBe(200);
    expect(
      (
        await send(api({}), headers, "POST", path, {
          version: "2.0.2",
          projects: ["web"],
        })
      ).status,
    ).toBe(201);
  });
  it("derives releaseElsewhere from the plan and the origin from the environment", async () => {
    const { f, ta, headers } = await setup();
    const port = await freePort();
    const healthPort = await freePort();
    const codes: number[] = [];
    const exited = new Promise<void>((resolve) => {
      void runRole({
        stackName: "x",
        plan: { ...f.plan, release: true },
        modules: f.modules,
        kinds: f.kinds,
        roles: ["api"],
        http: ["api"],
        argv: [],
        environment: {
          ERRTRAQ_HOST: "127.0.0.1",
          ERRTRAQ_PORT: String(port),
          ERRTRAQ_HEALTH_PORT: String(healthPort),
          ERRTRAQ_AUTH_CONFIG: JSON.stringify(ta.settings),
          ERRTRAQ_RELEASE_URL: "https://releases.example.test",
        },
        logger: silent(),
        exit: (code) => {
          codes.push(code);
          resolve();
        },
      });
    });
    let response: Response | undefined;
    for (let attempt = 0; attempt < 50 && !response; attempt += 1)
      try {
        response = await fetch(
          `http://127.0.0.1:${port}/api/0/organizations/org/releases/`,
          {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ version: "3.0.0", projects: ["web"] }),
          },
        );
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    expect(response?.status).toBe(403);
    expect(await response?.text()).toContain("https://releases.example.test");
    process.emit("SIGTERM");
    await exited;
    expect(codes).toEqual([0]);
  });
});
