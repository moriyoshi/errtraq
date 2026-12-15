import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import {
  deriveDeployment,
  env,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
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
import releaseStack from "../../../../stacks/kubernetes-release.ts";
import sharedStack from "../../../../stacks/kubernetes-shared.ts";
import {
  configSchema,
  hostedCronJobs,
  infra,
  kubernetes,
  manifest,
  RELEASE_ROLE_DEFAULTS,
  valuesInputs,
} from "./stack.js";
import { generateKubernetes, kubernetesValues } from "./values.js";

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
  it("accepts unsigned proxy headers only with the shared secret as a Secret key reference", () => {
    const base = {
      roles: ["ingest", "api"],
      split: ["ingest", "api"],
    };
    const unsigned = {
      kind: "unsigned",
      trustUnsignedHeaders: true,
      preset: "oauth2-proxy",
      secretHeader: "x-proxy-secret",
      grants: [
        {
          claim: "groups",
          value: "viewers",
          org: "default",
          scopes: ["event:read"],
        },
      ],
    };
    expect(
      messages({
        ...base,
        proxyAuth: { ...unsigned, secret: variable("PROXY_SECRET") },
      }),
    ).toEqual([]);
    expect(
      messages({
        ...base,
        proxyAuth: { ...unsigned, secret: env("PROXY_SECRET") },
      }),
    ).toEqual([]);
    // A literal secret, a missing one and a name that is not a Secret key are refused.
    expect(
      messages({
        ...base,
        proxyAuth: { ...unsigned, secret: "a-literal-secret-value-123" },
      }).join(),
    ).toContain("must be a config reference");
    expect(messages({ ...base, proxyAuth: unsigned })).not.toEqual([]);
    expect(
      messages({
        ...base,
        proxyAuth: { ...unsigned, secret: variable("proxy-secret") },
      }).join(),
    ).toContain("upper case letters");
    expect(
      messages({
        ...base,
        proxyAuth: { ...unsigned, secret: variable("ERRTRAQ_AUTH_CONFIG") },
      }).join(),
    ).toContain("reserved");
    // The exception is the secret alone: references elsewhere stay refused.
    expect(
      messages({
        ...base,
        proxyAuth: {
          ...unsigned,
          secret: variable("PROXY_SECRET"),
          secretHeader: variable("HEADER"),
        },
      }).join(),
    ).toContain("references are not supported");
  });
  it("keeps ui and sign-in settings tied to the api role", () => {
    const base = {
      roles: ["ingest", "api"],
      split: ["ingest", "api"],
    };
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
      "project-delete",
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
  it("rejects grouped recording without the record role, accepts it with the role (queue-nats serializes per key)", () => {
    expect(
      issues(swap(sharedStack, { recordMode: "grouped" })).join("\n"),
    ).toContain("Grouped recording requires the record role");
    const grouped = swap(sharedStack, {
      recordMode: "grouped",
      platform: kubernetes({
        image,
        imageDigest:
          "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        roles: ["ingest", "api", "consumer", "record", "cron", "bootstrap"],
        split: ["record", "bootstrap"],
        exposure: {
          kind: "gateway-api",
          host: "errtraq.example.com",
          tlsSecretName: "errtraq-tls",
          parentRefs: [{ name: "public", namespace: "gateway-system" }],
        },
      }),
    });
    expect(issues(grouped)).toEqual([]);
    const { values } = kubernetesValues(resolveStack(grouped as never));
    const workloads = values.workloads as Record<
      string,
      { env: Record<string, string> }
    >;
    // The record workload is a consumer of the grouped queue and a producer of nothing else.
    expect(Object.keys(workloads.record?.env ?? {})).toContain(
      "ERRTRAQ_QUEUE_RECORD_NATS_STREAM",
    );
  });
  it("accepts a queue without a credential: the env stream binding proves each role's use (K-D8)", () => {
    const stack = swap(kubernetesStack, {
      queue: natsQueue({ servers: ["nats://n:4222"], mode: "per-topic" }),
    });
    expect(issues(stack)).toEqual([]);
    const { values } = kubernetesValues(resolveStack(stack as never));
    const workloads = values.workloads as Record<
      string,
      { secrets: string[]; env: Record<string, string> }
    >;
    const ingest = workloads.ingest;
    expect(Object.keys(ingest?.env ?? {})).toContain(
      "ERRTRAQ_QUEUE_INGEST_NATS_STREAM",
    );
    for (const [name, workload] of Object.entries(workloads))
      expect(
        Object.keys(workload.env).filter((key) => key.endsWith("_CREDENTIALS")),
        name,
      ).toEqual([]);
  });
  it("still delivers a credential to the roles that use the queue", () => {
    const stack = swap(kubernetesStack, {
      queue: natsQueue({
        servers: ["nats://n:4222"],
        mode: "per-topic",
        auth: "token",
        secret: variable("ERRTRAQ_NATS_CREDENTIALS"),
      }),
    });
    expect(issues(stack)).toEqual([]);
    const { values } = kubernetesValues(resolveStack(stack as never));
    const workloads = values.workloads as Record<string, { secrets: string[] }>;
    expect(workloads.ingest?.secrets).toContain("ERRTRAQ_NATS_CREDENTIALS");
  });
  it("declares presence authorization admitting env bindings", () => {
    expect(manifest.authorization).toBe("bindings");
    expect(manifest.bindingAuthorization).toBe("presence");
    expect(manifest.presenceBindingKinds).toEqual(["env"]);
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
  describe("mTLS clients (design section 4.4.1)", () => {
    const pki = {
      id: "ci",
      org: "default",
      scopes: ["event:read"],
      auth: { method: "tls_client_auth", subjectDn: "CN=ci" },
    };
    const pinned = {
      id: "pinned",
      org: "default",
      scopes: ["event:read"],
      auth: {
        method: "self_signed_tls_client_auth",
        certificateSha256: ["a".repeat(64)],
      },
    };
    const withIssuer = (
      clients: unknown[],
      tls?: unknown,
      exposure?: Record<string, unknown>,
    ) =>
      issuerConfig({
        tokenIssuer: {
          ...issuerConfig().tokenIssuer,
          clients,
          ...(tls === undefined ? {} : { tls }),
        },
        ...(exposure ? { exposure } : {}),
      });
    const gateway = {
      kind: "gateway-api",
      host: "errtraq.example.com",
      issuerHost: "tokens.example.com",
      parentRefs: [{ name: "public" }],
    };
    const ingress = {
      kind: "ingress",
      host: "errtraq.example.com",
      issuerHost: "tokens.example.com",
    };
    it("refuses an mTLS client unless the issuer terminates TLS in its pod", () => {
      expect(messages(withIssuer([pki])).join()).toContain(
        "tokenIssuer.tls is required with an mTLS client",
      );
      expect(messages(withIssuer([pinned])).join()).toContain(
        "tokenIssuer.tls is required with an mTLS client",
      );
      expect(messages(withIssuer([pinned], {})).join()).toEqual("");
    });
    it("needs the client CA for tls_client_auth only", () => {
      expect(messages(withIssuer([pki], {})).join()).toContain(
        "tokenIssuer.tls.clientCa is required with a tls_client_auth client",
      );
      expect(messages(withIssuer([pki], { clientCa: true })).join()).toEqual(
        "",
      );
      expect(
        messages(withIssuer([pinned], { clientCa: true })).join(),
      ).toContain("clientCa is only for tls_client_auth clients");
    });
    it("refuses what the schema does not know", () => {
      expect(
        messages(withIssuer([pinned], { certFile: "/x" })).join(),
      ).toContain("tokenIssuer.tls");
      expect(
        messages(withIssuer([pinned], { expose: "ingress" })).join(),
      ).toContain("tokenIssuer.tls");
    });
    it("refuses a terminating Ingress, and needs a way through when exposure is set", () => {
      const tls = { clientCa: true };
      expect(messages(withIssuer([pki], tls, ingress)).join()).toContain(
        "An Ingress terminates TLS",
      );
      expect(
        messages(
          withIssuer([pki], { ...tls, expose: "tls-route" }, ingress),
        ).join(),
      ).toContain("An Ingress terminates TLS");
      for (const expose of ["load-balancer", "node-port"])
        expect(
          messages(withIssuer([pki], { ...tls, expose }, ingress)).join(),
        ).toEqual("");
      expect(messages(withIssuer([pki], tls, gateway)).join()).toContain(
        "tokenIssuer.tls.expose is required when exposure is set",
      );
      expect(
        messages(
          withIssuer([pki], { ...tls, expose: "tls-route" }, gateway),
        ).join(),
      ).toEqual("");
    });
    it("needs a Gateway for tls-route", () => {
      expect(
        messages(
          withIssuer([pki], { clientCa: true, expose: "tls-route" }),
        ).join(),
      ).toContain("needs exposure.kind gateway-api");
    });
    it("delivers the TLS files and the chart switches to the issuer alone, and keeps tls out of the policy", () => {
      const stack = (tls: unknown, exposure: Record<string, unknown>) =>
        kubernetesValues(
          resolveStack(
            base((issuerStack as { signer?: unknown }).signer, {
              tokenIssuer: {
                ...issuerConfig().tokenIssuer,
                clients: [pki, pinned],
                tls,
              },
              exposure,
            }),
          ),
        ).values;
      const values = stack({ clientCa: true, expose: "tls-route" }, gateway);
      expect(values.issuer).toEqual({
        tls: {
          enabled: true,
          clientCa: { enabled: true },
          expose: "tls-route",
        },
      });
      const workloads = values.workloads as Record<
        string,
        { env: Record<string, string> }
      >;
      for (const [id, workload] of Object.entries(workloads))
        if (id !== "issuer")
          expect(Object.keys(workload.env), id).not.toContain(
            "ERRTRAQ_ISSUER_TLS",
          );
      expect(
        JSON.parse(workloads.issuer?.env.ERRTRAQ_ISSUER_TLS ?? ""),
      ).toEqual({
        certFile: "/var/run/errtraq/issuer-tls/tls.crt",
        keyFile: "/var/run/errtraq/issuer-tls/tls.key",
        clientCaFile: "/var/run/errtraq/issuer-client-ca/ca.crt",
      });
      const delivered = JSON.parse(
        workloads.issuer?.env.ERRTRAQ_ISSUER_CONFIG ?? "",
      );
      expect(delivered.tokenIssuer).not.toHaveProperty("tls");
      expect(delivered.tokenIssuer.clients).toHaveLength(2);
      const readme = generateKubernetes(
        resolveStack(
          base((issuerStack as { signer?: unknown }).signer, {
            tokenIssuer: {
              ...issuerConfig().tokenIssuer,
              clients: [pki],
              tls: { clientCa: true, expose: "load-balancer" },
            },
            exposure: ingress,
          }),
        ),
      ).files["README.md"];
      expect(readme).toContain("the issuer terminates TLS itself");
      expect(readme).toContain("`LoadBalancer` Service");
      expect(readme).toContain("issuer.tls.clientCa.configMapName");
      // No tls: nothing of it appears.
      const plain = kubernetesValues(resolveStack(issuerStack)).values;
      expect(plain).not.toHaveProperty("issuer");
    });
  });
});

describe("the release role (R2b)", () => {
  const exposure = {
    kind: "ingress",
    ingestHost: "ingest.example.com",
    apiHost: "errtraq.example.com",
    releaseHost: "releases.example.com",
    tlsSecretName: "errtraq-tls",
  };
  const releaseConfig = (extra: Record<string, unknown> = {}) => ({
    image,
    roles: ["ingest", "api", "release", "bootstrap"],
    split: ["ingest", "api", "release", "bootstrap"],
    publicIngestUrl: "https://ingest.example.com",
    exposure,
    ...extra,
  });
  const values = () => {
    const stack = resolveStack(releaseStack);
    const tree = kubernetesValues(stack, {
      imageDigest: `sha256:${"a".repeat(64)}`,
    }).values as {
      workloads: Record<
        string,
        {
          http: string[];
          env: Record<string, string>;
          secrets: string[];
          resources: { limits: Record<string, string> };
          terminationGracePeriodSeconds: number;
          autoscaling: { enabled: boolean };
        }
      >;
      exposure: { hosts: Record<string, string> };
    };
    return tree;
  };
  it("is accepted, serves its own origin and has sensible defaults", () => {
    expect(manifest.supportsRelease).toBe(true);
    expect(messages(releaseConfig())).toEqual([]);
    const config = configSchema.parse(
      releaseConfig({ http: ["ingest", "api"] }),
    );
    expect(config.http).toEqual(["ingest", "api", "release"]);
    expect(config.settings.release).toEqual(RELEASE_ROLE_DEFAULTS);
    expect(
      configSchema.parse(
        releaseConfig({ settings: { release: { memoryMb: 2048 } } }),
      ).settings.release,
    ).toEqual({ timeoutSec: 120, memoryMb: 2048 });
  });
  it("needs a workload and a host of its own, and is invalid without the role", () => {
    expect(
      messages(releaseConfig({ split: ["ingest", "api", "bootstrap"] })).join(),
    ).toContain("release role must be in split");
    expect(
      messages(
        releaseConfig({ exposure: { ...exposure, releaseHost: undefined } }),
      ).join(),
    ).toContain("needs exposure.releaseHost");
    expect(
      messages(
        releaseConfig({
          exposure: { ...exposure, releaseHost: "errtraq.example.com" },
        }),
      ).join(),
    ).toContain("releaseHost must differ");
    expect(
      messages(
        releaseConfig({ releaseUrl: "https://other.example.com" }),
      ).join(),
    ).toContain("releaseUrl must be on exposure.releaseHost");
    const plain = {
      image,
      roles: ["api"],
      split: ["api"],
      http: ["api"],
    };
    expect(
      messages({ ...plain, releaseUrl: "https://releases.example.com" }).join(),
    ).toContain("releaseUrl is invalid without the release role");
    expect(
      messages({
        ...plain,
        publicIngestUrl: "https://ingest.example.com",
        exposure: { ...exposure, ingestHost: "i.example.com" },
      }).join(),
    ).toContain("only valid with the release role");
  });
  it("renders its own workload, host and resources; the API learns the origin", () => {
    const tree = values();
    const release = tree.workloads.release;
    expect(release?.http).toEqual(["release"]);
    expect(release?.resources.limits.memory).toBe("1024Mi");
    expect(release?.terminationGracePeriodSeconds).toBe(150);
    expect(release?.autoscaling.enabled).toBe(true);
    expect(tree.exposure.hosts.release).toBe("releases.example.com");
    expect(release?.env.ERRTRAQ_AUTH_CONFIG).toBeDefined();
    expect(release?.env.ERRTRAQ_RELEASE_URL).toBeUndefined();
    expect(tree.workloads.api?.env.ERRTRAQ_RELEASE_URL).toBe(
      "https://releases.example.com",
    );
    // Nothing else learns the origin, and the origin can be overridden.
    for (const [name, workload] of Object.entries(tree.workloads))
      if (name !== "api")
        expect(workload.env.ERRTRAQ_RELEASE_URL).toBeUndefined();
    const overridden = valuesInputs(
      releaseConfig({ releaseUrl: "https://releases.example.com" }) as never,
      deriveDeployment(resolveStack(releaseStack)),
      { name: "x" },
    ) as { workloads: Record<string, { env: Record<string, string> }> };
    expect(overridden.workloads.api?.env.ERRTRAQ_RELEASE_URL).toBe(
      "https://releases.example.com",
    );
  });
  it("gives the release workload its own database credential and the blob key pair, and no queue or KV", () => {
    const secrets = (id: string) => values().workloads[id]?.secrets ?? [];
    expect(secrets("release")).toContain("ERRTRAQ_DATABASE_URL_RELEASE");
    expect(secrets("release")).not.toContain("ERRTRAQ_DATABASE_URL_API");
    expect(secrets("api")).not.toContain("ERRTRAQ_DATABASE_URL_RELEASE");
    const view = deriveDeployment(resolveStack(releaseStack));
    const release = view.functions.find((fn) => fn.id === "release");
    expect(
      release?.secretBindings
        .filter((item) => item.selection === "store")
        .map((item) => item.binding.name),
    ).toEqual(["ERRTRAQ_POSTGRES_SECRET_RELEASE"]);
    // The blob key pair is delivered to every blob-using workload (not split on Kubernetes).
    expect(secrets("release")).toContain("ERRTRAQ_S3_ACCESS_KEY_ID");
    expect(secrets("api")).toContain("ERRTRAQ_S3_ACCESS_KEY_ID");
    expect(secrets("release").join()).not.toMatch(/NATS|REDIS/);
  });
  it("leaves a stack without the role unchanged", () => {
    const stack = resolveStack(kubernetesStack);
    const tree = JSON.stringify(
      kubernetesValues(stack, { imageDigest: `sha256:${"a".repeat(64)}` })
        .values,
    );
    expect(tree).not.toContain("release");
    expect(tree).not.toContain("RELEASE_URL");
  });
});
