import { resolveStack } from "@moriyoshi/errtraq-core";
import { existingAwsKmsSigner } from "@moriyoshi/errtraq-signer-aws-kms/stack";
import { existingGcpKmsSigner } from "@moriyoshi/errtraq-signer-gcp-kms/stack";
import { describe, expect, it } from "vitest";
import kubernetesStack from "../../../../stacks/kubernetes.ts";
import issuerStack from "../../../../stacks/kubernetes-issuer.ts";
import sharedStack from "../../../../stacks/kubernetes-shared.ts";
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
