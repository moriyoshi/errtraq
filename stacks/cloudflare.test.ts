import {
  icebergArchive,
  r2CatalogArchive,
} from "@moriyoshi/errtraq-archive-iceberg/stack";
import {
  deriveDeployment,
  type ResolvedStack,
  resolveStack,
  type StackConfig,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import stack, { ACCOUNT_ID, exposure, ZONE_ID } from "./cloudflare.ts";
import archive from "./cloudflare-archive.ts";
import bootstrap from "./cloudflare-bootstrap.ts";
import erasure from "./cloudflare-erasure.ts";
import perTopic from "./cloudflare-per-topic.ts";
import ui from "./cloudflare-ui.ts";

const names = (items: { binding: { name: string } }[]) =>
  items.map((item) => item.binding.name).sort();
const fn = (view: ReturnType<typeof deriveDeployment>, id: string) => {
  const found = view.functions.find((item) => item.id === id);
  if (!found) throw new Error(`No function ${id}`);
  return found;
};
const options = (view: ReturnType<typeof deriveDeployment>) => ({
  outputDirectory: "infra/generated/example",
  modulesDirectory: "infra/modules",
  generationEnv: {},
  artifactPaths: Object.fromEntries(
    view.functions.map((item) => [item.id, `build/${item.id}.mjs`]),
  ),
  buildValues: {
    "ui-shell-template-sha256": "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
  },
});
/** Messages of the issues validation reports for a variant of the base stack. */
function issues(change: (base: StackConfig) => Partial<StackConfig>): string[] {
  const base = Object.fromEntries(Object.entries(stack)) as StackConfig;
  return validateStack({ ...base, ...change(base) }).map(
    (issue) => `${issue.path}: ${issue.message}`,
  );
}
describe("the Cloudflare example stack", () => {
  const view = deriveDeployment(stack);
  it("validates, records directly and has one Worker per role", () => {
    expect(stack.recordMode).toBe("direct");
    expect(view.functions.map((item) => item.id).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
    ]);
    expect(issues(() => ({}))).toEqual([]);
  });
  it("delivers the resource bindings by name, whole-resource, to the Workers that need them", () => {
    expect(names(fn(view, "ingest").platformBindings)).toEqual([
      "ERRTRAQ_BLOB_R2",
      "ERRTRAQ_KV_D1",
      "ERRTRAQ_QUEUE_SHARED",
      "ERRTRAQ_STORE_D1",
    ]);
    expect(names(fn(view, "api").platformBindings)).toEqual([
      "ERRTRAQ_BLOB_R2",
      "ERRTRAQ_STORE_D1",
    ]);
    expect(names(fn(view, "consumer").platformBindings)).toEqual([
      "ERRTRAQ_BLOB_R2",
      "ERRTRAQ_STORE_D1",
    ]);
    expect(names(fn(view, "cron").platformBindings)).toEqual([
      "ERRTRAQ_BLOB_R2",
      "ERRTRAQ_BLOB_R2_SUBJECT_INDEX",
      "ERRTRAQ_QUEUE_SHARED",
      "ERRTRAQ_STORE_D1",
    ]);
    // The grants are reported as whole-binding access, never as a scoped policy.
    for (const item of view.functions) {
      expect(item.policies).toEqual([]);
      expect(item.bindingGrants?.length).toBeGreaterThan(0);
      for (const grant of item.bindingGrants ?? [])
        expect(grant.enforcement).toBe("whole-binding");
    }
  });
  it("attaches the queue consumer with the event-source name and validated extras", () => {
    expect(
      fn(view, "consumer").envBindings.map((b) => b.binding.name),
    ).toContain("ERRTRAQ_QUEUE_SOURCE_SHARED");
    const triggers = view.triggers.filter((item) => item.kind === "queue");
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      functionId: "consumer",
      physical: "shared",
      topics: ["ingest"],
      settings: {
        batchSize: 10,
        dlq: { enabled: true, maxReceiveCount: 5 },
        extras: { maxBatchWaitSec: 5, maxDeliveryAttempts: 5 },
      },
    });
  });
  it("schedules the function-platform jobs on the cron Worker", () => {
    expect(
      view.triggers.flatMap((item) =>
        item.kind === "cron" ? [`${item.functionId}:${item.name}`] : [],
      ),
    ).toEqual([
      "cron:staged-recovery",
      "cron:bundle-cleanup",
      "cron:retention",
      "cron:project-delete",
    ]);
  });
  it("rejects grouped recording: Cloudflare Queues give no ordering", () => {
    expect(issues(() => ({ recordMode: "grouped" })).join("\n")).toMatch(
      /grouped/i,
    );
  });
  it("rejects the DuckDB archive: it needs Node, and a Worker has no engine", () => {
    const found = issues(() => ({
      archive: icebergArchive({
        catalog: { uri: "http://catalog.invalid", warehouse: "w" },
        engine: {},
      } as never),
    })).join("\n");
    expect(found).toMatch(/runtime workers/);
  });
  it("rejects a queue trigger extra the platform does not own", () => {
    const found = issues((base) => ({
      queue: {
        ...base.queue,
        infra: {
          ...base.queue.infra,
          topics: {
            ...(base.queue.infra.topics as NonNullable<
              typeof base.queue.infra.topics
            >),
            settings: {
              shared: { extras: { maxBatchWaitSec: 5, surprise: true } },
            },
          },
        },
      },
    })).join("\n");
    expect(found).toContain("Invalid or unsupported queue trigger extras");
  });
  it("rejects a stack name that leaves no room for the script name", () => {
    expect(issues(() => ({ name: "n".repeat(41) })).join("\n")).toContain(
      "name",
    );
  });
  it("rejects an adapter binding that collides with a platform name", () => {
    const found = issues((base) => ({
      blob: {
        ...base.blob,
        infra: {
          ...base.blob.infra,
          bindings: [
            {
              name: "ERRTRAQ_BOOTSTRAP_TOKEN",
              kind: "env",
              purpose: "primary",
              value: "x",
            },
          ],
        },
      },
    }));
    expect(found.join("\n")).toContain("Reserved binding name");
  });
});
describe("Cloudflare platform configuration", () => {
  const build = (config: Record<string, unknown>) =>
    cloudflare({ accountId: ACCOUNT_ID, exposure, ...config } as never);
  it("requires an exposure for every HTTP role, and the Workers it names", () => {
    expect(() => cloudflare({ accountId: ACCOUNT_ID })).toThrow(
      /exposure\.ingest is required/,
    );
    expect(() => build({ exposure: { ingest: exposure.ingest } })).toThrow(
      /exposure\.api is required/,
    );
    expect(() =>
      build({ exposure: { ...exposure, bootstrap: exposure.api } }),
    ).toThrow(/needs the bootstrap role/);
  });
  it("rejects roles and settings Cloudflare cannot honour", () => {
    expect(() => build({ roles: ["ingest", "record"] })).toThrow();
    expect(() => build({ settings: { api: { memoryMb: 512 } } })).toThrow();
    expect(() => build({ settings: { api: { cpuMs: 0 } } })).toThrow();
    expect(() => build({ unknown: true })).toThrow();
  });
  it("makes two HTTP roles that share a Worker agree on their exposure", () => {
    expect(() => build({ split: ["consumer", "cron"] })).toThrow(
      /same exposure/,
    );
    expect(() =>
      build({
        split: ["consumer", "cron"],
        exposure: { ingest: exposure.api, api: exposure.api },
      }),
    ).not.toThrow();
  });
  it("accepts a workers.dev subdomain or a custom domain, nothing else", () => {
    expect(() =>
      build({
        exposure: {
          ingest: { workersDevSubdomain: "operator" },
          api: { hostname: "api.example.com", zoneId: ZONE_ID },
        },
      }),
    ).not.toThrow();
    expect(() =>
      build({
        exposure: { ingest: { hostname: "https://nope" }, api: exposure.api },
      }),
    ).toThrow();
    expect(() =>
      build({
        exposure: {
          ingest: { hostname: "i.example.com", zoneId: ZONE_ID, extra: 1 },
          api: exposure.api,
        },
      }),
    ).toThrow();
  });
});
describe("the bootstrap Worker", () => {
  const view = deriveDeployment(bootstrap);
  it("has a script of its own that holds only what bootstrapping needs", () => {
    expect(view.functions.map((item) => item.id).sort()).toEqual([
      "api",
      "bootstrap",
      "consumer",
      "cron",
      "ingest",
    ]);
    const item = fn(view, "bootstrap");
    expect(item.roles).toEqual(["bootstrap"]);
    expect(item.http).toEqual([]);
    expect(names(item.platformBindings)).toEqual([
      "ERRTRAQ_KV_D1",
      "ERRTRAQ_STORE_D1",
    ]);
    expect(view.triggers.some((t) => t.functionId === "bootstrap")).toBe(false);
  });
  it("generates a route only where the operator asked for one and declares the token secret", () => {
    const result = generate(bootstrap as ResolvedStack, options(view));
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    const functions = root.module.platform.functions;
    expect(functions.bootstrap.exposure).toEqual({
      kind: "custom_domain",
      hostname: "bootstrap.example.com",
      zone_id: ZONE_ID,
    });
    expect(functions.bootstrap.secret_names).toEqual([
      "ERRTRAQ_BOOTSTRAP_TOKEN",
    ]);
    expect(functions.bootstrap.http).toEqual([]);
    expect(functions.cron.exposure).toEqual({ kind: "none" });
    expect(functions.consumer.exposure).toEqual({ kind: "none" });
    // No secret value, or any binding for one, is ever generated.
    expect(result.files["main.tf.json"]).not.toMatch(/secret_text/);
  });
  it("keeps the bootstrap role out of the shared Worker", () => {
    const shared = resolveStack({
      ...Object.fromEntries(Object.entries(bootstrap)),
      platform: cloudflare({
        accountId: ACCOUNT_ID,
        roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
        split: [],
        exposure: {
          ingest: exposure.api,
          api: exposure.api,
          bootstrap: exposure.api,
        },
      }),
    } as StackConfig);
    expect(
      deriveDeployment(shared)
        .functions.map((item) => [item.id, item.roles])
        .sort(),
    ).toEqual([
      ["bootstrap", ["bootstrap"]],
      ["shared", ["ingest", "api", "consumer", "cron"]],
    ]);
  });
});
describe("per-topic queues", () => {
  it("binds a producer per queue and attaches the consumer of each", () => {
    const view = deriveDeployment(perTopic);
    const queues = view.triggers.filter((item) => item.kind === "queue");
    expect(queues.map((item) => item.physical)).toEqual(["ingest"]);
    expect(names(fn(view, "ingest").platformBindings)).toContain(
      "ERRTRAQ_QUEUE_INGEST",
    );
  });
});
describe("erasure by subject", () => {
  const view = deriveDeployment(erasure);
  it("delivers the subject-index bucket purpose and the secret names, whole-binding", () => {
    // Only the consumer (index entries) and the cron Worker (the erasure worker) hold the purpose.
    for (const id of ["consumer", "cron"])
      expect(names(fn(view, id).platformBindings)).toContain(
        "ERRTRAQ_BLOB_R2_SUBJECT_INDEX",
      );
    for (const id of ["ingest", "api"])
      expect(names(fn(view, id).platformBindings)).not.toContain(
        "ERRTRAQ_BLOB_R2_SUBJECT_INDEX",
      );
    // The suppression list is a durable-group key, served by the store's own KV facet (D1).
    expect(names(fn(view, "api").platformBindings)).toContain(
      "ERRTRAQ_STORE_D1",
    );
    expect(names(fn(view, "api").platformBindings)).not.toContain(
      "ERRTRAQ_KV_D1",
    );
    expect(
      fn(view, "api")
        .secretReads.map((item) => item.identifier)
        .sort(),
    ).toEqual(["ERRTRAQ_SECRET_ERASURE", "ERRTRAQ_SECRET_PEPPER_1"]);
    expect(
      view.triggers.flatMap((t) =>
        t.kind === "cron" ? [`${t.functionId}:${t.name}`] : [],
      ),
    ).toContain("cron:erasure-worker");
  });
  it("lists the secrets the operator sets on each Worker, and rejects an identifier it cannot name", () => {
    const result = generate(erasure as ResolvedStack, options(view));
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const functions = JSON.parse(result.files["main.tf.json"] ?? "{}").module
      .platform.functions;
    for (const id of ["api", "consumer", "cron"])
      expect(functions[id].secret_names).toEqual([
        "ERRTRAQ_SECRET_ERASURE",
        "ERRTRAQ_SECRET_PEPPER_1",
      ]);
    expect(functions.ingest.secret_names).toEqual([]);
    expect(() =>
      resolveStack({
        ...Object.fromEntries(Object.entries(erasure)),
        subjectIndex: {
          suppressionSecretId: "arn:aws:secretsmanager:eu:1:secret:x",
          peppers: [{ id: "p1", secretId: "ERRTRAQ_SECRET_PEPPER_1" }],
          writePepper: "p1",
        },
      } as StackConfig),
    ).toThrow(/literal Worker secret name/);
  });
});

describe("the native archive (M6k5)", () => {
  const view = deriveDeployment(archive);
  const base = Object.fromEntries(Object.entries(archive)) as StackConfig;
  const found = (change: Partial<StackConfig>) =>
    validateStack({ ...base, ...change }).map(
      (issue) => `${issue.path}: ${issue.message}`,
    );
  it("validates and adds the archive Worker with the CPU budget of a batch write", () => {
    expect(found({})).toEqual([]);
    expect(view.functions.map((item) => item.id).sort()).toEqual([
      "api",
      "archive",
      "consumer",
      "cron",
      "ingest",
    ]);
    expect(fn(view, "archive").roles).toEqual(["archive"]);
    // No memory or timeout setting exists on a Worker: only the CPU time is set.
    expect(fn(view, "archive").settings).toEqual({ cpuMs: 300_000 });
  });
  it("gives the archive Worker the store, both buckets, its queue and the catalog token", () => {
    const item = fn(view, "archive");
    expect(names(item.platformBindings)).toEqual([
      "ERRTRAQ_ARCHIVE_R2",
      "ERRTRAQ_BLOB_R2",
      "ERRTRAQ_BLOB_R2_SUBJECT_INDEX",
      "ERRTRAQ_QUEUE_ARCHIVE_PROJECT",
      "ERRTRAQ_STORE_D1",
    ]);
    expect(names(item.envBindings)).toEqual([
      "ERRTRAQ_ARCHIVE_BUCKET",
      "ERRTRAQ_ARCHIVE_CATALOG_URI",
      "ERRTRAQ_ARCHIVE_WAREHOUSE",
      "ERRTRAQ_QUEUE_SOURCE_ARCHIVE_PROJECT",
    ]);
    expect(names(item.secretBindings)).toEqual([
      "ERRTRAQ_ARCHIVE_CATALOG_TOKEN",
    ]);
  });
  it("gives the API Worker archive reads and no other Worker an archive grant", () => {
    expect(names(fn(view, "api").platformBindings)).toContain(
      "ERRTRAQ_ARCHIVE_R2",
    );
    expect(names(fn(view, "api").secretBindings)).toEqual([
      "ERRTRAQ_ARCHIVE_CATALOG_TOKEN",
    ]);
    for (const id of ["ingest", "consumer", "cron"]) {
      expect(names(fn(view, id).platformBindings)).not.toContain(
        "ERRTRAQ_ARCHIVE_R2",
      );
      expect(fn(view, id).secretBindings).toEqual([]);
    }
  });
  it("consumes archive.project on the archive Worker one message at a time, and hosts the archive jobs there", () => {
    const queues = view.triggers.flatMap((item) =>
      item.kind === "queue"
        ? [[item.functionId, item.physical, item.settings.batchSize]]
        : [],
    );
    expect(queues).toContainEqual(["archive", "archive_project", 1]);
    expect(
      view.triggers.flatMap((item) =>
        item.kind === "cron" ? [`${item.functionId}:${item.name}`] : [],
      ),
    ).toEqual([
      "cron:staged-recovery",
      "cron:bundle-cleanup",
      "archive:archive-planner",
      "archive:retention",
      "archive:project-delete",
    ]);
  });
  it("rejects a queue that would share archive.project with another Worker's topic", () => {
    expect(
      found({
        queue: cloudflareQueue({ accountId: ACCOUNT_ID, mode: "shared" }),
      }).join("\n"),
    ).toMatch(/consumed by different functions/);
  });
  it("lists the catalog token as a secret to set outside Terraform, never as a variable or a value", () => {
    const result = generate(archive as ResolvedStack, options(view));
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    const functions = root.module.platform.functions;
    expect(functions.archive.secret_names).toEqual([
      "ERRTRAQ_ARCHIVE_CATALOG_TOKEN",
    ]);
    expect(functions.api.secret_names).toEqual([
      "ERRTRAQ_ARCHIVE_CATALOG_TOKEN",
    ]);
    expect(functions.archive.r2.ERRTRAQ_ARCHIVE_R2).toBeDefined();
    expect(
      functions.archive.vars.ERRTRAQ_ARCHIVE_CATALOG_TOKEN,
    ).toBeUndefined();
    expect(result.files["main.tf.json"]).not.toMatch(/secret_text/);
    // The module that enables the catalog takes no credential.
    expect(root.module.archive.source).toContain("r2-data-catalog");
    expect(Object.keys(root.module.archive)).not.toContain("token");
  });
  it("is the only archive variant a Worker accepts: v3 tables, and BYO outputs without a module", () => {
    expect(() =>
      r2CatalogArchive({ accountId: ACCOUNT_ID, formatVersion: 2 } as never),
    ).toThrow();
    const existing = r2CatalogArchive({
      accountId: ACCOUNT_ID,
      existing: {
        bucket_name: "b",
        catalog_uri: "https://c.example.com/a/b",
        warehouse: "w",
      },
    });
    expect(found({ archive: existing })).toEqual([]);
  });
});

describe("the web UI as Workers static assets (M6h)", () => {
  const view = deriveDeployment(ui);
  const generated = () => {
    const result = generate(ui as ResolvedStack, options(view));
    if (result.kind !== "terraform") throw new Error("expected terraform");
    return JSON.parse(result.files["main.tf.json"] ?? "{}").module.platform;
  };
  const build = (config: Record<string, unknown>) =>
    cloudflare({ accountId: ACCOUNT_ID, exposure, ...config } as never);
  it("validates and gives the assets to the API Worker only, with the shell, the API and internal routes first", () => {
    expect(validateStack(ui)).toEqual([]);
    const platform = generated();
    for (const id of ["ingest", "consumer", "cron"])
      expect(platform.functions[id].assets).toBeUndefined();
    expect(platform.functions.api.assets).toMatchObject({
      html_handling: "auto-trailing-slash",
      not_found_handling: "none",
      run_worker_first: ["/", "/index.html", "/api", "/api/*", "/_errtraq/*"],
    });
    // Behind Cloudflare Access the UI is in proxy mode; Terraform renders its shell from this.
    expect(platform.ui_config).toEqual({ auth: "proxy" });
  });
  it("sets the cache policy in the _headers rules: hashed files are immutable, HTML cannot be framed", () => {
    const headers: string = generated().functions.api.assets.headers;
    expect(headers).toContain(
      "/assets/*\n  Cache-Control: public, max-age=31536000, immutable",
    );
    expect(headers).toContain(
      "Content-Security-Policy: frame-ancestors 'none'",
    );
    expect(headers).toContain("X-Content-Type-Options: nosniff");
    // The shell and the other files keep Cloudflare's own revalidating default.
    expect(headers.split("/assets/*")[0]).not.toContain("Cache-Control");
  });
  it("delivers the sign-in settings and the CORS origins to the API Worker's module input", () => {
    const platform = generated();
    expect(platform.api_cors_origins).toEqual(["https://ui.example.com"]);
    expect(platform.auth_config.proxy).toMatchObject({
      preset: "cloudflare-access",
      kind: "signed",
    });
  });
  it("delivers the Access hostname to the API Worker only, as a literal list", () => {
    const platform = generated();
    expect(platform.functions.api.vars.ERRTRAQ_PROXY_HOSTNAMES).toBe(
      JSON.stringify(["errtraq.example.com"]),
    );
    for (const id of ["ingest", "consumer", "cron"])
      expect(
        platform.functions[id].vars.ERRTRAQ_PROXY_HOSTNAMES,
      ).toBeUndefined();
  });
  it("refuses the cloudflare-access preset without a custom-domain API hostname", () => {
    const access = {
      kind: "signed",
      preset: "cloudflare-access",
      team: "acme",
      audience: "a".repeat(64),
      grants: [
        {
          claim: "email",
          value: "a@example.com",
          org: "o",
          scopes: ["event:read"],
        },
      ],
    };
    const base = { ui: {}, proxyAuth: access };
    // workers.dev cannot be the Access hostname, and the assertion is honoured on the hostname only.
    expect(() =>
      build({
        ...base,
        exposure: {
          ingest: exposure.ingest,
          api: { workersDevSubdomain: "team" },
        },
      }),
    ).toThrow(/needs exposure\.api to be a custom domain/);
    expect(() => build(base)).not.toThrow();
    // Other presets and Bearer-only stacks are not gated by host.
    expect(() =>
      build({
        proxyAuth: { ...access, preset: "pomerium", audience: "x.example.com" },
        exposure: {
          ingest: exposure.ingest,
          api: { workersDevSubdomain: "team" },
        },
      }),
    ).not.toThrow();
  });
  it("needs the API in a Worker of its own, exposed over HTTP", () => {
    expect(() => build({ ui: {}, split: ["ingest"] })).toThrow(
      /Worker of its own/,
    );
    expect(() =>
      build({
        ui: {},
        http: ["ingest"],
        exposure: { ingest: exposure.ingest },
      }),
    ).toThrow(/api role exposed over HTTP/);
    expect(() => build({ ui: {} })).not.toThrow();
    expect(() => build({ ui: { directory: "ui" } })).not.toThrow();
    expect(() => build({ ui: { directory: "" } })).toThrow();
    expect(() => build({ ui: { extra: 1 } })).toThrow();
  });
  it("refuses UI settings that cannot sign in", () => {
    expect(() =>
      build({ ui: { proxyLogoutUrl: "https://example.com/logout" } }),
    ).toThrow(/needs proxyAuth/);
  });
  it("accepts exact HTTP(S) origins only, and only with the API served", () => {
    for (const origin of [
      "*",
      "https://ui.example.com/",
      "https://ui.example.com/path",
      "ftp://ui.example.com",
      "ui.example.com",
    ])
      expect(() => build({ apiCorsOrigins: [origin] })).toThrow(/CORS origin/);
    expect(() => build({ apiCorsOrigins: [] })).toThrow();
    expect(() =>
      build({
        apiCorsOrigins: ["https://ui.example.com", "http://localhost:5173"],
      }),
    ).not.toThrow();
    expect(() =>
      build({
        apiCorsOrigins: ["https://ui.example.com"],
        http: ["ingest"],
        exposure: { ingest: exposure.ingest },
      }),
    ).toThrow(/apiCorsOrigins needs the api role/);
  });
  it("refuses the development issuer: it exists on the standalone platform only", () => {
    expect(() => build({ devIssuer: true })).toThrow(/standalone/);
    expect(() => build({ devIssuer: { port: 8787 } })).toThrow(/standalone/);
  });
  it("still refuses an unsigned proxy and a sign-in setting without the API", () => {
    expect(() =>
      build({
        proxyAuth: {
          kind: "unsigned",
          preset: "oauth2-proxy",
          trustUnsignedHeaders: true,
          sharedSecret: { header: "x-secret", value: "s" },
        },
      }),
    ).toThrow(/Unsigned identity headers/);
  });
});
