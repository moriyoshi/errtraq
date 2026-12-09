import {
  ARCHIVE_ROLE_DEFAULTS,
  output,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import {
  ARCHIVE_TIMEOUT_SEC,
  cloudRun,
  configSchema,
  FUNCTION_DEFAULTS,
  manifest,
} from "./stack.js";

const base = {
  projectId: "example-project",
  region: "europe-west1",
  image: variable("CLOUD_RUN_IMAGE"),
};
const digest = `registry.example/team/app@sha256:${"b".repeat(64)}`;

describe("cloud-run config", () => {
  it("requires an explicit project and region, never defaulting them", () => {
    expect(() => configSchema.parse({ image: base.image })).toThrow();
    const { region: _region, ...noRegion } = base;
    expect(() => configSchema.parse(noRegion)).toThrow();
    const { projectId: _project, ...noProject } = base;
    expect(() => configSchema.parse(noProject)).toThrow();
    expect(() => configSchema.parse({ ...base, region: "tokyo" })).toThrow();
  });
  it("accepts an image by digest or a stack variable and rejects a tag", () => {
    expect(cloudRun({ ...base, image: digest }).config).toMatchObject({
      image: digest,
    });
    expect(cloudRun(base).config).toMatchObject({ image: base.image });
    expect(() =>
      cloudRun({ ...base, image: "registry.example/team/app:latest" }),
    ).toThrow();
  });
  it("validates the log level and permits a Terraform string variable", () => {
    expect(configSchema.parse(base).logLevel).toBe("info");
    for (const logLevel of ["debug", "info", "warn", "error"] as const)
      expect(configSchema.parse({ ...base, logLevel }).logLevel).toBe(logLevel);
    expect(
      configSchema.parse({ ...base, logLevel: variable("LOG_LEVEL") }).logLevel,
    ).toEqual(variable("LOG_LEVEL"));
    for (const logLevel of ["trace", "DEBUG", "", 42, null])
      expect(() => configSchema.parse({ ...base, logLevel })).toThrow();
  });
  it("defaults the roles like the AWS platform and the consumer timeout to 30 s", () => {
    const config = configSchema.parse(base);
    expect(config.roles).toEqual(["ingest", "api", "consumer", "cron"]);
    expect(config.settings.consumer?.timeoutSec).toBe(30);
    expect(config.oidcAudience).toBe("errtraq-push");
  });
  it("bounds the per-role settings", () => {
    for (const settings of [
      { ingest: { concurrency: 1001 } },
      { ingest: { cpu: 9 } },
      { ingest: { timeoutSec: 3601 } },
      { ingest: { ingress: "everywhere" } },
      { ingest: { vpcEgress: "none" } },
      { ingest: { unknown: 1 } },
    ])
      expect(() => configSchema.parse({ ...base, settings })).toThrow();
    expect(
      configSchema.parse({
        ...base,
        settings: {
          ingest: {
            memoryMb: 1024,
            cpu: 2,
            timeoutSec: 60,
            concurrency: 40,
            minInstances: 1,
            maxInstances: 5,
            ingress: "internal",
            vpcEgress: "all-traffic",
          },
        },
      }).settings.ingest,
    ).toMatchObject({ maxInstances: 5, vpcEgress: "all-traffic" });
  });
  it("ties the bootstrap secret name to the bootstrap role", () => {
    expect(() =>
      configSchema.parse({ ...base, roles: ["ingest", "bootstrap"] }),
    ).toThrow();
    expect(() =>
      configSchema.parse({ ...base, bootstrapSecretName: "errtraq-bootstrap" }),
    ).toThrow();
    expect(
      configSchema.parse({
        ...base,
        roles: ["ingest", "bootstrap"],
        split: ["ingest", "bootstrap"],
        bootstrapSecretName: "errtraq-bootstrap",
      }).settings.bootstrap?.timeoutSec,
    ).toBe(120);
  });
});
describe("cloud-run operatorMembers", () => {
  const withBootstrap = {
    ...base,
    roles: ["ingest", "bootstrap"] as ("ingest" | "bootstrap")[],
    split: ["ingest", "bootstrap"] as ("ingest" | "bootstrap")[],
    bootstrapSecretName: "errtraq-bootstrap",
  };
  it("accepts named principals and defaults to none", () => {
    expect(configSchema.parse(base).operatorMembers).toEqual([]);
    const members = [
      "user:operator@example.com",
      "group:ops@example.com",
      "serviceAccount:ci@example-project.iam.gserviceaccount.com",
      "domain:example.com",
    ];
    expect(
      configSchema.parse({ ...withBootstrap, operatorMembers: members })
        .operatorMembers,
    ).toEqual(members);
  });
  it("rejects public and malformed members", () => {
    for (const member of [
      "allUsers",
      "allAuthenticatedUsers",
      "user:allUsers",
      "operator@example.com",
      "user:",
      "user:a@b.co extra",
      "projectOwner:example-project",
      "",
    ])
      expect(() =>
        configSchema.parse({ ...withBootstrap, operatorMembers: [member] }),
      ).toThrow();
  });
  it("is only valid with the bootstrap role", () => {
    expect(() =>
      configSchema.parse({
        ...base,
        operatorMembers: ["user:operator@example.com"],
      }),
    ).toThrow(/bootstrap role/);
  });
  it("feeds the module's operator_members variable", () => {
    const selection = cloudRun({
      ...withBootstrap,
      operatorMembers: ["group:ops@example.com"],
    });
    const inputs = selection.infra.inputs(selection.config, {
      functions: [],
      triggers: [],
    } as never) as Record<string, unknown>;
    expect(inputs.operator_members).toEqual(["group:ops@example.com"]);
  });
});
describe("cloud-run manifest", () => {
  it("declares what core drives behaviour from", () => {
    expect(manifest).toMatchObject({
      id: "cloud-run",
      runtime: "node",
      compute: "function",
      authorization: "iam",
      bindingKinds: ["env", "secret"],
      groupedRecordQueues: ["queue-pubsub"],
      minQueueDlqAttempts: 5,
      supportsArchive: true,
      archiveRoleSettings: {
        timeoutSec: 100,
        memoryMb: ARCHIVE_ROLE_DEFAULTS.memoryMb,
      },
    });
    expect(manifest.provides).toContain("ambient-credentials");
    expect(manifest.reservedBindings).toContain("PORT");
    expect(manifest.reservedBindings).toContain("ERRTRAQ_HOST");
    expect(manifest.reservedBindings).toContain("ERRTRAQ_LOG_LEVEL");
  });
  it("gives the archive role a request timeout whose queue visibility fits Pub/Sub, one request per instance and 1 GiB", () => {
    const selection = cloudRun({
      ...base,
      roles: ["ingest", "consumer", "cron", "archive"],
      split: ["ingest", "consumer", "cron", "archive"],
    });
    const config = selection.config as {
      settings: { archive?: { timeoutSec: number; memoryMb: number } };
    };
    expect(config.settings.archive).toEqual({
      timeoutSec: 100,
      memoryMb: ARCHIVE_ROLE_DEFAULTS.memoryMb,
    });
    expect(config.settings.archive?.timeoutSec).toBe(ARCHIVE_TIMEOUT_SEC);
    // Six timeouts of visibility must fit the 600 s Pub/Sub maximum.
    expect(ARCHIVE_TIMEOUT_SEC * 6).toBeLessThanOrEqual(600);
    const view = {
      functions: [
        {
          id: "archive",
          roles: ["archive"],
          http: [],
          settings: { ...config.settings.archive },
          envBindings: [],
          secretBindings: [],
          policies: [],
          secretReads: [],
        },
      ],
      triggers: [
        {
          kind: "cron",
          functionId: "archive",
          name: "archive-planner",
          schedule: "0 * * * *",
        },
      ],
    };
    const inputs = selection.infra.inputs(
      selection.config as never,
      view as never,
    ) as {
      functions: Record<string, Record<string, unknown>>;
      cron_triggers: Record<string, Record<string, unknown>>;
    };
    expect(inputs.functions.archive).toMatchObject({
      roles: ["archive"],
      public: false,
      timeout_sec: 100,
      memory_mb: 1024,
      concurrency: 1,
      ingress: "internal",
    });
    expect(inputs.cron_triggers["archive-planner"]).toMatchObject({
      function_id: "archive",
      path: "/_errtraq/cron/archive-planner",
    });
  });
  it("describes functions for the module", () => {
    const selection = cloudRun({
      ...base,
      roles: ["ingest", "consumer", "cron"],
      split: ["ingest", "consumer", "cron"],
    });
    const view = {
      functions: ["ingest", "consumer", "cron"].map((id) => ({
        id,
        roles: [id],
        settings: id === "ingest" ? { maxInstances: 3, cpu: 2 } : {},
        artifact: { functionId: id },
        http: id === "ingest" ? ["ingest"] : [],
        envBindings: [],
        secretBindings: [],
        platformBindings: [],
        policies: [],
        secretReads: [],
      })),
      triggers: [],
    } as never;
    const inputs = selection.infra.inputs(selection.config, view) as {
      functions: Record<string, Record<string, unknown>>;
    };
    expect(inputs.functions.ingest).toMatchObject({
      public: true,
      ingress: "all",
      max_instances: 3,
      cpu: 2,
      concurrency: FUNCTION_DEFAULTS.concurrency,
      command: ["node", "/app/ingest/index.mjs"],
    });
    expect(inputs.functions.consumer).toMatchObject({
      public: false,
      ingress: "internal",
      concurrency: FUNCTION_DEFAULTS.consumerConcurrency,
    });
    expect(inputs.functions.cron).toMatchObject({
      concurrency: 1,
      ingress: "internal",
    });
    for (const fn of Object.values(inputs.functions))
      expect(fn.environment).toMatchObject({ ERRTRAQ_LOG_LEVEL: "info" });
    expect(inputs.functions.ingest?.environment).toMatchObject({
      ERRTRAQ_INGEST_RATE_LIMIT: "60",
      ERRTRAQ_OIDC_AUDIENCE: "errtraq-push",
    });
    expect(inputs.functions.consumer?.environment).not.toHaveProperty(
      "ERRTRAQ_INGEST_RATE_LIMIT",
    );
  });
  it("defaults Cloud SQL functions to two instances and preserves explicit overrides", () => {
    const selection = cloudRun(base);
    const functions = ["ingest", "consumer", "cron"].map((id) => ({
      id,
      roles: [id],
      http: id === "ingest" ? ["ingest"] : [],
      settings: id === "consumer" ? { maxInstances: 7, ingress: "all" } : {},
      envBindings:
        id === "ingest"
          ? [
              {
                binding: {
                  name: "ERRTRAQ_POSTGRES_INSTANCE",
                  value: "project:region:instance",
                },
              },
            ]
          : [],
      secretBindings: [],
      platformBindings: [],
      policies: [],
      secretReads: [],
    }));
    const inputs = selection.infra.inputs(selection.config, {
      functions,
      triggers: [],
    } as never) as { functions: Record<string, Record<string, unknown>> };
    expect(inputs.functions.ingest).toMatchObject({
      max_instances: 2,
      ingress: "all",
    });
    expect(inputs.functions.cron).toMatchObject({
      max_instances: 2,
      ingress: "internal",
    });
    expect(inputs.functions.consumer).toMatchObject({
      max_instances: 7,
      ingress: "all",
    });
  });
  it("treats a MySQL instance binding as Cloud SQL too", () => {
    const selection = cloudRun(base);
    const functions = ["ingest", "cron"].map((id) => ({
      id,
      roles: [id],
      http: id === "ingest" ? ["ingest"] : [],
      settings: {},
      envBindings:
        id === "ingest"
          ? [
              {
                binding: {
                  name: "ERRTRAQ_MYSQL_INSTANCE",
                  value: "project:region:instance",
                },
              },
            ]
          : [],
      secretBindings: [],
      platformBindings: [],
      policies: [],
      secretReads: [],
    }));
    const inputs = selection.infra.inputs(selection.config, {
      functions,
      triggers: [],
    } as never) as { functions: Record<string, Record<string, unknown>> };
    expect(inputs.functions.ingest).toMatchObject({ max_instances: 2 });
    expect(inputs.functions.ingest?.environment).toMatchObject({
      ERRTRAQ_MYSQL_INSTANCE: "project:region:instance",
    });
  });
  it("allows remote bootstrap by default and honors an internal ingress override", () => {
    const selection = cloudRun({
      ...base,
      roles: ["bootstrap"],
      split: ["bootstrap"],
      http: [],
      bootstrapSecretName: "bootstrap-secret",
    });
    const fn = {
      id: "bootstrap",
      roles: ["bootstrap"],
      http: [],
      settings: {},
      envBindings: [],
      secretBindings: [],
      platformBindings: [],
      policies: [],
      secretReads: [],
    };
    const inputs = (settings: Record<string, string>) =>
      selection.infra.inputs(selection.config, {
        functions: [{ ...fn, settings }],
        triggers: [],
      } as never) as {
        functions: Record<string, { ingress: string; public: boolean }>;
      };
    expect(inputs({}).functions.bootstrap).toMatchObject({
      ingress: "all",
      public: false,
    });
    expect(inputs({ ingress: "internal" }).functions.bootstrap).toMatchObject({
      ingress: "internal",
      public: false,
    });
  });
});

const grants = [
  {
    claim: "email",
    value: "a@example.com",
    org: "errtraq",
    scopes: ["event:read"],
  },
];
const iapRaw: Record<string, unknown> = {
  kind: "signed",
  preset: "google-iap",
  grants,
};
/** The signed google-iap settings, optionally with extra keys, typed loosely for the tests. */
const iapProxy = (extra: Record<string, unknown> = {}) =>
  ({ ...iapRaw, ...extra }) as never;
/** A deployment with an ingest service and an API service of its own, or one shared service. */
function view(shared = false, apiEnvironment: Record<string, string> = {}) {
  const fn = (id: string, roles: string[], http: string[], env = {}) => ({
    id,
    roles,
    settings: {},
    artifact: { functionId: id },
    http,
    envBindings: Object.entries(env).map(([name, value]) => ({
      binding: { name, value },
    })),
    secretBindings: [],
    platformBindings: [],
    policies: [],
    secretReads: [],
  });
  return {
    functions: shared
      ? [fn("shared", ["ingest", "api"], ["ingest", "api"])]
      : [
          fn("ingest", ["ingest"], ["ingest"]),
          fn("api", ["api"], ["api"], apiEnvironment),
        ],
    triggers: [],
  } as never;
}
type Inputs = Record<string, unknown> & {
  functions: Record<string, { public: boolean; environment: object }>;
};
const run = (extra: Record<string, unknown>, deployment = view()) => {
  const selection = cloudRun({ ...base, ...extra } as never);
  return selection.infra.inputs(selection.config, deployment) as Inputs;
};

describe("cloud-run UI hosting and API settings", () => {
  it("serves the UI from the API service only", () => {
    const inputs = run({ ui: { directory: "../packages/ui/dist" } });
    expect(inputs.functions.api?.environment).toMatchObject({
      ERRTRAQ_UI_DIR: "/app/ui",
    });
    expect(inputs.functions.ingest?.environment).not.toHaveProperty(
      "ERRTRAQ_UI_DIR",
    );
    expect(inputs.functions.ingest?.public).toBe(true);
    expect(inputs.functions.api?.public).toBe(true);
  });
  it("moves the UI and IAP to a web front and keeps the API service public", () => {
    const inputs = run({
      ui: { directory: "dist", service: "web" },
      iap: { members: ["user:a@example.com"] },
      proxyAuth: iapProxy(),
    });
    expect(inputs.web).toEqual({
      memory_mb: 256,
      cpu: 1,
      timeout_sec: 30,
      concurrency: 80,
      min_instances: 0,
      max_instances: 20,
      log_level: "info",
    });
    expect(inputs.iap).toEqual({ members: ["user:a@example.com"] });
    // Bearer JWT clients reach the API service; IAP guards the web front.
    expect(inputs.functions.api?.public).toBe(true);
    expect(inputs.functions.api?.environment).not.toHaveProperty(
      "ERRTRAQ_UI_DIR",
    );
    expect(manifest.reservedBindings).toContain("ERRTRAQ_WEB_API_URL");
  });
  it("sizes the web front and takes its public URL for links meant for people", () => {
    const inputs = run({
      ui: {
        directory: "dist",
        service: "web",
        publicUrl: variable("web_url"),
        settings: { memoryMb: 512, maxInstances: 4 },
      },
    });
    expect(inputs.web).toMatchObject({
      memory_mb: 512,
      max_instances: 4,
      public_url: variable("web_url"),
    });
    // Without iap the API service is public as before, and nothing is guarded.
    expect(inputs).not.toHaveProperty("iap");
    expect(inputs.functions.api?.public).toBe(true);
  });
  it("refuses web front settings without a web front", () => {
    for (const ui of [
      { directory: "dist", publicUrl: "https://errtraq.example.com" },
      { directory: "dist", service: "api", settings: { memoryMb: 512 } },
      {
        directory: "dist",
        service: "web",
        publicUrl: "https://x.example.com/ui",
      },
      { directory: "dist", service: "elsewhere" },
    ])
      expect(
        () => cloudRun({ ...base, ui } as never),
        JSON.stringify(ui),
      ).toThrow();
  });
  it("delivers public URLs, CORS origins and sign-in settings as module inputs", () => {
    const inputs = run({
      publicIngestUrl: "https://ingest.example.com/prefix",
      publicApiUrl: variable("api_url"),
      apiCorsOrigins: ["https://ui.example.com"],
      oidc: {
        issuer: variable("issuer"),
        audience: "errtraq",
        grants,
      },
      proxyAuth: iapProxy({ audience: variable("aud") }),
    });
    expect(inputs).toMatchObject({
      ingest_public_url: "https://ingest.example.com/prefix",
      public_api_url: variable("api_url"),
      api_cors_origins: ["https://ui.example.com"],
      auth_config: { oidc: { audience: "errtraq" }, proxy: { kind: "signed" } },
    });
    for (const name of [
      "ERRTRAQ_PUBLIC_API_URL",
      "ERRTRAQ_PUBLIC_INGEST_URL",
      "ERRTRAQ_AUTH_CONFIG",
      "ERRTRAQ_API_CORS_ORIGINS",
      "ERRTRAQ_UI_DIR",
    ])
      expect(manifest.reservedBindings).toContain(name);
  });
  it("validates the URLs and origins", () => {
    for (const bad of [
      { publicIngestUrl: "ingest.example.com" },
      { publicIngestUrl: "https://u:p@ingest.example.com" },
      { publicApiUrl: "https://errtraq.example.com/app" },
      { publicApiUrl: "ftp://errtraq.example.com" },
      { apiCorsOrigins: ["*"] },
      { apiCorsOrigins: ["https://ui.example.com/"] },
      { apiCorsOrigins: [] },
      { ui: { directory: "" } },
    ])
      expect(
        () => cloudRun({ ...base, ...bad } as never),
        String(bad),
      ).toThrow();
  });
  it("allows API CORS next to the ingest CORS because the application scopes it to /api/0", () => {
    expect(
      run({ apiCorsOrigins: ["https://ui.example.com"] }).api_cors_origins,
    ).toEqual(["https://ui.example.com"]);
  });
  it("refuses ui, iap, proxyAuth, oidc and apiCorsOrigins when ingest and api share a service", () => {
    const shared = {
      roles: ["ingest", "api"],
      split: [],
      http: ["ingest", "api"],
    };
    const cases: [string, Record<string, unknown>][] = [
      ["ui", { ui: { directory: "dist" } }],
      [
        "iap",
        { iap: { members: ["user:a@example.com"] }, proxyAuth: iapProxy() },
      ],
      ["proxyAuth", { proxyAuth: iapProxy({ audience: "x" }) }],
      [
        "oidc",
        { oidc: { issuer: "https://idp.example.com", audience: "a", grants } },
      ],
      ["apiCorsOrigins", { apiCorsOrigins: ["https://ui.example.com"] }],
    ];
    for (const [name, extra] of cases)
      expect(
        () => cloudRun({ ...base, ...shared, ...extra } as never),
        name,
      ).toThrow(
        new RegExp(`${name} needs the api role in a service of its own`),
      );
    // Splitting either role away accepts every one of them.
    for (const split of [["api"], ["ingest"], ["ingest", "api"]])
      for (const [name, extra] of cases)
        expect(
          () => cloudRun({ ...base, ...shared, split, ...extra } as never),
          `${name} with split ${split}`,
        ).not.toThrow();
  });
  it("accepts the default layout with every setting", () => {
    expect(() =>
      cloudRun({
        ...base,
        ui: { directory: "dist" },
        apiCorsOrigins: ["https://ui.example.com"],
        iap: { members: ["user:a@example.com"] },
        proxyAuth: iapProxy(),
      }),
    ).not.toThrow();
  });
  it("refuses unsigned proxy headers and wildcard-ish sign-in settings", () => {
    expect(() =>
      cloudRun({
        ...base,
        proxyAuth: {
          kind: "unsigned",
          preset: "custom",
          secret: variable("s"),
          mapping: {},
        },
      } as never),
    ).toThrow(/Unsigned identity headers are not supported on Cloud Run/);
    expect(() =>
      cloudRun({
        ...base,
        oidc: { issuer: "http://idp.example.com" },
      } as never),
    ).toThrow();
  });
  it("needs a signed google-iap proxy for iap, and only named members", () => {
    const iap = { members: ["user:a@example.com"] };
    expect(() => cloudRun({ ...base, iap })).toThrow(/google-iap/);
    expect(() =>
      cloudRun({
        ...base,
        iap,
        proxyAuth: iapProxy({ preset: "cloudflare-access", team: "t" }),
      } as never),
    ).toThrow(/google-iap/);
    for (const member of ["allUsers", "allAuthenticatedUsers", "a@example.com"])
      expect(() =>
        cloudRun({
          ...base,
          iap: { members: [member] },
          proxyAuth: iapProxy(),
        }),
      ).toThrow();
    expect(() =>
      cloudRun({ ...base, iap: { members: [] }, proxyAuth: iapProxy() }),
    ).toThrow();
  });
  it("requires an audience for google-iap without iap, defaults it with iap", () => {
    expect(() => cloudRun({ ...base, proxyAuth: iapProxy() })).toThrow(
      /audience/,
    );
    const inputs = run({
      iap: { members: ["user:a@example.com"] },
      proxyAuth: iapProxy(),
    });
    // The module fills the audience from the project number; the stack leaves it out.
    expect(inputs.auth_config).toEqual({ proxy: iapRaw });
    expect(inputs.iap).toEqual({ members: ["user:a@example.com"] });
    expect(inputs.functions.api?.public).toBe(false);
    expect(inputs.functions.ingest?.public).toBe(true);
  });
  it("keeps IAP off the ingest service and needs an API service of its own with ingress all", () => {
    const iap = {
      iap: { members: ["user:a@example.com"] },
      proxyAuth: iapProxy(),
    };
    const selection = cloudRun({ ...base, ...iap });
    const bad = {
      functions: [
        {
          ...(view(false) as { functions: object[] }).functions[1],
          roles: ["api", "cron"],
        },
      ],
      triggers: [],
    } as never;
    expect(() => selection.infra.inputs(selection.config, bad)).toThrow(
      /service of its own/,
    );
    const apiView = view() as unknown as {
      functions: { settings: object }[];
    };
    const internalView = {
      ...apiView,
      functions: [
        apiView.functions[0],
        { ...apiView.functions[1], settings: { ingress: "internal" } },
      ],
    } as never;
    expect(() =>
      selection.infra.inputs(selection.config, internalView),
    ).toThrow(/ingress "all"/);
  });
  it("refuses a variable reference that is not a stack variable in sign-in settings", () => {
    expect(() =>
      run({
        oidc: {
          issuer: { $ref: "env", name: "ISSUER" },
          audience: "a",
          grants,
        },
      }),
    ).toThrow();
  });
  it("bounds each delivered environment variable to Cloud Run's 32 KB", () => {
    const big = Array.from({ length: 60 }, (_, i) => ({
      claim: "groups",
      value: `${"g".repeat(200)}${i}`,
      org: "errtraq",
      scopes: ["event:read"],
    }));
    // 50 grants at most, so the configured cap (30 KB) is never the binding one here.
    expect(() =>
      cloudRun({
        ...base,
        oidc: { issuer: "https://idp.example.com", audience: "a", grants: big },
      } as never),
    ).toThrow();
    expect(() =>
      run(
        { publicApiUrl: "https://errtraq.example.com" },
        view(false, { ERRTRAQ_BIG: "x".repeat(40000) }),
      ),
    ).toThrow(/32 KB/);
  });
  it("refuses devIssuer, which exists on the standalone platform only", () => {
    expect(() => cloudRun({ ...base, devIssuer: true } as never)).toThrow(
      /standalone/,
    );
  });
  it("accepts several issuers and refuses duplicates", () => {
    const one = { issuer: "https://idp.example.com", audience: "a", grants };
    expect(() =>
      cloudRun({
        ...base,
        issuers: [
          one,
          { ...one, issuer: "https://other.example.com" },
          {
            preset: "gitlab",
            issuer: "https://gitlab.example.com",
            audience: "errtraq",
            grants,
          },
        ],
      } as never),
    ).not.toThrow();
    expect(() => cloudRun({ ...base, issuers: [one, one] } as never)).toThrow(
      /distinct/,
    );
  });
  it("accepts literals, variables and module outputs for the VPC, and attaches every service by default", () => {
    const platform = cloudRun({
      ...base,
      vpc: {
        network: output("kv", "network"),
        subnetwork: output("kv", "subnetwork"),
      },
    });
    const inputs = platform.infra.inputs(platform.config, {
      functions: [],
      triggers: [],
    } as never);
    expect(inputs.vpc_network).toEqual(output("kv", "network"));
    expect(inputs.vpc_subnetwork).toEqual(output("kv", "subnetwork"));
    expect(manifest.infrastructureConfigReferences).toMatchObject({
      "vpc.network": "string",
      "vpc.subnetwork": "string",
    });
    expect(manifest.infrastructureOutputReferences).toEqual([
      "vpc.network",
      "vpc.subnetwork",
    ]);
    expect(manifest.provides).toContain("vpc");
    expect(manifest.featureConfig).toEqual({ vpc: ["vpc"] });
    expect(
      cloudRun({ ...base, vpc: { network: "vpc", subnetwork: "run" } }).config,
    ).toMatchObject({ vpc: { network: "vpc", subnetwork: "run" } });
    expect(() =>
      cloudRun({
        ...base,
        vpc: { network: variable("NETWORK"), subnetwork: variable("RUN") },
      }),
    ).not.toThrow();
    // Other fields take no output: only the declared infrastructure fields do.
    expect(() =>
      cloudRun({ ...base, logLevel: output("kv", "x") as never }),
    ).toThrow();
    expect(() =>
      cloudRun({ ...base, vpc: { network: "vpc" } as never }),
    ).toThrow();
    expect(cloudRun(base).config).toMatchObject({ vpcAttach: "all" });
    expect(cloudRun({ ...base, vpcAttach: "required" }).config).toMatchObject({
      vpcAttach: "required",
    });
    expect(() => cloudRun({ ...base, vpcAttach: "some" as never })).toThrow();
  });
  it("marks a service outside the VPC only with vpcAttach required, and only when another holds a feature", () => {
    const deployment = (features: Record<string, string[]>) =>
      ({
        functions: Object.entries(features).map(([id, requiredFeatures]) => ({
          id,
          roles: [id],
          http: [],
          settings: {},
          envBindings: [],
          secretBindings: [],
          policies: [],
          secretReads: [],
          requiredFeatures,
        })),
        triggers: [],
      }) as never;
    const vpc = { network: "vpc", subnetwork: "run" };
    const functionsOf = (config: object, features: Record<string, string[]>) =>
      cloudRun({ ...base, ...config }).infra.inputs(
        configSchema.parse({ ...base, ...config }),
        deployment(features),
      ).functions as Record<string, Record<string, unknown>>;
    const features = { ingest: ["vpc"], notifier: [] };
    for (const fn of Object.values(functionsOf({ vpc }, features)))
      expect("vpc" in fn).toBe(false);
    const required = functionsOf({ vpc, vpcAttach: "required" }, features);
    expect("vpc" in (required.ingest ?? {})).toBe(false);
    expect(required.notifier?.vpc).toBe(false);
    // Nothing requires the VPC: every service joins, so none is stranded outside it.
    for (const fn of Object.values(
      functionsOf({ vpc, vpcAttach: "required" }, { ingest: [], notifier: [] }),
    ))
      expect("vpc" in fn).toBe(false);
  });
});

describe("cloud-run release role (R2b)", () => {
  const releaseView = () =>
    ({
      functions: [
        {
          id: "api",
          roles: ["api"],
          settings: {},
          artifact: { functionId: "api" },
          http: ["api"],
          envBindings: [],
          secretBindings: [],
          platformBindings: [],
          policies: [],
          secretReads: [],
        },
        {
          id: "release",
          roles: ["release"],
          settings: { timeoutSec: 120, memoryMb: 1024 },
          artifact: { functionId: "release" },
          http: ["release"],
          envBindings: [],
          secretBindings: [],
          platformBindings: [],
          policies: [],
          secretReads: [],
        },
      ],
      triggers: [],
    }) as never;
  const roles = ["ingest", "api", "consumer", "cron", "release"];
  it("accepts the role, exposes it on its own origin and sizes it for a bundle assemble", () => {
    const platform = cloudRun({ ...base, roles } as never);
    expect(platform.manifest.supportsRelease).toBe(true);
    const config = platform.config as {
      http: string[];
      settings: Record<string, unknown>;
    };
    expect(config.http).toEqual(["ingest", "api", "release"]);
    expect(config.settings.release).toEqual({
      timeoutSec: 120,
      memoryMb: 1024,
    });
    expect(
      (
        cloudRun({
          ...base,
          roles,
          settings: { release: { timeoutSec: 300 } },
        } as never).config as { settings: Record<string, unknown> }
      ).settings.release,
    ).toEqual({ timeoutSec: 300, memoryMb: 1024 });
    expect(platform.infra.module.outputs).toMatchObject({
      release_url: "string",
    });
    expect(manifest.reservedBindings).toContain("ERRTRAQ_RELEASE_URL");
    expect(manifest.infrastructureConfigReferences).toHaveProperty(
      "releaseUrl",
    );
  });
  it("makes the release service a public service of its own with its sizing, and the origin reaches the API module input", () => {
    const inputs = run(
      {
        roles: ["api", "release"],
        split: ["api", "release"],
        releaseUrl: variable("RELEASE_URL"),
      },
      releaseView(),
    ) as Inputs & {
      release_public_url: unknown;
      functions: Record<string, Record<string, unknown>>;
    };
    expect(inputs.release_public_url).toEqual(variable("RELEASE_URL"));
    expect(inputs.functions.release).toMatchObject({
      roles: ["release"],
      http: ["release"],
      public: true,
      timeout_sec: 120,
      memory_mb: 1024,
      ingress: "all",
    });
    expect(inputs.functions.api).toMatchObject({ public: true });
    // The release service never serves the UI.
    expect(inputs.functions.release?.environment).not.toHaveProperty(
      "ERRTRAQ_UI_DIR",
    );
  });
  it("keeps the release service public beside an API service behind IAP", () => {
    const inputs = run(
      {
        roles: ["api", "release"],
        split: ["api", "release"],
        proxyAuth: iapProxy(),
        iap: { members: ["user:a@example.com"] },
      },
      releaseView(),
    );
    expect(inputs.functions.api?.public).toBe(false);
    expect(inputs.functions.release?.public).toBe(true);
  });
  it("refuses a release origin without the role, a private ingress and a shared service", () => {
    expect(() =>
      cloudRun({
        ...base,
        releaseUrl: "https://release.example.test",
      } as never),
    ).toThrow(/releaseUrl is invalid without the release role/);
    expect(() =>
      cloudRun({
        ...base,
        roles,
        releaseUrl: "https://release.example.test/path",
      } as never),
    ).toThrow();
    expect(() =>
      cloudRun({
        ...base,
        roles,
        settings: { release: { ingress: "internal" } },
      } as never),
    ).toThrow(/release service must be reachable/);
    expect(
      (
        cloudRun({
          ...base,
          roles,
          releaseUrl: variable("RELEASE_URL"),
        } as never).config as { releaseUrl?: unknown }
      ).releaseUrl,
    ).toEqual(variable("RELEASE_URL"));
    const shared = releaseView() as unknown as {
      functions: { roles: string[]; http: string[] }[];
    };
    shared.functions[1]!.roles = ["api", "release"];
    const selection = cloudRun({ ...base, roles: ["api", "release"] } as never);
    expect(() =>
      selection.infra.inputs(selection.config, shared as never),
    ).toThrow(/release role needs a service of its own/);
  });
});
