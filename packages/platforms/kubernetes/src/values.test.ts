import {
  resolveStack,
  type StackConfig,
  variable,
} from "@moriyoshi/errtraq-core";
import { existingAwsKmsSigner } from "@moriyoshi/errtraq-signer-aws-kms/stack";
import { existingGcpKmsSigner } from "@moriyoshi/errtraq-signer-gcp-kms/stack";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";
import { describe, expect, it } from "vitest";
import kubernetesStack from "../../../../stacks/kubernetes.ts";
import archiveStack from "../../../../stacks/kubernetes-archive.ts";
import issuerStack from "../../../../stacks/kubernetes-issuer.ts";
import mysqlStack from "../../../../stacks/kubernetes-mysql.ts";
import releaseStack from "../../../../stacks/kubernetes-release.ts";
import sharedStack from "../../../../stacks/kubernetes-shared.ts";
import { kubernetes } from "./stack.js";
import { generateKubernetes, kubernetesValues } from "./values.js";
import { toYaml } from "./yaml.js";

const digest = `sha256:${"a".repeat(64)}`;
const fixtures = "../../../../infra/helm/errtraq/ci";

describe("values generator", () => {
  it("matches the golden values of the split stack (also the chart's ci fixture)", async () => {
    const { files } = generateKubernetes(resolveStack(kubernetesStack), {
      imageDigest: digest,
    });
    await expect(files["values.generated.yaml"]).toMatchFileSnapshot(
      `${fixtures}/generated-split.values.yaml`,
    );
    await expect(files["README.md"]).toMatchFileSnapshot(
      "__snapshots__/split.README.md",
    );
  });
  it("matches the golden values of the shared stack", async () => {
    const { files } = generateKubernetes(resolveStack(sharedStack), {
      imageDigest: digest,
    });
    await expect(files["values.generated.yaml"]).toMatchFileSnapshot(
      `${fixtures}/generated-shared.values.yaml`,
    );
  });
  it("matches the golden values of the MySQL per-role stack (also the chart's ci fixture)", async () => {
    const { files } = generateKubernetes(resolveStack(mysqlStack), {
      imageDigest: digest,
    });
    await expect(files["values.generated.yaml"]).toMatchFileSnapshot(
      `${fixtures}/generated-mysql.values.yaml`,
    );
  });
  it("matches the golden values of the stack with the token issuer", async () => {
    const { files } = generateKubernetes(resolveStack(issuerStack), {
      imageDigest: digest,
    });
    await expect(files["values.generated.yaml"]).toMatchFileSnapshot(
      `${fixtures}/generated-issuer.values.yaml`,
    );
    await expect(files["README.md"]).toMatchFileSnapshot(
      "__snapshots__/issuer.README.md",
    );
  });
  it("matches the golden values of the stack with the release role (R2b)", async () => {
    const { files } = generateKubernetes(resolveStack(releaseStack), {
      imageDigest: digest,
    });
    await expect(files["values.generated.yaml"]).toMatchFileSnapshot(
      `${fixtures}/generated-release.values.yaml`,
    );
    await expect(files["README.md"]).toMatchFileSnapshot(
      "__snapshots__/release.README.md",
    );
    expect(files["README.md"]).toContain("not split on Kubernetes");
  });
  it("matches the golden values of the stack with the archive role (K-D6)", async () => {
    const { files } = generateKubernetes(resolveStack(archiveStack), {
      imageDigest: digest,
      archiveImageDigest: `sha256:${"b".repeat(64)}`,
    });
    await expect(files["values.generated.yaml"]).toMatchFileSnapshot(
      `${fixtures}/generated-archive.values.yaml`,
    );
    await expect(files["README.md"]).toMatchFileSnapshot(
      "__snapshots__/archive.README.md",
    );
  });
  it("tells the operator what a KMS signer needs: the identity, the key id Secret key and the egress", () => {
    const readme = (signer: unknown) =>
      generateKubernetes(
        resolveStack({
          ...Object.fromEntries(Object.entries(issuerStack as object)),
          signer,
        } as never),
        { imageDigest: digest },
      ).files["README.md"] as string;
    const aws = readme(existingAwsKmsSigner());
    expect(aws).toContain("kms:Sign");
    expect(aws).toContain("eks.amazonaws.com/role-arn");
    expect(aws).toContain("`ERRTRAQ_SIGNER_KEY_ID`");
    expect(aws).toContain("networkPolicy.issuerEgress.to");
    expect(aws).not.toContain("weakest custody");
    const gcp = readme(existingGcpKmsSigner());
    expect(gcp).toContain("roles/cloudkms.signerVerifier");
    expect(gcp).toContain("iam.gke.io/gcp-service-account");
    expect(gcp).toContain("`ERRTRAQ_SIGNER_KEY_VERSION`");
  });
  it("leaves the digest empty until it is known and checks its shape", () => {
    const stack = resolveStack(kubernetesStack);
    expect(
      (kubernetesValues(stack).values.image as { digest: string }).digest,
    ).toBe("");
    expect(() => kubernetesValues(stack, { imageDigest: "latest" })).toThrow(
      "sha256",
    );
    const pinned = resolveStack(sharedStack);
    expect(
      (kubernetesValues(pinned).values.image as { digest: string }).digest,
    ).toBe(`sha256:${"0".repeat(64)}`);
  });
  it("is deterministic", () => {
    const a = generateKubernetes(resolveStack(kubernetesStack), {
      imageDigest: digest,
    });
    const b = generateKubernetes(resolveStack(kubernetesStack), {
      imageDigest: digest,
    });
    expect(a.files).toEqual(b.files);
  });
  it("lists each secret once, with only the workloads that receive it", () => {
    const { secrets, values } = kubernetesValues(resolveStack(kubernetesStack));
    const byName = Object.fromEntries(
      secrets.map((item) => [item.name, item.workloads]),
    );
    expect(byName.ERRTRAQ_ALERTS_OPS_URL).toEqual(["notifier"]);
    expect(byName.ERRTRAQ_NATS_CREDENTIALS).toContain("ingest");
    expect(byName.ERRTRAQ_S3_ACCESS_KEY_ID).not.toContain("bootstrap");
    const workloads = values.workloads as Record<string, { secrets: string[] }>;
    expect(workloads.notifier?.secrets).toContain("ERRTRAQ_ALERTS_OPS_URL");
    expect(workloads.api?.secrets).not.toContain("ERRTRAQ_ALERTS_OPS_URL");
  });
  it("renders the UI's shell into the API workload only, from the build's template", () => {
    const { values } = kubernetesValues(resolveStack(kubernetesStack), {
      uiShellTemplate:
        '<meta content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script>"__ERRTRAQ_CONFIG__"</script>',
    });
    const workloads = values.workloads as Record<
      string,
      { env: Record<string, string> }
    >;
    expect(workloads.api?.env.ERRTRAQ_UI_SHELL).toBe(
      '<meta content="connect-src \'self\'"><script>{"auth":"token"}</script>',
    );
    expect(workloads.api?.env.ERRTRAQ_UI_DIR).toBe("/app/ui");
    expect(workloads.ingest?.env).not.toHaveProperty("ERRTRAQ_UI_SHELL");
  });
  it("puts the bootstrap hook apart from the runtime workloads", () => {
    const { values } = kubernetesValues(resolveStack(kubernetesStack));
    expect(Object.keys(values.workloads as object)).not.toContain("bootstrap");
    expect(values.bootstrap).toMatchObject({
      enabled: true,
      command: ["node", "/app/bootstrap/index.mjs", "--bootstrap"],
    });
  });
});

describe("no secret reaches the output", () => {
  it("never renders a secret value or a reference object", () => {
    // The stacks hold names only; a canary in the environment must not appear either.
    const canary = "errtraq-sensitive-canary-8f3a";
    process.env.ERRTRAQ_DATABASE_URL = canary;
    process.env.ERRTRAQ_NATS_CREDENTIALS = canary;
    try {
      for (const stack of [kubernetesStack, sharedStack]) {
        const { files } = generateKubernetes(resolveStack(stack), {
          imageDigest: digest,
        });
        for (const [name, text] of Object.entries(files)) {
          expect(text, name).not.toContain(canary);
          expect(text, name).not.toMatch(
            /\[object Object\]|__proto__|Symbol\(/,
          );
          expect(text, name).not.toMatch(
            /postgres(?:ql)?:\/\/|rediss?:\/\/\S+@/,
          );
        }
      }
    } finally {
      delete process.env.ERRTRAQ_DATABASE_URL;
      delete process.env.ERRTRAQ_NATS_CREDENTIALS;
    }
  });
});

describe("yaml writer", () => {
  it("quotes strings, sorts keys and writes empty collections inline", () => {
    expect(
      toYaml({
        b: ["x", { c: 1, a: true }],
        a: { empty: {}, list: [], text: "yes: no # not a comment", n: null },
        "odd key": 1,
      }),
    ).toBe(
      [
        "a:",
        "  empty: {}",
        "  list: []",
        "  n: null",
        '  text: "yes: no # not a comment"',
        "b:",
        '  - "x"',
        "  - a: true",
        "    c: 1",
        '"odd key": 1',
        "",
      ].join("\n"),
    );
  });
});

describe("per-role database users", () => {
  const { values } = kubernetesValues(resolveStack(kubernetesStack), {
    imageDigest: digest,
  });
  const workloads = values.workloads as Record<
    string,
    { secrets: string[]; env: Record<string, string> }
  >;
  const bootstrap = values.bootstrap as {
    secrets: string[];
    env: Record<string, string>;
  };
  it("gives the internet-facing ingest pod its own user and never the shared credential", () => {
    const ingest = workloads.ingest;
    expect(ingest?.secrets).toContain("ERRTRAQ_DATABASE_URL_INGEST");
    expect(ingest?.secrets).not.toContain("ERRTRAQ_DATABASE_URL");
    expect(ingest?.env).toHaveProperty("ERRTRAQ_POSTGRES_SECRET_INGEST");
    expect(ingest?.env).not.toHaveProperty("ERRTRAQ_POSTGRES_SECRET");
    expect(
      Object.keys(ingest?.env ?? {}).filter((name) =>
        name.startsWith("ERRTRAQ_POSTGRES_SECRET_"),
      ),
    ).toEqual(["ERRTRAQ_POSTGRES_SECRET_INGEST"]);
  });
  it("gives every dedicated workload its own user alone and the shared credential to the bootstrap Job only", () => {
    const own: Record<string, string> = {
      ingest: "ERRTRAQ_DATABASE_URL_INGEST",
      api: "ERRTRAQ_DATABASE_URL_API",
      consumer: "ERRTRAQ_DATABASE_URL_CONSUMER",
      cron: "ERRTRAQ_DATABASE_URL_CRON",
      notifier: "ERRTRAQ_DATABASE_URL_NOTIFIER",
    };
    for (const [name, secret] of Object.entries(own)) {
      const workload = workloads[name];
      expect(workload?.secrets, name).toContain(secret);
      expect(workload?.secrets, name).not.toContain("ERRTRAQ_DATABASE_URL");
      // Nor does it get another role's credential.
      for (const other of Object.values(own).filter((v) => v !== secret))
        expect(workload?.secrets, name).not.toContain(other);
      expect(workload?.env, name).not.toHaveProperty("ERRTRAQ_POSTGRES_SECRET");
    }
    expect(bootstrap.secrets).toEqual(
      expect.arrayContaining(["ERRTRAQ_DATABASE_URL", ...Object.values(own)]),
    );
  });
  it("lists the workloads that receive each Secret key, the shared one never including ingest", () => {
    const required = (
      values.secrets as { required: { name: string; workloads: string[] }[] }
    ).required;
    const shared = required.find(
      (item) => item.name === "ERRTRAQ_DATABASE_URL",
    );
    expect(shared?.workloads).not.toContain("ingest");
    expect(
      required.find((item) => item.name === "ERRTRAQ_DATABASE_URL_INGEST")
        ?.workloads,
    ).toEqual(["bootstrap", "ingest"]);
  });
  it("keeps a workload that hosts several roles on the shared credential", () => {
    // The shared stack runs every role in one workload: nothing is withheld, no role user needed.
    const { values: one } = kubernetesValues(resolveStack(sharedStack), {
      imageDigest: digest,
    });
    expect(JSON.stringify(one)).not.toContain("ERRTRAQ_POSTGRES_SECRET_");
  });
});

describe("per-role database users with MySQL", () => {
  const stack = resolveStack({
    ...Object.fromEntries(Object.entries(kubernetesStack)),
    store: mysql({
      mode: "secret",
      secret: variable("ERRTRAQ_DATABASE_URL"),
      roleUsers: {
        ingest: variable("ERRTRAQ_DATABASE_URL_INGEST"),
        api: variable("ERRTRAQ_DATABASE_URL_API"),
        consumer: variable("ERRTRAQ_DATABASE_URL_CONSUMER"),
        cron: variable("ERRTRAQ_DATABASE_URL_CRON"),
      },
    }),
  });
  const { values } = kubernetesValues(stack, { imageDigest: digest });
  const workloads = values.workloads as Record<
    string,
    { secrets: string[]; env: Record<string, string> }
  >;
  const bootstrap = values.bootstrap as { secrets: string[] };
  it("gives each dedicated workload its own URI alone and the owner's to the bootstrap Job", () => {
    expect(workloads.ingest?.secrets).toContain("ERRTRAQ_DATABASE_URL_INGEST");
    expect(workloads.ingest?.secrets).not.toContain("ERRTRAQ_DATABASE_URL");
    expect(workloads.ingest?.env).toHaveProperty("ERRTRAQ_MYSQL_SECRET_INGEST");
    expect(workloads.ingest?.env).not.toHaveProperty("ERRTRAQ_MYSQL_SECRET");
    expect(
      Object.keys(workloads.ingest?.env ?? {}).filter((name) =>
        name.startsWith("ERRTRAQ_MYSQL_SECRET"),
      ),
    ).toEqual(["ERRTRAQ_MYSQL_SECRET_INGEST"]);
    expect(bootstrap.secrets).toEqual(
      expect.arrayContaining([
        "ERRTRAQ_DATABASE_URL",
        "ERRTRAQ_DATABASE_URL_INGEST",
        "ERRTRAQ_DATABASE_URL_API",
        "ERRTRAQ_DATABASE_URL_CONSUMER",
        "ERRTRAQ_DATABASE_URL_CRON",
      ]),
    );
  });
  it("tells the operator about MySQL users in the README", () => {
    const { files } = generateKubernetes(stack, { imageDigest: digest });
    const readme = Object.entries(files).find(([name]) =>
      name.endsWith("README.md"),
    )?.[1];
    expect(readme).toContain("connect as a MySQL user of their own");
    expect(readme).toContain("CREATE USER");
  });
});

describe("unsigned identity headers", () => {
  const secretValue = "s3cr3t-shared-with-the-proxy-0123456789";
  const stackWith = (secretName: string) =>
    resolveStack({
      ...Object.fromEntries(Object.entries(kubernetesStack)),
      variables: {
        ...kubernetesStack.variables,
        [secretName]: { type: "string", sensitive: false },
      },
      platform: kubernetes({
        ...(kubernetesStack.platform.config as Record<string, unknown>),
        image: "registry.example.com/errtraq/errtraq",
        proxyAuth: {
          kind: "unsigned",
          trustUnsignedHeaders: true,
          preset: "oauth2-proxy",
          secretHeader: "x-proxy-secret",
          secret: variable(secretName),
          grants: [
            {
              claim: "groups",
              value: "viewers",
              org: "default",
              scopes: ["event:read"],
            },
          ],
        },
      } as never),
    } as unknown as StackConfig);
  it("delivers the secret as a Secret key to the api workload only, never as a literal", () => {
    const { values, secrets, files } = generateKubernetes(
      stackWith("PROXY_SECRET"),
      { imageDigest: digest },
    );
    const workloads = values.workloads as Record<
      string,
      { env: Record<string, string>; secrets: string[] }
    >;
    expect(secrets.find((item) => item.name === "PROXY_SECRET")).toMatchObject({
      workloads: ["api"],
    });
    for (const [name, workload] of Object.entries(workloads))
      expect(workload.secrets.includes("PROXY_SECRET")).toBe(name === "api");
    const delivered = JSON.parse(
      workloads.api?.env.ERRTRAQ_AUTH_CONFIG as string,
    ) as { proxy: { secret: string; kind: string } };
    expect(delivered.proxy).toMatchObject({
      kind: "unsigned",
      secret: "env:PROXY_SECRET",
    });
    expect(workloads.api?.env.PROXY_SECRET).toBeUndefined();
    // The NetworkPolicy coupling is a generated value the chart's schema enforces.
    expect(values.networkPolicy).toEqual({ trustedProxy: true });
    for (const text of [files["values.generated.yaml"], files["README.md"]])
      expect(text).not.toContain(secretValue);
    expect(files["README.md"]).toContain("Unsigned identity headers");
  });
  it("leaves the NetworkPolicy values out without unsigned headers", () => {
    const { values } = kubernetesValues(resolveStack(kubernetesStack), {
      imageDigest: digest,
    });
    expect(values.networkPolicy).toBeUndefined();
  });
});
