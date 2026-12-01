import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { out } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import * as publicApi from "./index.js";
import { create, infra, manifest } from "./index.js";
import {
  ArchiveEngineNotWiredError,
  applyEnvironmentBindings,
  createCatalog,
} from "./runtime.js";
import {
  ARCHIVE_CATALOG_TOKEN_BINDING,
  configSchema,
  type GcsConfig,
  gcsCatalogArchive,
  gcsInfra,
  gcsManifest,
  icebergArchive,
  localInfra,
  type NativeConfig,
  nativeInfra,
  nativeManifest,
  r2CatalogArchive,
  rowDeleteModeFor,
  s3TablesArchive,
} from "./stack.js";

describe("archive-iceberg manifest", () => {
  it("is an archive adapter with catalog and engine children", () => {
    expect(manifest.kind).toBe("archive");
    expect(manifest.childKinds).toEqual({
      catalog: "catalog",
      engine: "engine",
    });
    expect(manifest.capabilities).toEqual({ rowDelete: "deletion-vector" });
    expect(Object.keys(publicApi).sort()).toEqual([
      "create",
      "infra",
      "manifest",
    ]);
  });

  it("validates catalog settings and rejects unknown fields", () => {
    const schema = manifest.configSchema;
    const ok = schema.parse({
      catalog: { uri: "http://localhost:8181/catalog", warehouse: "errtraq" },
    }) as { catalog: { auth: unknown }; namespace: string };
    expect(ok.catalog.auth).toEqual({ type: "none" });
    expect(ok.namespace).toBe("errtraq");
    expect(
      schema.safeParse({
        catalog: {
          uri: "https://s3tables.us-east-1.amazonaws.com/iceberg",
          warehouse: "arn:aws:s3tables:us-east-1:000000000000:bucket/errtraq",
          auth: { type: "sigv4", region: "us-east-1" },
        },
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        catalog: {
          uri: "http://x.test",
          auth: { type: "oauth2", clientId: "c", clientSecretSecret: "s" },
        },
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ catalog: { uri: "not a url" } }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({
        catalog: { uri: "http://x.test", auth: { type: "bearer" } },
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        catalog: {
          uri: "http://x.test",
          auth: { type: "bearer", token: "plain" },
        },
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ catalog: { uri: "http://x.test" }, extra: 1 }).success,
    ).toBe(false);
  });

  it("defaults the engine to format 3 and validates its options", () => {
    const schema = manifest.configSchema;
    const parsed = schema.parse({
      catalog: { uri: "http://x.test", warehouse: "w" },
    }) as {
      engine: Record<string, unknown> & { s3: Record<string, unknown> };
      catalog: { ignoreServerUri: boolean };
    };
    expect(parsed.engine).toMatchObject({
      catalogType: "lakekeeper",
      formatVersion: 3,
      homeDirectory: "/tmp/errtraq-duckdb",
      extensionMode: "runtime-install",
      retry: { maxAttempts: 8, baseDelayMs: 100, maxDelayMs: 5000 },
      s3: { urlStyle: "vhost", useSsl: true },
    });
    expect(parsed.catalog.ignoreServerUri).toBe(false);
    const bad = (engine: unknown) =>
      schema.safeParse({ catalog: { uri: "http://x.test" }, engine }).success;
    expect(bad({ formatVersion: 3, threads: 2, memoryLimit: "768MB" })).toBe(
      true,
    );
    expect(bad({ formatVersion: 1 })).toBe(false);
    expect(bad({ memoryLimit: "lots" })).toBe(false);
    expect(bad({ s3: { endpoint: "http://winterbaume:5555" } })).toBe(false);
    expect(bad({ s3: { accessKeyId: "plain" } })).toBe(false);
    expect(bad({ catalogType: "glue" })).toBe(false);
    expect(
      schema.safeParse({
        catalog: { uri: "http://x.test" },
        namespace: 'a"; drop',
      }).success,
    ).toBe(false);
  });

  it("derives the row delete mode from the format version", () => {
    expect(rowDeleteModeFor({ formatVersion: 3 })).toBe("deletion-vector");
    expect(rowDeleteModeFor({ formatVersion: 2 })).toBe("position-delete");
  });

  it("provisions the S3 Tables module on AWS and nothing locally", () => {
    expect(infra.module).toMatchObject({
      provider: "aws",
      component: "s3tables",
    });
    expect(localInfra.module.provider).toBe("local");
    const local = icebergArchive({ catalog: { uri: "http://x.test" } });
    expect(local.infra).toBe(localInfra);
    expect(local.existing).toBeUndefined();
    const byo = icebergArchive(
      { catalog: { uri: "http://x.test" } },
      { existing: { region: "us-east-1" } },
    );
    expect(byo.infra).toBe(infra);
    expect(byo.existing).toEqual({ region: "us-east-1" });
  });

  it("maps config to module inputs and grants by capability", () => {
    const selection = s3TablesArchive({
      region: "us-east-1",
      namespace: "events_ns",
      s3Tables: {
        kmsKeyArn:
          "arn:aws:kms:us-east-1:000000000000:key/00000000-0000-0000-0000-000000000000",
        unreferencedDays: 1,
        compaction: { targetFileSizeMb: 64, strategy: "binpack" },
        snapshots: { maxAgeHours: 24 },
      },
    });
    expect(manifest.configSchema.safeParse(selection.config).success).toBe(
      true,
    );
    const inputs = selection.infra.inputs(
      selection.config as never,
      {} as never,
    );
    expect(inputs).toMatchObject({
      namespace: "events_ns",
      sse_algorithm: "aws:kms",
      unreferenced_days: 1,
      compaction_target_file_size_mb: 64,
      compaction_strategy: "binpack",
      snapshot_max_age_hours: 24,
    });
    expect(inputs).not.toHaveProperty("non_current_days");
    expect(inputs).not.toHaveProperty("snapshot_min_to_keep");
    const defaults = infra.inputs(
      { catalog: { uri: "http://x.test" } },
      {} as never,
    );
    expect(Object.keys(defaults).sort()).toEqual([
      "name",
      "namespace",
      "protection",
      "tags",
    ]);
    expect(defaults.namespace).toBe("errtraq");
    expect(Object.keys(infra.capabilities).sort()).toEqual([
      "delete",
      "read",
      "write",
    ]);
    expect(infra.bindings.map((b) => b.name).sort()).toEqual([
      "ERRTRAQ_ARCHIVE_CATALOG_URI",
      "ERRTRAQ_ARCHIVE_REGION",
      "ERRTRAQ_ARCHIVE_WAREHOUSE",
    ]);
    expect(
      manifest.configSchema.safeParse({
        catalog: { uri: "http://x.test" },
        s3Tables: { unreferencedDays: 0 },
      }).success,
    ).toBe(false);
  });

  it("lets the module's environment bindings override the config", () => {
    const { config } = s3TablesArchive({ region: "us-east-1" });
    const merged = applyEnvironmentBindings(config as never, {
      ERRTRAQ_ARCHIVE_WAREHOUSE: "arn:aws:s3tables:us-west-2:0:bucket/b",
      ERRTRAQ_ARCHIVE_CATALOG_URI:
        "https://s3tables.us-west-2.amazonaws.com/iceberg",
      ERRTRAQ_ARCHIVE_REGION: "us-west-2",
    });
    expect(merged.catalog).toMatchObject({
      warehouse: "arn:aws:s3tables:us-west-2:0:bucket/b",
      uri: "https://s3tables.us-west-2.amazonaws.com/iceberg",
      auth: { type: "sigv4", region: "us-west-2" },
    });
    const local = { catalog: { uri: "http://x.test", warehouse: "w" } };
    expect(applyEnvironmentBindings(local, {})).toBe(local);
    expect(applyEnvironmentBindings(local, undefined)).toBe(local);
    const seen: unknown[] = [];
    create({
      config: config as never,
      environment: { ERRTRAQ_ARCHIVE_WAREHOUSE: "arn:w" },
      bindings: {
        awsCredentials: () => ({ accessKeyId: "a", secretAccessKey: "b" }),
        createEngine: (context) => {
          seen.push((context.config as typeof local).catalog.warehouse);
          return {} as never;
        },
      },
      dependencies: {},
    });
    expect(seen).toEqual(["arn:w"]);
  });
});

describe("create", () => {
  const config = { catalog: { uri: "http://localhost:8181/catalog" } };
  it("returns an ArchiveStore whose operations report the engine is not wired", async () => {
    const store = create({ config, bindings: {}, dependencies: {} });
    expect(store.capabilities.rowDelete).toBe("deletion-vector");
    await expect(
      store.hasBatch("b", ["2026-01-01", "2026-01-01"] as never),
    ).rejects.toBeInstanceOf(ArchiveEngineNotWiredError);
    await expect(
      store.expireSnapshots("2026-01-01T00:00:00.000Z" as never),
    ).rejects.toThrow(/createEngine/);
  });
  it("delegates to a bound engine and keeps rowDelete truthful per format version", () => {
    const engine = { marker: true } as never;
    expect(
      create({
        config,
        bindings: { createEngine: () => engine },
        dependencies: {},
      }),
    ).toBe(engine);
    expect(
      create({
        config: { ...config, engine: { formatVersion: 2 } },
        bindings: {},
        dependencies: {},
      }).capabilities.rowDelete,
    ).toBe("position-delete");
  });
  it("requires a secret source for secret-backed auth and credentials for sigv4", () => {
    const bearer = {
      catalog: {
        uri: "http://x.test",
        auth: { type: "bearer" as const, tokenSecret: "t" },
      },
    };
    expect(() =>
      create({ config: bearer, bindings: {}, dependencies: {} }),
    ).not.toThrow();
    const sigv4 = {
      catalog: {
        uri: "http://x.test",
        auth: { type: "sigv4" as const, region: "us-east-1" },
      },
    };
    expect(() =>
      create({ config: sigv4, bindings: {}, dependencies: {} }),
    ).toThrow(/credentials/);
    expect(() =>
      create({
        config: sigv4,
        bindings: {
          awsCredentials: () => ({ accessKeyId: "a", secretAccessKey: "b" }),
        },
        dependencies: {},
      }),
    ).not.toThrow();
  });
});

describe("google-id-token catalog auth (M7g2a)", () => {
  const config = {
    catalog: {
      uri: "https://catalog-abc-ew.a.run.app/catalog",
      auth: { type: "google-id-token" as const },
    },
  };
  it("requires the googleIdToken binding", () => {
    expect(() => create({ config, bindings: {}, dependencies: {} })).toThrow(
      /googleIdToken/,
    );
    expect(() =>
      create({
        config,
        bindings: { googleIdToken: () => "t" },
        dependencies: {},
      }),
    ).not.toThrow();
  });
  it("asks for the catalog origin as the audience unless one is configured", async () => {
    const audiences: string[] = [];
    const seen: string[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(JSON.stringify({ defaults: {}, overrides: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const bindings = {
      fetch: fetcher,
      googleIdToken: (audience: string) => {
        audiences.push(audience);
        return "id.token";
      },
    };
    await createCatalog(configSchema.parse(config), { bindings }).getConfig();
    await createCatalog(
      configSchema.parse({
        catalog: {
          ...config.catalog,
          auth: {
            type: "google-id-token",
            audience: "https://catalog.example.com",
          },
        },
      }),
      { bindings },
    ).getConfig();
    expect(audiences).toEqual([
      "https://catalog-abc-ew.a.run.app",
      "https://catalog.example.com",
    ]);
    expect(seen).toEqual(["Bearer id.token", "Bearer id.token"]);
  });
  it("rejects unknown keys and a malformed audience", () => {
    expect(() =>
      configSchema.parse({
        catalog: { ...config.catalog, auth: { type: "google-id-token", x: 1 } },
      }),
    ).toThrow();
    expect(() =>
      configSchema.parse({
        catalog: {
          ...config.catalog,
          auth: { type: "google-id-token", audience: "not a url" },
        },
      }),
    ).toThrow();
  });
});

describe("the native archive selection (Workers, M6k5)", () => {
  const accountId = "0123456789abcdef0123456789abcdef";
  it("is a Workers and Node archive with deletion vectors and a runtime module of its own", () => {
    const selection = r2CatalogArchive({ accountId });
    expect(selection.manifest).toBe(nativeManifest);
    expect(nativeManifest).toMatchObject({
      id: "archive-iceberg-native",
      kind: "archive",
      runtimes: ["workers", "node"],
      capabilities: { rowDelete: "deletion-vector" },
    });
    expect(selection.runtimeModule).toBe(
      "@moriyoshi/errtraq-archive-iceberg/workers",
    );
    expect(selection.config).toMatchObject({
      accountId,
      namespace: "errtraq",
      table: "events",
      formatVersion: 3,
      orphanGraceMinutes: 60,
    });
  });
  it("accepts only v3 tables and bounds the batch", () => {
    expect(() =>
      r2CatalogArchive({ accountId, formatVersion: 2 } as never),
    ).toThrow();
    expect(() => r2CatalogArchive({ accountId: "nope" })).toThrow();
    expect(() =>
      r2CatalogArchive({ accountId, unknown: 1 } as never),
    ).toThrow();
    expect(() =>
      r2CatalogArchive({
        accountId,
        batchLimits: { maxRows: 0, maxBytes: 2 ** 20 },
      }),
    ).toThrow();
    expect(() =>
      r2CatalogArchive({
        accountId,
        batchLimits: { maxRows: 10, maxBytes: 2 ** 30 },
      }),
    ).toThrow();
    expect(
      r2CatalogArchive({
        accountId,
        batchLimits: { maxRows: 5000, maxBytes: 4 * 2 ** 20 },
      }).config,
    ).toMatchObject({ batchLimits: { maxRows: 5000, maxBytes: 4 * 2 ** 20 } });
  });
  it("provisions the bucket and catalog, delivers them by binding and the token as a value secret", () => {
    expect(nativeInfra.module).toMatchObject({
      provider: "cloudflare",
      component: "r2-data-catalog",
    });
    expect(
      nativeInfra.bindings.map((b) => [
        b.name,
        b.kind,
        b.platformType,
        b.secretDelivery,
      ]),
    ).toEqual([
      ["ERRTRAQ_ARCHIVE_R2", "platform", "r2", undefined],
      ["ERRTRAQ_ARCHIVE_BUCKET", "env", undefined, undefined],
      ["ERRTRAQ_ARCHIVE_CATALOG_URI", "env", undefined, undefined],
      ["ERRTRAQ_ARCHIVE_WAREHOUSE", "env", undefined, undefined],
      [ARCHIVE_CATALOG_TOKEN_BINDING, "secret", undefined, "value"],
    ]);
    // Every capability is whole-bucket access: a binding is present or not.
    expect(nativeInfra.capabilities).toEqual({
      read: { primary: null },
      write: { primary: null },
      delete: { primary: null },
    });
    const inputs = nativeInfra.inputs(
      r2CatalogArchive({ accountId, location: "weur" }).config as NativeConfig,
      { functions: [], triggers: [] },
    );
    expect(inputs).toMatchObject({
      account_id: accountId,
      location: "weur",
      catalog_uri: null,
      warehouse: null,
    });
    // No credential is an input: the token never enters Terraform.
    expect(Object.keys(inputs).join()).not.toMatch(/token|secret|credential/);
  });
  it("takes the verified catalog URI and warehouse as module inputs, or an existing catalog", () => {
    const config = r2CatalogArchive({
      accountId,
      catalogUri: "https://catalog.example.com/x",
      warehouse: "w",
    }).config;
    expect(
      nativeInfra.inputs(config as NativeConfig, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({
      catalog_uri: "https://catalog.example.com/x",
      warehouse: "w",
    });
    const existing = {
      bucket_name: "b",
      catalog_uri: "https://c",
      warehouse: "w",
    };
    expect(r2CatalogArchive({ accountId, existing }).existing).toEqual(
      existing,
    );
  });
});

describe("the GCP archive selection (gcsCatalogArchive)", () => {
  const image = `europe-west1-docker.pkg.dev/p/errtraq/lakekeeper-firestore@sha256:${"a".repeat(64)}`;
  const options = {
    projectId: "example-project",
    location: "europe-west1",
    image,
  };
  it("is a node archive over the native engine with the deletion-vector mode and its own runtime entry", () => {
    const selection = gcsCatalogArchive(options);
    expect(selection.manifest).toBe(gcsManifest);
    expect(gcsManifest).toMatchObject({
      id: "archive-iceberg-gcs",
      kind: "archive",
      runtimes: ["node"],
      capabilities: { rowDelete: "deletion-vector" },
    });
    expect(selection.runtimeModule).toBe(
      "@moriyoshi/errtraq-archive-iceberg/gcp",
    );
    expect(selection.config).toMatchObject({
      warehouse: "errtraq",
      keyPrefix: "warehouse",
      namespace: "errtraq",
      table: "events",
      formatVersion: 3,
    });
    // The native manifest now says it also runs on Node.
    expect(nativeManifest.runtimes).toEqual(["workers", "node"]);
  });
  it("rejects v2, a bad project, region or key prefix and unknown fields", () => {
    for (const bad of [
      { formatVersion: 2 },
      { projectId: "X" },
      { location: "europe" },
      { keyPrefix: "a/b" },
      { unknown: true },
      { image: "" },
    ])
      expect(() =>
        gcsCatalogArchive({ ...options, ...bad } as never),
      ).toThrow();
  });
  it("grants bucket capabilities from the module's policies and delivers the four catalog bindings", () => {
    expect(gcsInfra.capabilities).toEqual({
      read: { primary: out("policies", "read", "primary") },
      write: { primary: out("policies", "write", "primary") },
      delete: { primary: out("policies", "delete", "primary") },
    });
    expect(gcsInfra.bindings.map((b) => [b.name, b.kind, b.purpose])).toEqual([
      ["ERRTRAQ_ARCHIVE_CATALOG_URI", "env", "primary"],
      ["ERRTRAQ_ARCHIVE_WAREHOUSE", "env", "primary"],
      ["ERRTRAQ_ARCHIVE_BUCKET", "env", "primary"],
      ["ERRTRAQ_ARCHIVE_KEY_PREFIX", "env", "primary"],
    ]);
    // No credential is delivered: the catalog and the bucket are reached with the role's own identity.
    expect(gcsInfra.bindings.some((b) => b.kind === "secret")).toBe(false);
  });
  it("declares exactly the HCL module's outputs and supplies only its variables", () => {
    const directory = fileURLToPath(
      new URL(
        "../../../../infra/modules/google/lakekeeper-firestore",
        import.meta.url,
      ),
    );
    const read = (file: string) => readFileSync(`${directory}/${file}`, "utf8");
    const outputs = [...read("outputs.tf").matchAll(/^output "(\w+)"/gm)]
      .map((match) => match[1])
      .sort();
    expect(outputs).toEqual(Object.keys(gcsInfra.module.outputs).sort());
    const variables = [
      ...read("variables.tf").matchAll(/^variable "(\w+)"/gm),
    ].map((match) => match[1]);
    const config = gcsCatalogArchive({
      ...options,
      ingress: "internal",
      invokers: ["user:operator@example.com"],
      minInstances: 1,
      maxInstances: 5,
      databaseId: "my-catalog",
    }).config as GcsConfig;
    const inputs = gcsInfra.inputs(config, { functions: [], triggers: [] });
    expect(
      Object.keys(inputs).filter((name) => !variables.includes(name)),
    ).toEqual([]);
    expect(inputs).toMatchObject({
      project_id: "example-project",
      location: "europe-west1",
      image,
      ingress: "internal",
      invokers: ["user:operator@example.com"],
      min_instances: 1,
      max_instances: 5,
      database_id: "my-catalog",
    });
    // Optional inputs are absent, not null, so the module's defaults apply.
    const bare = gcsInfra.inputs(
      gcsCatalogArchive(options).config as GcsConfig,
      {
        functions: [],
        triggers: [],
      },
    );
    for (const name of ["ingress", "invokers", "min_instances", "database_id"])
      expect(bare).not.toHaveProperty(name);
    // A name that is a required module variable is always supplied.
    for (const name of ["name", "project_id", "location", "image"])
      expect(bare).toHaveProperty(name);
  });
});
