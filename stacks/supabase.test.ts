import {
  deriveDeployment,
  resolveStack,
  validateAuthSettingsInStack,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { expect, it } from "vitest";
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
