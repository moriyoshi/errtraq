import {
  deriveDeployment,
  resolveStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";
import { expect, it } from "vitest";
import base from "./aws-postgres-roles.js";

// R2b: the release function reads its own per-role database credential, like every other role.
const stack = resolveStack({
  ...Object.fromEntries(Object.entries(base)),
  name: "aws-postgres-roles-release",
  variables: {
    ...base.variables,
    POSTGRES_RELEASE_SECRET_ARN: base.variables.POSTGRES_API_SECRET_ARN,
  },
  platform: awsLambda({
    roles: ["ingest", "api", "consumer", "cron", "bootstrap", "release"],
    bootstrapSecretName: "errtraq/bootstrap/roles",
  }),
  store: postgres({
    mode: "secret",
    secret: variable("POSTGRES_OWNER_SECRET_ARN"),
    roleUsers: {
      ingest: variable("POSTGRES_INGEST_SECRET_ARN"),
      api: variable("POSTGRES_API_SECRET_ARN"),
      consumer: variable("POSTGRES_CONSUMER_SECRET_ARN"),
      cron: variable("POSTGRES_CRON_SECRET_ARN"),
      release: variable("POSTGRES_RELEASE_SECRET_ARN"),
    },
  }),
} as never);

it("hands the release function its own database credential and no other", () => {
  const view = deriveDeployment(stack);
  const names = (id: string) =>
    view.functions
      .find((fn) => fn.id === id)
      ?.secretBindings.filter((item) => item.selection === "store")
      .map((item) => item.binding.name);
  expect(names("release")).toEqual(["ERRTRAQ_POSTGRES_SECRET_RELEASE"]);
  expect(names("api")).toEqual(["ERRTRAQ_POSTGRES_SECRET_API"]);
});
