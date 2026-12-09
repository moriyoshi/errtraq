import { IMAGE_EXTENSION_DIRECTORY } from "@moriyoshi/errtraq-archive-iceberg/stack";
import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import {
  type DeployedPlan,
  type Logger,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import {
  MemoryActiveStore,
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import archiveStack from "../../../../stacks/kubernetes-archive.ts";
import { createRoleRuntime } from "./app.js";
import { runRole } from "./entry.js";
import { archiveRegion, createArchiveCredentials } from "./identity.js";
import {
  ARCHIVE_EXTENSION_DIRECTORY,
  configSchema,
  hostedCronJobs,
  kubernetesArchiveProblem,
  manifest,
} from "./stack.js";
import { kubernetesValues } from "./values.js";

const issues = (stack: unknown) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const swap = (base: unknown, patch: Record<string, unknown>) =>
  ({
    ...Object.fromEntries(Object.entries(base as object)),
    ...patch,
  }) as never;
/** The example archive stack with one setting of the archive selection replaced. */
type RawArchive = {
  catalog: Record<string, unknown>;
  engine: Record<string, unknown>;
};
const withArchive = (
  patch: (config: RawArchive) => void,
  authorization = true,
) => {
  const base = (
    archiveStack as unknown as {
      archive: { manifest: object; config: RawArchive };
    }
  ).archive;
  const config = structuredClone(base.config);
  patch(config);
  return swap(archiveStack, {
    archive: {
      ...base,
      manifest: authorization
        ? base.manifest
        : { ...base.manifest, adapterAuthorization: undefined },
      config,
    },
  });
};
const silent = (): Logger =>
  ({ debug() {}, info() {}, warn() {}, error() {} }) as unknown as Logger;

describe("the archive role on Kubernetes (K-D6)", () => {
  it("declares a dedicated archive role reached through the workload identity", () => {
    expect(manifest.supportsArchive).toBe(true);
    expect(manifest.dedicatedArchiveRole).toBe(true);
    expect(manifest.workloadIdentity).toBe(true);
    expect(ARCHIVE_EXTENSION_DIRECTORY).toBe(IMAGE_EXTENSION_DIRECTORY);
  });
  it("accepts the S3 Tables stack and gives the archive role its own workload, jobs and queue", () => {
    expect(issues(archiveStack)).toEqual([]);
    const resolved = resolveStack(archiveStack);
    expect(resolved.platform.config).toMatchObject({
      roles: expect.arrayContaining(["archive"]),
      split: expect.arrayContaining(["archive"]),
    });
    const { values } = kubernetesValues(resolved, {});
    const workloads = values.workloads as Record<
      string,
      { imageVariant?: string }
    >;
    expect(workloads.archive).toMatchObject({
      roles: ["archive"],
      imageVariant: "archive",
      workloadIdentity: true,
      tmpSizeLimit: "1Gi",
    });
    expect(workloads.api).toMatchObject({
      imageVariant: "archive",
      workloadIdentity: true,
    });
    for (const id of ["ingest", "consumer", "cron"])
      expect(workloads[id].imageVariant).toBeUndefined();
    // The planner and housekeeping run where the engine and the lease are; cron keeps the rest.
    const jobs = values.cronJobs as Record<string, { workload: string }>;
    expect(
      Object.fromEntries(
        Object.entries(jobs).map(([name, job]) => [name, job.workload]),
      ),
    ).toEqual({
      "staged-recovery": "cron",
      "bundle-cleanup": "cron",
      "archive-planner": "archive",
      retention: "archive",
      "project-delete": "archive",
    });
    expect(
      hostedCronJobs({ archive: true, subjectIndex: {} as never }).map(
        (job) => `${job.name}:${job.role}`,
      ),
    ).toEqual([
      "staged-recovery:cron",
      "bundle-cleanup:cron",
      "archive-planner:archive",
      "retention:archive",
      "erasure-worker:archive",
      "project-delete:archive",
    ]);
  });
  it("delivers no static object-store credential to the archive pod, and keeps the others' key pair", () => {
    const { values } = kubernetesValues(resolveStack(archiveStack), {});
    const workloads = values.workloads as Record<
      string,
      { env: Record<string, string>; secrets: string[] }
    >;
    const archive = workloads.archive as (typeof workloads)[string];
    const names = [...Object.keys(archive.env), ...archive.secrets];
    expect(
      names.filter((name) => /ACCESS_KEY|SESSION_TOKEN|AWS_/.test(name)),
    ).toEqual([]);
    expect(archive.secrets).toEqual([
      "ERRTRAQ_DATABASE_URL_ARCHIVE",
      "ERRTRAQ_NATS_CREDENTIALS",
    ]);
    for (const id of ["ingest", "consumer", "cron", "api"])
      expect(workloads[id]?.secrets).toContain("ERRTRAQ_S3_ACCESS_KEY_ID");
    // The archive user is the only database credential of the pod; no other pod holds it.
    for (const [id, w] of Object.entries(workloads))
      expect(w.secrets.includes("ERRTRAQ_DATABASE_URL_ARCHIVE")).toBe(
        id === "archive",
      );
  });
  it("refuses a blob selection that would hand the archive pod its key pair", () => {
    const blob = existingS3Blob({
      bucket: "errtraq-events",
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1",
      accessKeyId: variable("ERRTRAQ_S3_ACCESS_KEY_ID"),
      secretAccessKey: variable("ERRTRAQ_S3_SECRET_ACCESS_KEY"),
    });
    // The platform's infra inputs run during validation, so the stack never resolves.
    const problems = issues(swap(archiveStack, { blob })).join("\n");
    expect(problems).toContain("K-D6");
    expect(problems).toContain("withholdKeysFrom");
  });
  it("needs the archive image and a workload of its own", () => {
    const base = {
      image: "registry.example.com/errtraq/errtraq",
      publicIngestUrl: "https://i.example.com",
      roles: ["ingest", "api", "archive"],
    };
    const messages = (extra: Record<string, unknown>) => {
      const result = configSchema.safeParse({ ...base, ...extra });
      return result.success
        ? []
        : result.error.issues.map((item) => item.message);
    };
    expect(messages({ split: ["ingest", "api", "archive"] }).join()).toContain(
      "needs archiveImage",
    );
    expect(
      messages({
        split: ["ingest", "api"],
        archiveImage: "registry.example.com/errtraq/errtraq-archive",
      }).join(),
    ).toContain("archive role must be in split");
    expect(
      messages({
        split: ["ingest", "archive"],
        archiveImage: "registry.example.com/errtraq/errtraq-archive",
      }).join(),
    ).toContain("api role must be in split");
    expect(
      messages({
        roles: ["ingest", "api"],
        split: ["ingest", "api"],
        archiveImage: "registry.example.com/errtraq/errtraq-archive",
      }).join(),
    ).toContain("only valid with an archive");
  });
});

describe("what the archive selection may be on Kubernetes (K-D6)", () => {
  const k = "K-D6";
  it("refuses every form that needs a static credential, naming the decision", () => {
    const refused: [string, (config: RawArchive) => void, RegExp][] = [
      [
        "a catalog bearer token",
        (c) => {
          c.catalog.auth = { type: "bearer", tokenSecret: "ERRTRAQ_TOKEN" };
          c.engine.catalogType = "lakekeeper";
        },
        /bearer/,
      ],
      [
        "a catalog client secret",
        (c) => {
          c.catalog.auth = {
            type: "oauth2",
            clientId: "errtraq",
            clientSecretSecret: "ERRTRAQ_CLIENT_SECRET",
          };
          c.engine.catalogType = "lakekeeper";
        },
        /oauth2/,
      ],
      [
        "S3 access keys",
        (c) => {
          c.engine.s3 = {
            accessKeyIdSecret: "ERRTRAQ_S3_ACCESS_KEY_ID",
            secretAccessKeySecret: "ERRTRAQ_S3_SECRET_ACCESS_KEY",
          };
        },
        /accessKeyIdSecret/,
      ],
      [
        "a session token secret",
        (c) => {
          c.engine.s3 = { sessionTokenSecret: "ERRTRAQ_S3_SESSION" };
        },
        /sessionTokenSecret/,
      ],
      [
        "an S3-compatible service outside AWS",
        (c) => {
          c.engine.s3 = { endpoint: "minio.storage.svc:9000", useSsl: false };
        },
        /not an AWS endpoint/,
      ],
      [
        "a GCS HMAC endpoint",
        (c) => {
          c.engine.s3 = { endpoint: "storage.googleapis.com" };
        },
        /not an AWS endpoint/,
      ],
      [
        "a gs:// warehouse",
        (c) => {
          c.catalog.warehouse = "gs://errtraq-archive/warehouse";
        },
        /GCS is not supported/,
      ],
      [
        "extensions installed at run time",
        (c) => {
          c.engine.extensionMode = "runtime-install";
        },
        /preinstalled/,
      ],
      [
        "extensions in another directory",
        (c) => {
          c.engine.extensionDirectory = "/tmp/extensions";
        },
        /extensionDirectory/,
      ],
      [
        "an s3_tables catalog without SigV4",
        (c) => {
          c.catalog.auth = { type: "none" };
        },
        /sigv4/,
      ],
    ];
    for (const [label, patch, reason] of refused) {
      const problems = issues(withArchive(patch)).join("\n");
      expect(problems, label).toContain(k);
      expect(problems, label).toMatch(reason);
    }
  });
  it("refuses the native Workers archive and a selection that did not opt into the identity", () => {
    expect(
      kubernetesArchiveProblem({ id: "archive-iceberg-native", config: {} }),
    ).toContain(k);
    const problems = issues(withArchive(() => {}, false)).join("\n");
    expect(problems).toContain("workloadIdentity: true");
  });
  it("accepts the Lakekeeper form: an unauthenticated REST catalog over an AWS bucket", () => {
    const stack = withArchive((c) => {
      c.catalog = {
        uri: "http://lakekeeper.catalog.svc:8181/catalog",
        warehouse: "errtraq",
      };
      c.engine.catalogType = "lakekeeper";
      c.engine.s3 = { region: "eu-west-1" };
    });
    expect(issues(stack)).toEqual([]);
  });
  it("needs a region to sign with, from the config or the pod", () => {
    const plan = {
      selections: [
        {
          id: "archive-iceberg",
          config: { catalog: { auth: { type: "sigv4", region: "eu-west-1" } } },
        },
      ],
    };
    expect(archiveRegion(plan as never, {})).toBe("eu-west-1");
    const lake = {
      selections: [{ id: "archive-iceberg", config: { catalog: {} } }],
    };
    expect(archiveRegion(lake as never, { AWS_REGION: "us-west-2" })).toBe(
      "us-west-2",
    );
    expect(() => archiveRegion(lake as never, {})).toThrow(/region/);
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const plan: Pick<DeployedPlan, "selections"> = {
  selections: [
    {
      path: "archive",
      id: "archive-iceberg",
      kind: "archive",
      runtimeModule: "archive",
      config: { catalog: { auth: { type: "sigv4", region: "eu-west-1" } } },
      dependsOn: {},
      bindings: [],
    },
  ],
};

describe("the archive workload's credential chain, against fakes", () => {
  it("exchanges the projected web identity token with a fake STS and carries the expiry", async () => {
    const requests: { url: string; body: URLSearchParams }[] = [];
    const credentials = createArchiveCredentials({
      plan,
      environment: {
        AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/example-archive",
        AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/secrets/errtraq/aws/token",
      },
      sources: {
        readFile: async (path) => {
          expect(path).toBe("/var/run/secrets/errtraq/aws/token");
          return "projected-token\n";
        },
        fetch: async (input, init) => {
          requests.push({
            url: String(input),
            body: new URLSearchParams(String(init?.body)),
          });
          return json({
            AssumeRoleWithWebIdentityResponse: {
              AssumeRoleWithWebIdentityResult: {
                Credentials: {
                  AccessKeyId: "ASIAFAKE",
                  SecretAccessKey: "fake-secret",
                  SessionToken: "fake-session",
                  Expiration: 2_000_000_000,
                },
              },
            },
          });
        },
        now: () => 1_000_000_000_000,
      },
    });
    const first = await credentials();
    expect(first).toEqual({
      accessKeyId: "ASIAFAKE",
      secretAccessKey: "fake-secret",
      sessionToken: "fake-session",
      expiration: new Date(2_000_000_000_000),
    });
    await credentials();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(Object.fromEntries(requests[0]?.body ?? [])).toMatchObject({
      Action: "AssumeRoleWithWebIdentity",
      RoleArn: "arn:aws:iam::000000000000:role/example-archive",
      WebIdentityToken: "projected-token",
      RoleSessionName: "errtraq-archive",
    });
  });
  it("reads EKS Pod Identity credentials from a fake agent with the projected token", async () => {
    const calls: { url: string; authorization: string | null }[] = [];
    const credentials = createArchiveCredentials({
      plan,
      environment: {
        AWS_CONTAINER_CREDENTIALS_FULL_URI:
          "http://169.254.170.23/v1/credentials",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:
          "/var/run/secrets/pods.eks.amazonaws.com/token",
      },
      sources: {
        readFile: async () => "agent-token",
        fetch: async (input, init) => {
          calls.push({
            url: String(input),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return json({
            AccessKeyId: "ASIAPOD",
            SecretAccessKey: "pod-secret",
            Token: "pod-session",
            Expiration: "2030-01-01T00:00:00Z",
          });
        },
      },
    });
    expect(await credentials()).toMatchObject({
      accessKeyId: "ASIAPOD",
      sessionToken: "pod-session",
      expiration: new Date("2030-01-01T00:00:00Z"),
    });
    expect(calls).toEqual([
      {
        url: "http://169.254.170.23/v1/credentials",
        authorization: "agent-token",
      },
    ]);
  });
  it("refuses static keys in the environment instead of preferring them, and a pod with no identity", async () => {
    const fetch = async () => {
      throw new Error("no network expected");
    };
    const withKeys = createArchiveCredentials({
      plan,
      environment: {
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
      },
      sources: { fetch, readFile: async () => "" },
    });
    await expect(withKeys()).rejects.toThrow(/K-D6/);
    const bare = createArchiveCredentials({
      plan,
      environment: {},
      sources: { fetch, readFile: async () => "" },
    });
    await expect(bare()).rejects.toThrow(/No AWS credentials/);
  });
  it("has no GCP counterpart: a GKE annotation alone gives the engine nothing to sign with", async () => {
    // GKE Workload Identity yields Google credentials, which neither the S3 API nor SigV4 accepts.
    // The chart's web-identity mode is the way a GKE pod reaches AWS; without it the chain fails.
    const gke = createArchiveCredentials({
      plan,
      environment: { GCE_METADATA_HOST: "metadata.google.internal" },
      sources: { fetch: async () => json({}), readFile: async () => "" },
    });
    await expect(gke()).rejects.toThrow(/No AWS credentials/);
  });
});

/** A plan with the memory adapters under the real ids, so the entry's host bindings apply. */
function archivePlan() {
  const seen: Record<string, Record<string, unknown>> = {};
  const instances = {
    store: new MemoryActiveStore(),
    blob: new MemoryBlobStore(),
    kv: new MemoryKV(),
    queue: new MemoryQueue(),
    archive: new MemoryArchiveStore(),
  };
  const kinds = ["store", "blob", "kv", "queue", "archive"] as const;
  const ids: Record<string, string> = { archive: "archive-iceberg" };
  const full: DeployedPlan = {
    recordMode: "direct",
    variables: undefined,
    archive: true,
    selections: kinds.map((kind) => ({
      path: kind,
      id: ids[kind] ?? `memory-${kind}`,
      kind,
      runtimeModule: `module-${kind}`,
      config:
        kind === "archive"
          ? { catalog: { auth: { type: "sigv4", region: "eu-west-1" } } }
          : {},
      dependsOn: {},
      bindings: [],
    })),
    topics: {},
    queueConsumers: [],
  };
  const modules = Object.fromEntries(
    kinds.map((kind) => [
      `module-${kind}`,
      {
        create: (context: { bindings: Record<string, unknown> }) => {
          seen[kind] = context.bindings;
          return instances[kind];
        },
      },
    ]),
  );
  return {
    instances,
    plan: full,
    modules,
    seen,
    kinds: Object.fromEntries(kinds.map((kind) => [kind, kind])),
  };
}

describe("the archive workload at run time", () => {
  const sources = {
    readFile: async () => "token",
    fetch: async () =>
      json({
        AssumeRoleWithWebIdentityResponse: {
          AssumeRoleWithWebIdentityResult: {
            Credentials: {
              AccessKeyId: "ASIAFAKE",
              SecretAccessKey: "fake-secret",
              SessionToken: "fake-session",
              Expiration: 2_000_000_000,
            },
          },
        },
      }),
  };
  const environment = {
    AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/example-archive",
    AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/secrets/errtraq/aws/token",
  };
  it("runs a job with the engine and the pod's identity bound to the archive and the blob store", async () => {
    const f = archivePlan();
    const codes: number[] = [];
    const engine = () => f.instances.archive;
    await runRole({
      stackName: "errtraq-test",
      plan: f.plan,
      modules: f.modules,
      kinds: f.kinds,
      roles: ["archive"],
      http: [],
      archiveEngine: engine,
      archiveCredentialSources: sources,
      argv: ["--job", "archive-planner"],
      environment,
      logger: silent(),
      exit: (code) => codes.push(code),
    });
    expect(codes).toEqual([0]);
    expect(f.seen.archive?.createEngine).toBe(engine);
    expect(typeof f.seen.archive?.awsCredentials).toBe("function");
    // The archive role's bucket access is the identity: the blob store gets the provider too.
    expect(typeof f.seen.blob?.awsCredentials).toBe("function");
    const provide = f.seen.archive?.awsCredentials as () => Promise<unknown>;
    expect(await provide()).toMatchObject({ accessKeyId: "ASIAFAKE" });
    // The other adapters get no cloud credentials from the host.
    expect(f.seen.store?.awsCredentials).toBeUndefined();
    expect(f.seen.queue?.awsCredentials).toBeUndefined();
  });
  it("gives the API the engine and the identity for federated reads, but not the blob store", async () => {
    const f = archivePlan();
    await runRole({
      stackName: "errtraq-test",
      plan: f.plan,
      modules: f.modules,
      kinds: f.kinds,
      roles: ["api"],
      http: ["api"],
      archiveEngine: () => f.instances.archive,
      archiveCredentialSources: sources,
      argv: ["--job", "retention"],
      environment,
      logger: silent(),
      exit: () => {},
    });
    expect(typeof f.seen.archive?.awsCredentials).toBe("function");
    expect(f.seen.blob?.awsCredentials).toBeUndefined();
  });
  it("never uses static AWS keys found in the pod's environment", async () => {
    const f = archivePlan();
    await runRole({
      stackName: "errtraq-test",
      plan: f.plan,
      modules: f.modules,
      kinds: f.kinds,
      roles: ["archive"],
      http: [],
      archiveEngine: () => f.instances.archive,
      archiveCredentialSources: sources,
      argv: ["--job", "archive-planner"],
      environment: {
        ...environment,
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
      },
      logger: silent(),
      exit: () => {},
    });
    // The planner needs no credentials; what must hold is that the keys are refused when asked.
    const provide = f.seen.archive?.awsCredentials as () => Promise<unknown>;
    await expect(provide()).rejects.toThrow(/K-D6/);
  });
});

describe("the archive worker composition", () => {
  const adapters = () => {
    const f = archivePlan();
    return f.instances;
  };
  it("pulls the archive queue and hosts the planner, retention and the erasure jobs only when it has the archive", async () => {
    const runtime = createRoleRuntime({
      roles: ["archive"],
      http: [],
      adapters: adapters(),
      stackArchive: true,
      logger: silent(),
    });
    expect(runtime.fetch).toBeUndefined();
    expect(typeof runtime.pull).toBe("function");
    expect([...runtime.jobs].sort()).toEqual([
      "archive-planner",
      "project-delete",
      "retention",
    ]);
    await runtime.runJob("archive-planner");
    await runtime.runJob("retention");
    await expect(runtime.runJob("staged-recovery")).rejects.toThrow(
      "Unknown job",
    );
    const abort = new AbortController();
    abort.abort();
    await runtime.pull?.(abort.signal);
  });
  it("leaves cron with the jobs that need no engine once the stack has an archive", async () => {
    const withArchive = createRoleRuntime({
      roles: ["cron"],
      http: [],
      adapters: adapters(),
      stackArchive: true,
      logger: silent(),
    });
    expect([...withArchive.jobs].sort()).toEqual([
      "bundle-cleanup",
      "staged-recovery",
    ]);
    const without = createRoleRuntime({
      roles: ["cron"],
      http: [],
      adapters: adapters(),
      logger: silent(),
    });
    expect([...without.jobs].sort()).toEqual([
      "bundle-cleanup",
      "project-delete",
      "retention",
      "staged-recovery",
    ]);
  });
  it("keeps the archive role in a workload of its own and demands its adapters", () => {
    expect(() =>
      createRoleRuntime({
        roles: ["archive", "consumer"],
        http: [],
        adapters: adapters(),
        logger: silent(),
      }),
    ).toThrow("workload of its own");
    const { archive: _archive, ...rest } = adapters();
    expect(() =>
      createRoleRuntime({
        roles: ["archive"],
        http: [],
        adapters: rest,
        logger: silent(),
      }),
    ).toThrow("Archive adapters are missing");
  });
  it("lets the API read the archive for federated queries", async () => {
    const runtime = createRoleRuntime({
      roles: ["api"],
      http: ["api"],
      adapters: adapters(),
      stackArchive: true,
      logger: silent(),
    });
    expect(runtime.fetch).toBeDefined();
  });
});
