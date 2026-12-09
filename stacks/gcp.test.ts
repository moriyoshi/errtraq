import type { ResolvedStack, StackConfig } from "@moriyoshi/errtraq-core";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { afterEach, describe, expect, it, vi } from "vitest";

const env = {
  ERRTRAQ_GCP_PROJECT: "example-project",
  ERRTRAQ_GCP_REGION: "europe-west1",
  ERRTRAQ_GCP_SQL_INSTANCE: "example-sql",
  ERRTRAQ_GCP_OPERATOR_MEMBER: "user:operator@example.com",
  ERRTRAQ_GCP_CATALOG_IMAGE: `europe-west1-docker.pkg.dev/example-project/errtraq/lakekeeper-firestore@sha256:${"a".repeat(64)}`,
};
const stacks = {
  "gcp-firestore": () => import("./gcp-firestore.js"),
  "gcp-cloudsql": () => import("./gcp-cloudsql.js"),
  "gcp-firestore-bootstrap": () => import("./gcp-firestore-bootstrap.js"),
  "gcp-firestore-per-topic": () => import("./gcp-firestore-per-topic.js"),
  "gcp-firestore-ui": () => import("./gcp-firestore-ui.js"),
  "gcp-firestore-web": () => import("./gcp-firestore-web.js"),
  "gcp-firestore-archive": () => import("./gcp-firestore-archive.js"),
};
/** A fresh module graph, so the stack file reads the environment this test set. */
async function fresh(name: keyof typeof stacks) {
  vi.resetModules();
  const core = await import("@moriyoshi/errtraq-core");
  const { generate } = await import("../packages/infra-gen/src/index.js");
  return {
    core,
    deriveDeployment: core.deriveDeployment,
    generate,
    stack: (await stacks[name]()).default as ResolvedStack,
  };
}
afterEach(() => vi.unstubAllEnvs());
const options = {
  outputDirectory: "infra/generated/example",
  modulesDirectory: "infra/modules",
  generationEnv: {},
  // The UI stacks anchor the UI copy (and its shell template) on the API service's bundle.
  artifactPaths: { api: "../../build/api/index.mjs" },
  buildValues: {
    "ui-shell-template-sha256": "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
  },
};
describe.each(["gcp-firestore", "gcp-cloudsql"] as const)("%s", (name) => {
  it("validates and defaults to grouped recording on Pub/Sub", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    // defineStack validates and resolves: importing the stack is the validation.
    const { stack, deriveDeployment } = await fresh(name);
    expect(stack.recordMode).toBe("grouped");
    const view = deriveDeployment(stack);
    expect(view.functions.map((fn) => fn.id).sort()).toEqual([
      "api",
      ...(name === "gcp-cloudsql" ? ["bootstrap"] : []),
      "consumer",
      "cron",
      "ingest",
      "record",
    ]);
    // The push subscription name reaches the consumer function as its event-source binding.
    const names = (id: string) =>
      view.functions
        .find((fn) => fn.id === id)
        ?.envBindings.map((item) => item.binding.name);
    expect(names("consumer")).toContain("ERRTRAQ_QUEUE_SOURCE_SHARED");
    expect(names("record")).toContain("ERRTRAQ_QUEUE_SOURCE_RECORD");
    // Scheduler jobs are exactly the ones the Cloud Run handler hosts without an archive (the retention sweep included).
    expect(
      view.triggers
        .flatMap((trigger) => (trigger.kind === "cron" ? [trigger.name] : []))
        .sort(),
    ).toEqual([
      "bundle-cleanup",
      "project-delete",
      "retention",
      "staged-recovery",
    ]);
  });
});
describe("gcp-cloudsql bootstrap", () => {
  it("delivers the admin secret only to bootstrap and emits distinct policy outputs", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, deriveDeployment, generate } = await fresh("gcp-cloudsql");
    const view = deriveDeployment(stack);
    const bootstrap = view.functions.find((fn) => fn.id === "bootstrap");
    expect(
      bootstrap?.secretBindings.map((item) => item.binding.name),
    ).toContain("ERRTRAQ_POSTGRES_ADMIN_SECRET");
    for (const fn of view.functions.filter((fn) => fn.id !== "bootstrap"))
      expect(fn.secretBindings.map((item) => item.binding.name)).not.toContain(
        "ERRTRAQ_POSTGRES_ADMIN_SECRET",
      );
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    expect(root.module.platform.operator_members).toEqual([
      env.ERRTRAQ_GCP_OPERATOR_MEMBER,
    ]);
    expect(Object.values(result.files).join("\n")).toContain(
      "module.platform.bootstrap_url",
    );
    expect(root.module.platform.functions.bootstrap.public).toBe(false);
    expect(root.module.platform.functions.bootstrap.ingress).toBe("all");
    for (const fn of Object.values(root.module.platform.functions) as {
      policies: string[];
    }[])
      expect(new Set(fn.policies).size).toBe(fn.policies.length);
    expect(stack.variables?.SQL_ADMIN_SECRET).toBeDefined();
  });
});
describe("gcp-firestore-bootstrap", () => {
  it("adds a private bootstrap service that only the operator may invoke", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, deriveDeployment, generate } = await fresh(
      "gcp-firestore-bootstrap",
    );
    expect(stack.recordMode).toBe("direct");
    const view = deriveDeployment(stack);
    const bootstrap = view.functions.find((fn) =>
      fn.roles.includes("bootstrap"),
    );
    expect(bootstrap?.http).toEqual([]);
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const main = JSON.parse(result.files["main.tf.json"] ?? "{}");
    const platform = main.module.platform;
    expect(platform.operator_members).toEqual(["user:operator@example.com"]);
    expect(JSON.stringify(platform)).not.toContain("allUsers");
    expect(JSON.stringify(Object.values(result.files))).toContain(
      "module.platform.bootstrap_url",
    );
  });
  it("refuses to run without an operator member", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubEnv("ERRTRAQ_GCP_OPERATOR_MEMBER", "");
    await expect(fresh("gcp-firestore-bootstrap")).rejects.toThrow(
      /no default/,
    );
  });
});
describe("gcp-firestore-per-topic", () => {
  it("emits one push subscription per logical topic", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, deriveDeployment } = await fresh("gcp-firestore-per-topic");
    const view = deriveDeployment(stack);
    const physical = view.triggers
      .flatMap((trigger) =>
        trigger.kind === "queue" ? [trigger.physical] : [],
      )
      .sort();
    expect(physical.length).toBeGreaterThan(1);
    expect(physical).not.toContain("shared");
    expect(
      view.triggers.every(
        (trigger) => trigger.kind !== "queue" || trigger.topics.length === 1,
      ),
    ).toBe(true);
  });
});
describe("gcp-firestore-ui", () => {
  it("serves the UI from the API service behind IAP and keeps ingest public", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, deriveDeployment, generate } =
      await fresh("gcp-firestore-ui");
    const view = deriveDeployment(stack);
    expect(view.functions.find((fn) => fn.http.includes("api"))?.roles).toEqual(
      ["api"],
    );
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const platform = JSON.parse(result.files["main.tf.json"] ?? "{}").module
      .platform;
    expect(platform.iap).toEqual({ members: ["user:operator@example.com"] });
    expect(platform.functions.api.public).toBe(false);
    expect(platform.functions.ingest.public).toBe(true);
    expect(platform.functions.api.environment.ERRTRAQ_UI_DIR).toBe("/app/ui");
    expect(
      platform.functions.ingest.environment.ERRTRAQ_UI_DIR,
    ).toBeUndefined();
    expect(platform.auth_config.proxy).toMatchObject({
      kind: "signed",
      preset: "google-iap",
    });
    expect(platform.auth_config.proxy.audience).toBeUndefined();
  });
});
describe("gcp-firestore-web", () => {
  it("puts the UI and IAP on a web front and keeps the API public for Bearer JWT clients", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, generate } = await fresh("gcp-firestore-web");
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const platform = JSON.parse(result.files["main.tf.json"] ?? "{}").module
      .platform;
    expect(platform.iap).toEqual({ members: ["user:operator@example.com"] });
    expect(platform.web).toMatchObject({
      memory_mb: 256,
      max_instances: 20,
      log_level: "info",
    });
    expect(platform.web.public_url).toBeUndefined();
    // No function is guarded: the module puts IAP on the web front.
    expect(platform.functions.api.public).toBe(true);
    expect(platform.functions.ingest.public).toBe(true);
    expect(platform.functions.api.environment.ERRTRAQ_UI_DIR).toBeUndefined();
    // People through IAP (the audience is the web front's, filled in by the module), machines
    // with errtraq-signed JWTs.
    expect(platform.auth_config.proxy).toMatchObject({
      kind: "signed",
      preset: "google-iap",
    });
    expect(platform.auth_config.proxy.audience).toBeUndefined();
    expect(platform.auth_config.issuers).toMatchObject([
      { preset: "errtraq", issuer: "errtraq:gcp-firestore-web" },
    ]);
    const outputs = JSON.parse(result.files["outputs.tf.json"] ?? "{}").output;
    expect(outputs.web_url.value).toContain("module.platform.web_url");
  });
});
describe("gcp-firestore-archive", () => {
  const load = async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    return fresh("gcp-firestore-archive");
  };
  it("validates and adds the archive service, the archive.project queue and its Scheduler jobs", async () => {
    const { stack, deriveDeployment } = await load();
    const view = deriveDeployment(stack);
    expect(view.functions.map((fn) => fn.id).sort()).toEqual([
      "api",
      "archive",
      "consumer",
      "cron",
      "ingest",
      "record",
    ]);
    const archive = view.functions.find((fn) => fn.id === "archive");
    expect(archive?.roles).toEqual(["archive"]);
    expect(archive?.http).toEqual([]);
    expect(archive?.settings).toMatchObject({
      timeoutSec: 100,
      memoryMb: 1024,
    });
    expect(
      view.triggers.flatMap((trigger) =>
        trigger.kind === "queue" && trigger.functionId === "archive"
          ? [[trigger.physical, trigger.settings.visibilityTimeoutSec]]
          : [],
      ),
    ).toEqual([["archive_project", 600]]);
    expect(
      view.triggers
        .flatMap((trigger) =>
          trigger.kind === "cron"
            ? [`${trigger.functionId}:${trigger.name}`]
            : [],
        )
        .sort(),
    ).toEqual([
      "archive:archive-planner",
      "archive:project-delete",
      "archive:retention",
      "cron:bundle-cleanup",
      "cron:staged-recovery",
    ]);
  });
  it("gives the archive service bucket read, write and delete and the api service read only, and the catalog bindings to both", async () => {
    const { stack, deriveDeployment } = await load();
    const view = deriveDeployment(stack);
    const grants = (id: string) =>
      view.functions
        .find((fn) => fn.id === id)
        ?.policies.filter((grant) => grant.selection === "archive")
        .map((grant) => grant.capability)
        .sort();
    expect(grants("archive")).toEqual(["delete", "read", "write"]);
    expect(grants("api")).toEqual(["read"]);
    for (const id of ["ingest", "consumer", "record", "cron"])
      expect(grants(id)).toEqual([]);
    const bindings = (id: string) =>
      view.functions
        .find((fn) => fn.id === id)
        ?.envBindings.map((item) => item.binding.name)
        .filter((name) => name.startsWith("ERRTRAQ_ARCHIVE_"))
        .sort();
    const expected = [
      "ERRTRAQ_ARCHIVE_BUCKET",
      "ERRTRAQ_ARCHIVE_CATALOG_URI",
      "ERRTRAQ_ARCHIVE_KEY_PREFIX",
      "ERRTRAQ_ARCHIVE_WAREHOUSE",
    ];
    expect(bindings("archive")).toEqual(expected);
    expect(bindings("api")).toEqual(expected);
    for (const id of ["ingest", "consumer", "record", "cron"])
      expect(bindings(id)).toEqual([]);
  });
  it("generates the catalog module beside the platform and wires the archive.project subscription", async () => {
    const { stack, generate } = await load();
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    const archive = root.module.archive;
    expect(archive.source).toMatch(/modules\/google\/lakekeeper-firestore$/);
    expect(archive).toMatchObject({
      project_id: "example-project",
      location: "europe-west1",
      warehouse_name: "errtraq",
      key_prefix: "warehouse",
      namespace: "errtraq",
      protection: "production",
    });
    expect(archive.image).toContain("@sha256:");
    expect(archive.invokers).toBeUndefined();
    // The platform binds the catalog's run.invoker (inside `read`) and the bucket roles per service.
    const functions = root.module.platform.functions;
    const policy = (capability: string) =>
      `\${module.archive.policies["${capability}"]["primary"]}`;
    const read = policy("read");
    expect(functions.archive.policies).toEqual(
      expect.arrayContaining([read, policy("write"), policy("delete")]),
    );
    expect(functions.api.policies).toContain(read);
    expect(
      functions.api.policies.filter((item: string) =>
        item.includes("module.archive."),
      ),
    ).toEqual([read]);
    for (const id of ["ingest", "consumer", "record", "cron"])
      expect(JSON.stringify(functions[id].policies)).not.toContain(
        "module.archive",
      );
    expect(functions.archive.ingress).toBe("internal");
    expect(functions.archive.concurrency).toBe(1);
    expect(root.module.platform.cron_triggers["archive-planner"]).toMatchObject(
      {
        function_id: "archive",
        path: "/_errtraq/cron/archive-planner",
      },
    );
    expect(root.module.platform.queue_triggers.archive_project).toMatchObject({
      function_id: "archive",
      ack_deadline_sec: 600,
    });
    const outputs = JSON.parse(result.files["outputs.tf.json"] ?? "{}");
    expect(outputs.output.catalog_url.value).toBe(
      `\${module.archive.service_url}`,
    );
  });
  it("refuses an unpinned or missing catalog image at the module, and without the environment value", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubEnv("ERRTRAQ_GCP_CATALOG_IMAGE", "");
    await expect(fresh("gcp-firestore-archive")).rejects.toThrow(/no default/);
  });
});
describe.each(Object.keys(stacks) as (keyof typeof stacks)[])("%s", (name) => {
  it("generates Terraform for the google provider", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, generate } = await fresh(name);
    const result = generate(stack, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    for (const fn of Object.values(root.module.platform.functions) as {
      environment: Record<string, string>;
    }[])
      expect(fn.environment.ERRTRAQ_LOG_LEVEL).toBe("info");
    expect(result.files["providers.tf.json"]).toMatchSnapshot("providers");
    expect(result.files["main.tf.json"]).toMatchSnapshot("main");
    const providers = JSON.parse(result.files["providers.tf.json"] ?? "{}");
    expect(providers.provider.google).toEqual([
      {
        project: "example-project",
        region: "europe-west1",
        default_labels: { app: "errtraq" },
      },
    ]);
    expect(providers.terraform.required_providers.google.version).toContain(
      ">= 8.0.0, < 9.0",
    );
  });
  it("refuses to run without a project and region", async () => {
    vi.stubEnv("ERRTRAQ_GCP_PROJECT", "");
    vi.stubEnv("ERRTRAQ_GCP_REGION", "");
    vi.stubEnv("ERRTRAQ_GCP_SQL_INSTANCE", "x");
    vi.stubEnv("ERRTRAQ_GCP_OPERATOR_MEMBER", "user:operator@example.com");
    await expect(fresh(name)).rejects.toThrow(/no default/);
  });
});

/** Messages of the issues validation reports for a variant of the Firestore example. */
async function issues(change: (stack: StackConfig) => Partial<StackConfig>) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const { stack, core } = await fresh("gcp-firestore");
  const base = Object.fromEntries(Object.entries(stack)) as StackConfig;
  return core
    .validateStack({ ...base, ...change(base) })
    .map((issue) => `${issue.path}: ${issue.message}`);
}

import {
  createGcpRuntimeAuth,
  createHandler,
  createOidcVerifier,
  gcpHostBindings,
} from "@moriyoshi/errtraq-platform-cloud-run/handler";

const project = "example-project";
const region = "europe-west1";
const image = `registry.example/errtraq/app@sha256:${"a".repeat(64)}`;
const platform = (extra: Record<string, unknown> = {}) =>
  cloudRun({
    projectId: project,
    region,
    image,
    roles: ["ingest", "api", "consumer", "record", "cron"],
    split: ["ingest", "api", "consumer", "record", "cron"],
    ...extra,
  } as never);
describe("GCP stack validation", () => {
  it("rejects a stack name that does not start with a letter", async () => {
    expect((await issues(() => ({ name: "9stack" }))).join("\n")).toContain(
      "name: Stack name must start with a lowercase letter for platform cloud-run",
    );
    expect(
      (await issues(() => ({ name: "a9stack" }))).join("\n"),
    ).not.toContain("Stack name must start with a lowercase letter");
  });
  it("rejects an adapter binding that collides with the log level", async () => {
    const found = await issues((base) => ({
      blob: {
        ...base.blob,
        infra: {
          ...base.blob.infra,
          bindings: [
            {
              name: "ERRTRAQ_LOG_LEVEL",
              kind: "env",
              purpose: "primary",
              value: "debug",
            },
          ],
        },
      },
    }));
    expect(found.join("\n")).toContain("Reserved binding name");
  });
  it("renders a log level stack variable into every service", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, core, generate } = await fresh("gcp-firestore");
    const modified = core.resolveStack({
      ...Object.fromEntries(Object.entries(stack)),
      platform: platform({ logLevel: core.variable("LOG_LEVEL") }),
      variables: {
        ...stack.variables,
        LOG_LEVEL: { type: "string", default: "warn", sensitive: false },
      },
    });
    const result = generate(modified, options);
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    for (const fn of Object.values(root.module.platform.functions) as {
      environment: Record<string, string>;
    }[])
      expect(fn.environment.ERRTRAQ_LOG_LEVEL).toBe(`\${var.LOG_LEVEL}`);
  });
  it("accepts the unmodified variant", async () => {
    expect(await issues(() => ({}))).toEqual([]);
  });
  it("requires a project and a region on the google provider", async () => {
    const found = await issues(
      (base) =>
        ({
          providers: {
            google: { ...base.providers?.google, project: undefined },
          },
        }) as never,
    );
    expect(found.join("\n")).toContain(
      "Project is required for the Google provider",
    );
    const noRegion = await issues(
      (base) =>
        ({
          providers: {
            google: { ...base.providers?.google, region: undefined },
          },
        }) as never,
    );
    expect(noRegion.join("\n")).toContain(
      "Region is required for the Google provider",
    );
  });
  it("accepts the GCP archive and rejects an archive of another cloud", async () => {
    const { default: aws } = await import("./aws-dynamodb-archive.js");
    const found = await issues(() => ({ archive: aws.archive }));
    expect(found.join("\n")).toContain("Missing provider");
    expect(found.join("\n")).not.toContain("does not support an archive");
  });
  it("rejects an ack deadline below six consumer timeouts", async () => {
    const found = await issues(() => ({
      queue: pubsubQueue({ projectId: project, region, ackDeadlineSec: 100 }),
      platform: platform({
        settings: { consumer: { timeoutSec: 30 }, record: { timeoutSec: 30 } },
      }),
    }));
    expect(found.join("\n")).toContain(
      "at least six times the consumer timeout",
    );
  });
  it("states the ack deadline maximum when the consumer timeout cannot fit", async () => {
    const found = await issues(() => ({
      queue: pubsubQueue({ projectId: project, region, ackDeadlineSec: 600 }),
      platform: platform({
        settings: { consumer: { timeoutSec: 200 }, record: { timeoutSec: 30 } },
      }),
    }));
    expect(found.join("\n")).toContain("cannot exceed 600 seconds");
    expect(found.join("\n")).toContain("at most 100 seconds");
    const fits = await issues(() => ({
      queue: pubsubQueue({ projectId: project, region, ackDeadlineSec: 600 }),
      platform: platform({
        settings: { consumer: { timeoutSec: 100 }, record: { timeoutSec: 30 } },
      }),
    }));
    expect(fits).toEqual([]);
  });
  it("enforces the platform dead-letter attempt floor", async () => {
    const found = await issues(() => {
      const queue = pubsubQueue({ projectId: project, region });
      const settings = queue.infra.topics?.settings;
      if (settings?.shared)
        settings.shared = {
          ...settings.shared,
          dlq: { enabled: true, maxReceiveCount: 3 },
        };
      return { queue };
    });
    expect(found.join("\n")).toContain(
      "maxReceiveCount on platform cloud-run must be at least 5",
    );
  });
  it("rejects a topic mapping that contradicts the Pub/Sub mode", async () => {
    const found = await issues(() => {
      const queue = pubsubQueue({ projectId: project, region, mode: "shared" });
      const routes = queue.infra.topics?.routes;
      if (routes)
        routes.notifications = {
          ...routes.notifications,
          physical: "notifications",
        };
      return { queue };
    });
    expect(found.join("\n")).toContain(
      "Shared topics must use the same physical queue",
    );
  });
  it("requires ordered delivery on the record queue", async () => {
    const found = await issues(() => {
      const queue = pubsubQueue({ projectId: project, region });
      const record = queue.infra.topics?.routes.record;
      if (queue.infra.topics && record)
        queue.infra.topics.routes.record = {
          physical: record.physical,
          producerBinding: record.producerBinding,
        };
      return { queue };
    });
    expect(found.join("\n")).toContain(
      "Grouped recording requires per-key serial delivery",
    );
  });
  it("still rejects a pull-only queue on a function platform", async () => {
    const found = await issues(() => ({ queue: memoryQueue() as never }));
    expect(found.join("\n")).toMatch(
      /Pull-only queues require long-lived compute/,
    );
  });
  it("lists ambient credentials as a platform feature the Cloud SQL store needs", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, core } = await fresh("gcp-cloudsql");
    const { default: aws } = await import("./aws-dynamodb.js");
    const found = core
      .validateStack({
        ...(Object.fromEntries(Object.entries(stack)) as StackConfig),
        platform: aws.platform,
      })
      .map((issue) => issue.message);
    expect(found).toContain("Platform does not provide ambient-credentials");
  });
  it("rejects labels Google would refuse", async () => {
    const found = await issues(
      (base) =>
        ({
          providers: {
            google: { ...base.providers?.google, tags: { App: "errtraq" } },
          },
        }) as never,
    );
    expect(found.join("\n")).toContain("Google labels need lowercase");
  });
});
describe("subscription to consumer mapping", () => {
  it("delivers the reserved subscription name as the event source and routes a push to it", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { stack, core } = await fresh("gcp-firestore");
    const plan = core.deployedPlan(stack, "consumer");
    expect(plan.queueConsumers).toEqual([
      {
        physical: "shared",
        topics: ["ingest"],
        eventSourceBinding: "ERRTRAQ_QUEUE_SOURCE_SHARED",
      },
    ]);
    const subscription = `projects/${project}/subscriptions/gcp-firestore-shared`;
    const environment: Record<string, string> = {
      ERRTRAQ_BLOB_BUCKET: "bucket",
      ERRTRAQ_STORE_DATABASE: "store",
      ERRTRAQ_KV_DATABASE: "kv",
      ERRTRAQ_QUEUE_SHARED_TOPIC: `projects/${project}/topics/gcp-firestore-shared`,
      ERRTRAQ_QUEUE_RECORD_TOPIC: `projects/${project}/topics/gcp-firestore-record`,
      ERRTRAQ_QUEUE_SOURCE_SHARED: subscription,
      // Never reached: the construction below must not call the network.
      GCE_METADATA_HOST: "127.0.0.1:1",
    };
    const auth = createGcpRuntimeAuth(environment);
    const verifyPush = createOidcVerifier({
      audience: "errtraq-push",
      email: "push@example-project.iam.gserviceaccount.com",
      requireEmail: true,
      verify: async () => ({}) as never,
    });
    const built = await core.constructDeployedPlan(
      plan,
      environment,
      (name) => import(/* @vite-ignore */ name),
      undefined,
      undefined,
      gcpHostBindings(auth, (request) => verifyPush(request.headers as never)),
    );
    try {
      const adapters = Object.fromEntries(
        plan.selections
          .filter((item) => !item.path.includes("."))
          .map((item) => [item.kind, built.instances.get(item.path)]),
      );
      const handler = createHandler({
        roles: ["consumer"],
        http: [],
        recordMode: "grouped",
        queuePhysicals: ["shared"],
        adapters: adapters as never,
      });
      const body = (sub: string) =>
        JSON.stringify({
          message: {
            data: btoa(
              JSON.stringify({
                key: "0123456789abcdef0123456789abcdef",
                body: {
                  projectId: "1",
                  blobKey: "envelopes/1/x",
                  receivedAt: "2026-11-26T00:00:00.000Z",
                },
              }),
            ),
            attributes: { "errtraq-topic": "ingest" },
            messageId: "m1",
            publishTime: "2026-11-26T00:00:00Z",
          },
          subscription: sub,
          deliveryAttempt: 1,
        });
      const push = (sub: string) =>
        handler(
          new Request("https://service.test/_errtraq/push/shared", {
            method: "POST",
            headers: { authorization: "Bearer a.b.c" },
            body: body(sub),
          }),
        );
      // The delivered name is the one the queue adapter maps to the consumer; others are invalid.
      expect((await push(subscription)).status).not.toBe(400);
      expect((await push(`${subscription}-other`)).status).toBe(400);
    } finally {
      await built.close();
    }
  });
});
