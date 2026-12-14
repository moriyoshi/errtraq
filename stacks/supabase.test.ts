import { create as createS3 } from "@moriyoshi/errtraq-blob-s3/runtime";
import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import {
  deriveDeployment,
  env,
  resolveStack,
  validateAuthSettingsInStack,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { expect, it, vi } from "vitest";
import { constructStack } from "../packages/cli/src/construction.js";
import { generate } from "../packages/infra-gen/src/index.js";
import local from "./local.js";
import supabase from "./supabase.js";

it("the supabase example stack validates and wires Postgres, S3 and the Supabase issuer", () => {
  expect(validateStack(supabase)).toEqual([]);
  const view = deriveDeployment(resolveStack(supabase));
  const names = view.functions.flatMap((fn) =>
    fn.envBindings.map((item) => `${item.selection}:${item.binding.name}`),
  );
  expect(names).toContain("blob:ERRTRAQ_BLOB_BUCKET");
  // The key pair is delivered as secret bindings; no AWS provider or module exists in the stack.
  const secrets = view.functions.flatMap((fn) =>
    fn.secretBindings.map((item) => item.binding.name),
  );
  expect(secrets).toContain("ERRTRAQ_BLOB_ACCESS_KEY_ID");
  expect(secrets).toContain("ERRTRAQ_BLOB_SECRET_ACCESS_KEY");
  expect(supabase.blob.config).toMatchObject({
    forcePathStyle: true,
    endpoint: expect.stringMatching(
      /\.storage\.supabase\.co\/storage\/v1\/s3$/,
    ),
  });
  const platform = supabase.platform.config as { issuers: unknown[] };
  const settings = validateAuthSettingsInStack({ issuers: platform.issuers });
  expect(settings.issuers[0]).toMatchObject({
    preset: "supabase",
    issuer: "https://abcdefghijklmnopqrst.supabase.co/auth/v1",
    jwksUri:
      "https://abcdefghijklmnopqrst.supabase.co/auth/v1/.well-known/jwks.json",
    audience: "authenticated",
    algorithms: ["ES256", "RS256"],
  });
});

it("delivers standalone S3 runtime environment secrets directly without putting their values in the stack", async () => {
  const stack = resolveStack({
    ...Object.fromEntries(Object.entries(local)),
    blob: existingS3Blob({
      bucket: env("BLOB_BUCKET"),
      region: env("BLOB_REGION"),
      endpoint: env("BLOB_ENDPOINT"),
      accessKeyId: env("BLOB_KEY_ID"),
      secretAccessKey: env("BLOB_KEY_SECRET"),
    }),
  });
  const accessKey = "test-access-key-id";
  const secret = "test-secret-value";
  expect(JSON.stringify(stack)).not.toContain(accessKey);
  expect(JSON.stringify(stack)).not.toContain(secret);
  expect(
    generate(stack, {
      outputDirectory: "infra/generated/test",
      modulesDirectory: "infra/modules",
      generationEnv: { BLOB_KEY_ID: accessKey, BLOB_KEY_SECRET: secret },
      artifactPaths: {},
    }),
  ).toEqual({
    kind: "not-applicable",
    reason: expect.stringContaining("no Terraform"),
  });
  await expect(
    constructStack(
      stack,
      ["ingest", "api", "consumer", "cron"],
      {
        BLOB_BUCKET: "example",
        BLOB_REGION: "us-east-1",
        BLOB_ENDPOINT: "https://s3.example.test",
        BLOB_KEY_ID: accessKey,
      },
      async () => ({ create: () => ({}) }),
    ),
  ).rejects.toThrow("Missing environment variable BLOB_KEY_SECRET");
  await expect(
    constructStack(
      stack,
      ["ingest", "api", "consumer", "cron"],
      {
        BLOB_BUCKET: "example",
        BLOB_REGION: "us-east-1",
        BLOB_ENDPOINT: "ftp://s3.example.test",
        BLOB_KEY_ID: accessKey,
        BLOB_KEY_SECRET: secret,
      },
      async (name) =>
        name === stack.blob.runtimeModule
          ? { create: createS3 }
          : { create: () => ({}) },
    ),
  ).rejects.toThrow("Invalid S3 endpoint");
  const fetchSpy = vi.fn(
    async (_url: unknown, _options: RequestInit) =>
      new Response(null, { status: 204 }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  try {
    const built = await constructStack(
      stack,
      ["ingest", "api", "consumer", "cron"],
      {
        BLOB_BUCKET: "example",
        BLOB_REGION: "us-east-1",
        BLOB_ENDPOINT: "https://s3.example.test",
        BLOB_KEY_ID: accessKey,
        BLOB_KEY_SECRET: secret,
      },
      async (name) =>
        name === stack.blob.runtimeModule
          ? { create: createS3 }
          : { create: () => ({}) },
    );
    try {
      const blob = built.instances.get("blob") as ReturnType<typeof createS3>;
      await blob.delete("payloads/project/event");
      const options = fetchSpy.mock.calls[0]?.[1] as RequestInit;
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("s3.example.test");
      expect(new Headers(options.headers).get("authorization")).toContain(
        `Credential=${accessKey}/`,
      );
      expect(new Headers(options.headers).get("authorization")).toContain(
        "/us-east-1/s3/aws4_request",
      );
    } finally {
      await built.close();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
