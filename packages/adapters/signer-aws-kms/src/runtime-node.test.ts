import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAwsKms } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "./runtime-node.js";
import { SIGNER_KEY_BINDING } from "./stack.js";

const ARN =
  "arn:aws:kms:eu-west-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
afterEach(() => vi.unstubAllGlobals());

describe("signer-aws-kms node runtime", () => {
  it("signs with credentials an IRSA web identity token yields, read from the projected file", async () => {
    const kms = await createFakeAwsKms({ keyArn: ARN });
    const directory = await mkdtemp(join(tmpdir(), "errtraq-irsa-"));
    const tokenFile = join(directory, "token");
    await writeFile(tokenFile, "web-identity-token");
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      seen.push(new URL(url).host);
      if (url.startsWith("https://sts.")) {
        expect(
          new URLSearchParams(String(init?.body)).get("WebIdentityToken"),
        ).toBe("web-identity-token");
        return new Response(
          JSON.stringify({
            AssumeRoleWithWebIdentityResponse: {
              AssumeRoleWithWebIdentityResult: {
                Credentials: {
                  AccessKeyId: "AKIDEXAMPLE",
                  SecretAccessKey: "secret",
                  SessionToken: "session",
                  Expiration: Math.floor(Date.now() / 1000) + 3600,
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      return kms.fetch(input as never, init);
    });
    try {
      const signer = await create({
        config: {},
        bindings: { [SIGNER_KEY_BINDING]: ARN },
        dependencies: {},
        environment: {
          AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/example-issuer",
          AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
        },
      });
      expect((await signer.sign(new TextEncoder().encode("a.b"))).length).toBe(
        64,
      );
      expect(seen).toContain("sts.eu-west-1.amazonaws.com");
      expect(seen).toContain("kms.eu-west-1.amazonaws.com");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("needs the key binding and a region", async () => {
    await expect(
      create({ config: {}, bindings: {}, dependencies: {}, environment: {} }),
    ).rejects.toThrow(/signing key binding/);
    await expect(
      create({
        config: {},
        bindings: { [SIGNER_KEY_BINDING]: "alias/x" },
        dependencies: {},
        environment: {},
      }),
    ).rejects.toThrow(/ARN or a region/);
  });
});
