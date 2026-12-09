import {
  deriveDeployment,
  resolveStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// R2b: the release service reads its own per-role database credential, like every other role.
beforeAll(() => {
  vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
  vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
  vi.stubEnv("ERRTRAQ_GCP_OPERATOR_MEMBER", "user:operator@example.com");
});
afterAll(() => vi.unstubAllEnvs());

it("hands the release service its own database credential and no other", async () => {
  const base = (await import("./gcp-postgres-roles.js")).default;
  const stack = resolveStack({
    ...Object.fromEntries(Object.entries(base)),
    name: "gcp-pg-roles-release",
    variables: {
      ...base.variables,
      POSTGRES_RELEASE_SECRET: base.variables.POSTGRES_API_SECRET,
    },
    platform: cloudRun({
      projectId: "example-project",
      region: "europe-west1",
      image: variable("CLOUD_RUN_IMAGE"),
      roles: ["ingest", "api", "consumer", "cron", "bootstrap", "release"],
      bootstrapSecretName: "errtraq-bootstrap-gcp-roles",
      operatorMembers: ["user:operator@example.com"],
    }),
    store: postgres({
      mode: "secret",
      secret: variable("POSTGRES_OWNER_SECRET"),
      roleUsers: {
        ingest: variable("POSTGRES_INGEST_SECRET"),
        api: variable("POSTGRES_API_SECRET"),
        consumer: variable("POSTGRES_CONSUMER_SECRET"),
        cron: variable("POSTGRES_CRON_SECRET"),
        release: variable("POSTGRES_RELEASE_SECRET"),
      },
    }),
  } as never);
  const view = deriveDeployment(stack);
  const names = (id: string) =>
    view.functions
      .find((fn) => fn.id === id)
      ?.secretBindings.filter((item) => item.selection === "store")
      .map((item) => item.binding.name);
  expect(names("release")).toEqual(["ERRTRAQ_POSTGRES_SECRET_RELEASE"]);
  expect(names("api")).toEqual(["ERRTRAQ_POSTGRES_SECRET_API"]);
});
