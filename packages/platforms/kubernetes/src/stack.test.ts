import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { resolveStack, validateStack, variable } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { existingAwsKmsSigner } from "@moriyoshi/errtraq-signer-aws-kms/stack";
import { existingGcpKmsSigner } from "@moriyoshi/errtraq-signer-gcp-kms/stack";
import { secretSigner } from "@moriyoshi/errtraq-signer-secret/stack";
import { describe, expect, it } from "vitest";
import awsStack from "../../../../stacks/aws-dynamodb.ts";
import kubernetesStack from "../../../../stacks/kubernetes.ts";
import issuerStack from "../../../../stacks/kubernetes-issuer.ts";
import sharedStack from "../../../../stacks/kubernetes-shared.ts";
import {
  configSchema,
  hostedCronJobs,
  infra,
  kubernetes,
  manifest,
  valuesInputs,
} from "./stack.js";
import { kubernetesValues } from "./values.js";

const image = "registry.example.com/errtraq/errtraq";
const parse = (config: Record<string, unknown>) =>
  configSchema.safeParse({ image, ...config });
const messages = (config: Record<string, unknown>) => {
  const result = parse(config);
  return result.success ? [] : result.error.issues.map((item) => item.message);
};

describe("kubernetes platform config", () => {
  it("defaults to a role-split release", () => {
    const config = configSchema.parse({
      image,
      publicIngestUrl: "https://i.example.com",
    });
    expect(config.roles).toEqual([
      "ingest",
      "api",
      "consumer",
      "cron",
      "bootstrap",
    ]);
    expect(config.split).toEqual(config.roles);
    expect(config.http).toEqual(["ingest", "api"]);
    expect(config.rateLimit).toBe(60);
  });
  it("rejects what a cluster cannot honour", () => {
    expect(messages({})).toEqual([
      expect.stringContaining("bootstrap role needs publicIngestUrl"),
    ]);
    expect(
      messages({ publicIngestUrl: "http://i.example.com" }).join(),
    ).toContain("HTTPS public ingest URL");
    expect(
      messages({
        publicIngestUrl: "https://i.example.com",
        split: ["ingest", "api", "consumer", "cron"],
      }).join(),
    ).toContain("bootstrap role must be in split");
    expect(
      messages({
        roles: ["ingest"],
        split: ["ingest"],
        http: ["api"],
      }).join(),
    ).toContain("api role, which is not in roles");
    expect(
      messages({
        publicIngestUrl: "https://i.example.com",
        devIssuer: {},
      }).join(),
    ).toContain("standalone");
    expect(
      messages({
        image: "nginx:latest",
        publicIngestUrl: "https://i.example.com",
      }),
    ).not.toEqual([]);
  });
  it("refuses unsigned proxy headers and references in the sign-in settings", () => {
    const base = {
      roles: ["ingest", "api"],
      split: ["ingest", "api"],
    };
    expect(
      messages({ ...base, proxyAuth: { kind: "unsigned" } }).join(),
    ).toMatch(/Unsigned identity headers|proxy/);
    expect(
      messages({
        ...base,
        ui: { directory: "ui" },
        roles: ["ingest"],
        http: ["ingest"],
      }).join(),
    ).toContain("ui requires the api role");
  });
  it("requires one host mode and consistent Gateway settings", () => {
    const base = {
      roles: ["ingest", "api"],
      split: ["ingest", "api"],
    };
    expect(
      messages({
        ...base,
        exposure: {
          host: "a.example.com",
          ingestHost: "b.example.com",
          apiHost: "c.example.com",
        },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      messages({
        ...base,
        exposure: { kind: "gateway-api", host: "a.example.com" },
      }).join(),
    ).toContain("needs parentRefs");
    expect(
      messages({
        ...base,
        exposure: { host: "a.example.com", parentRefs: [{ name: "gw" }] },
      }).join(),
    ).toContain("only valid with kind gateway-api");
    expect(messages({ ...base, exposure: { host: "a.example.com" } })).toEqual(
      [],
    );
  });
  it("derives the public URLs from the first host and the TLS flag", () => {
    const withTls = valuesInputs(
      {
        image,
        roles: ["ingest", "api"],
        split: ["ingest", "api"],
        exposure: { host: "e.example.com", tlsSecretName: "tls" },
      },
      { functions: [], triggers: [] },
      {},
    );
    expect((withTls.exposure as { hosts: object }).hosts).toEqual({
      ingest: "e.example.com",
      api: "e.example.com",
    });
  });
});

describe("kubernetes platform manifest and stacks", () => {
  it("is long-lived, external-state and names no writable filesystem", () => {
    expect(manifest.compute).toBe("long-lived");
    expect(manifest.provides).toEqual(["long-lived-process"]);
    expect(manifest.maxStackNameLength).toBeLessThanOrEqual(40);
    expect(
      kubernetes({ image, publicIngestUrl: "https://i.example.com" }).manifest,
    ).toBe(manifest);
    expect(infra.module.provider).toBe("local");
  });
  it("validates the example stacks, split and shared", () => {
    for (const stack of [kubernetesStack, sharedStack])
      expect(validateStack(stack)).toEqual([]);
    expect(resolveStack(sharedStack).platform.manifest.id).toBe("kubernetes");
  });
  it("schedules the cron jobs a cluster can host", () => {
    expect(hostedCronJobs({}).map((job) => job.name)).toEqual([
      "staged-recovery",
      "bundle-cleanup",
      "retention",
    ]);
    expect(
      hostedCronJobs({
        subjectIndex: {} as never,
      }).map((job) => job.name),
    ).toContain("erasure-worker");
  });
});

const issues = (stack: unknown) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const swap = (base: unknown, patch: Record<string, unknown>) =>
  ({
    ...Object.fromEntries(Object.entries(base as object)),
    ...patch,
  }) as never;

describe("queue rules on a cluster", () => {
  it("accepts a pull-only queue here and still rejects it on function platforms", () => {
    expect(issues(kubernetesStack)).toEqual([]);
    const onFunctions = swap(awsStack, {
      queue: natsQueue({
        servers: ["nats://n:4222"],
        auth: "token",
        secret: variable("TOKEN"),
      }),
    });
    expect(issues(onFunctions).join("\n")).toContain(
      "Pull-only queues require long-lived compute",
    );
  });
  it("rejects an in-process queue: replicas do not share it", () => {
    const stack = swap(sharedStack, { queue: memoryQueue(), kv: memoryKv() });
    expect(issues(stack).join("\n")).toMatch(
      /shared-process-state|long-lived-process/,
    );
  });
  it("rejects local filesystem blobs: pods do not share a volume", () => {
    const stack = swap(sharedStack, { blob: fsBlob({ root: "/data" }) });
    expect(issues(stack).join("\n")).toContain("writable-filesystem");
  });
  it("rejects grouped recording, which the queue does not offer", () => {
    expect(
      issues(swap(sharedStack, { recordMode: "grouped" })).join("\n"),
    ).toContain("Grouped recording requires per-key serial delivery");
  });
  it("needs a credential on the queue: the server account is what limits a role", () => {
    const stack = swap(sharedStack, {
      queue: natsQueue({ servers: ["nats://n:4222"] }),
    });
    expect(issues(stack).join("\n")).toContain("with an IAM policy");
  });
});

describe("the token issuer role", () => {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: "D_TcO5-2V2f1U7BM25-T6xH8pOAmYpFJEzAOl5NpwC4",
    y: "3Hk0pJMFt2WnbvLtcQdQZ8yVMOx-4EA17z74awCNWUM",
    kid: "tqQzbAh6IiaLA2K-",
    alg: "ES256",
    use: "sig",
  };
  const clientJwk = {
    kty: "EC",
    crv: "P-256",
    alg: "ES256",
    use: "sig",
    kid: "ci-1",
    x: "BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w",
    y: "HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8",
  };
  const issuerConfig = (extra: Record<string, unknown> = {}) => ({
    image,
    roles: ["api", "issuer", "bootstrap"],
    split: ["api", "issuer", "bootstrap"],
    http: ["api"],
    publicIngestUrl: "https://ingest.example.com",
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:t",
        audience: "errtraq",
        jwks: { keys: [jwk] },
      },
    ],
    tokenIssuer: {
      publicUrl: "https://tokens.example.com",
      clients: [
        {
          id: "ci",
          org: "default",
          scopes: ["event:write"],
          auth: { method: "private_key_jwt", jwks: { keys: [clientJwk] } },
        },
      ],
    },
    ...extra,
  });
  it("is accepted with its settings, serves its own origin and always splits", () => {
    const config = configSchema.parse(issuerConfig());
    expect(config.http).toEqual(["api", "issuer"]);
    expect(manifest.supportsIssuer).toBe(true);
    expect(messages(issuerConfig())).toEqual([]);
  });
  it("needs tokenIssuer, an errtraq issuer entry and a workload of its own", () => {
    const { tokenIssuer: _, ...without } = issuerConfig();
    expect(messages(without).join()).toContain(
      "tokenIssuer is required with the issuer role",
    );
    expect(
      messages({
        ...issuerConfig(),
        roles: ["api", "bootstrap"],
        split: ["api", "bootstrap"],
      }).join(),
    ).toContain("invalid without it");
    expect(
      messages(issuerConfig({ split: ["api", "bootstrap"] })).join(),
    ).toContain("issuer role must be in split");
    expect(messages(issuerConfig({ issuers: [] })).join()).toMatch(
      /errtraq|issuers/,
    );
  });
  it("takes literals only: a values file holds no references", () => {
    expect(
      messages(
        issuerConfig({
          tokenIssuer: {
            ...issuerConfig().tokenIssuer,
            publicUrl: variable("ISSUER_URL"),
          },
        }),
      ).join(),
    ).toContain("references are not supported in tokenIssuer");
  });
  it("gives the issuer a host of its own, on which the public URL lives", () => {
    const exposure = {
      ingestHost: "ingest.example.com",
      apiHost: "errtraq.example.com",
    };
    expect(messages(issuerConfig({ exposure })).join()).toContain(
      "needs exposure.issuerHost",
    );
    expect(
      messages(
        issuerConfig({
          exposure: { ...exposure, issuerHost: "tokens.example.com" },
        }),
      ),
    ).toEqual([]);
    expect(
      messages(
        issuerConfig({
          exposure: { ...exposure, issuerHost: "errtraq.example.com" },
        }),
      ).join(),
    ).toContain("issuerHost must differ");
    expect(
      messages(
        issuerConfig({
          exposure: {
            host: "errtraq.example.com",
            issuerHost: "errtraq.example.com",
          },
        }),
      ).join(),
    ).toContain("issuerHost must differ");
    expect(
      messages(
        issuerConfig({
          exposure: { ...exposure, issuerHost: "other.example.com" },
        }),
      ).join(),
    ).toContain("publicUrl must be on exposure.issuerHost");
    expect(
      messages({
        image,
        roles: ["api"],
        split: ["api"],
        http: ["api"],
        exposure: { ...exposure, issuerHost: "tokens.example.com" },
      }).join(),
    ).toContain("only valid with the issuer role");
  });

  const base = (signer: unknown, extra: Record<string, unknown> = {}) =>
    ({
      name: "k8s-issuer-test",
      providers: {},
      variables: {
        ERRTRAQ_DATABASE_URL: { type: "string", sensitive: false },
        ERRTRAQ_REDIS_URL: { type: "string", sensitive: false },
        ERRTRAQ_NATS_CREDENTIALS: { type: "string", sensitive: false },
        ERRTRAQ_S3_ACCESS_KEY_ID: { type: "string", sensitive: false },
        ERRTRAQ_S3_SECRET_ACCESS_KEY: { type: "string", sensitive: false },
        ERRTRAQ_ISSUER_SIGNING_KEY: { type: "string", sensitive: false },
      },
      ...Object.fromEntries(Object.entries(issuerStack as object)),
      platform: kubernetes(
        issuerConfig({
          roles: ["ingest", "api", "consumer", "cron", "issuer", "bootstrap"],
          split: ["ingest", "api", "consumer", "cron", "issuer", "bootstrap"],
          http: ["ingest", "api"],
          ...extra,
        }) as never,
      ),
      ...(signer === undefined ? { signer: undefined } : { signer }),
    }) as never;

  it("is accepted with a signer and rejected without one (or with a signer alone)", () => {
    expect(issues(issuerStack)).toEqual([]);
    expect(issues(base(undefined)).join("\n")).toContain(
      "The issuer role requires a signer selection",
    );
    const noRole = swap(kubernetesStack, {
      signer: secretSigner({ secret: variable("ERRTRAQ_DATABASE_URL") }),
    });
    expect(issues(noRole).join("\n")).toContain(
      "A signer selection requires the issuer role",
    );
  });
  it("accepts an existing KMS key of either cloud as the signer", () => {
    expect(issues(base(existingAwsKmsSigner()))).toEqual([]);
    expect(issues(base(existingGcpKmsSigner()))).toEqual([]);
  });
  it("delivers the signing Secret, the key id and the settings to the issuer alone", () => {
    const secretValues = kubernetesValues(resolveStack(issuerStack)).values
      .workloads as Record<
      string,
      { env: Record<string, string>; secrets: string[] }
    >;
    const issuer = secretValues.issuer;
    expect(issuer?.secrets).toEqual(["ERRTRAQ_ISSUER_SIGNING_KEY"]);
    expect(Object.keys(issuer?.env ?? {}).sort()).toEqual([
      "ERRTRAQ_ISSUER_CONFIG",
      "ERRTRAQ_LOG_LEVEL",
      "ERRTRAQ_SIGNER_JWK",
    ]);
    for (const [id, workload] of Object.entries(secretValues)) {
      if (id === "issuer") continue;
      expect(workload.secrets, id).not.toContain("ERRTRAQ_ISSUER_SIGNING_KEY");
      expect(Object.keys(workload.env), id).not.toContain(
        "ERRTRAQ_ISSUER_CONFIG",
      );
      expect(Object.keys(workload.env), id).not.toContain("ERRTRAQ_SIGNER_JWK");
    }
    const aws = kubernetesValues(resolveStack(base(existingAwsKmsSigner())));
    const workloads = aws.values.workloads as typeof secretValues;
    // The key id is a key of the Secret, held by the issuer pod alone.
    expect(workloads.issuer?.secrets).toEqual(["ERRTRAQ_SIGNER_KEY_ID"]);
    for (const [id, workload] of Object.entries(workloads))
      if (id !== "issuer")
        expect(workload.secrets, id).not.toContain("ERRTRAQ_SIGNER_KEY_ID");
    const gcp = kubernetesValues(resolveStack(base(existingGcpKmsSigner())))
      .values.workloads as typeof secretValues;
    expect(gcp.issuer?.secrets).toEqual(["ERRTRAQ_SIGNER_KEY_VERSION"]);
    expect(gcp.api?.secrets).not.toContain("ERRTRAQ_SIGNER_KEY_VERSION");
  });
  it("derives no store, queue, blob or KV setting for the issuer", () => {
    const { issuer } = kubernetesValues(resolveStack(issuerStack)).values
      .workloads as Record<string, { env: Record<string, string> }>;
    expect(Object.keys(issuer?.env ?? {}).join()).not.toMatch(
      /POSTGRES|REDIS|NATS|BLOB|QUEUE|KV/,
    );
  });
  it("exposes the issuer on its own host in the values", () => {
    const { values } = kubernetesValues(resolveStack(issuerStack));
    expect(values.exposure).toMatchObject({
      hosts: { issuer: "tokens.example.com" },
    });
    expect(
      (values.exposure as { hosts: Record<string, string> }).hosts.issuer,
    ).not.toBe(
      (values.exposure as { hosts: Record<string, string> }).hosts.api,
    );
  });
});
