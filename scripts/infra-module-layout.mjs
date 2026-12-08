import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { deriveDeployment, resolveStack } from "../packages/core/dist/index.js";
import { generate } from "../packages/infra-gen/dist/index.js";
import shared from "../stacks/aws-dynamodb.ts";

/**
 * `errtraq infra generate --as module` for `pnpm infra:validate`: the generated module is called
 * from a parent root with `count` and an aliased provider passed in, so Terraform rejects any
 * provider block or root-only file in it, and the plan reads the function ZIPs through
 * `path.module` from the parent's working directory. A test inside the module checks that a
 * provider with another region stops the plan.
 */
const stack = resolveStack({
  ...Object.fromEntries(Object.entries(shared)),
  providers: {
    ...shared.providers,
    aws_eu: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "eu-west-1",
    },
  },
  queue: { ...shared.queue, provider: "aws_eu" },
});
const policyMock =
  'mock_data "aws_iam_policy_document" {\n    defaults = { json = "{\\"Version\\":\\"2012-10-17\\",\\"Statement\\":[]}" }\n  }';
const mock = (alias, region) =>
  `mock_provider "aws" {\n${alias ? `  alias           = "${alias}"\n` : ""}  override_during = plan\n  mock_data "aws_region" {\n    defaults = { region = "${region}" }\n  }\n  ${policyMock}\n}\n`;

/** Writes `<parent>/root` (the caller) and `<parent>/root/errtraq` (the generated module). */
export function prepareModuleLayout(parent, version) {
  const root = resolve(parent, "root");
  const target = resolve(root, "errtraq");
  mkdirSync(resolve(target, "build"), { recursive: true });
  mkdirSync(resolve(target, "tests"), { recursive: true });
  mkdirSync(resolve(root, "tests"), { recursive: true });
  const view = deriveDeployment(stack);
  const generated = generate(stack, {
    layout: "module",
    outputDirectory: target,
    modulesDirectory: resolve("infra/modules"),
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      view.functions.map((fn) => [fn.id, `build/${fn.id}.zip`]),
    ),
  });
  if (generated.kind !== "terraform") throw new Error(generated.reason);
  for (const file of ["backend.tf.json", "terraform.tfvars.json"])
    if (file in generated.files)
      throw new Error(`Module layout wrote the root-only file ${file}`);
  for (const [file, content] of Object.entries(generated.files))
    writeFileSync(resolve(target, file), content);
  for (const fn of view.functions)
    writeFileSync(resolve(target, `build/${fn.id}.zip`), "test artifact");
  writeFileSync(
    resolve(root, "main.tf"),
    `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= ${version}"
    }
  }
}

provider "aws" {
  region = "us-east-1"
}

provider "aws" {
  alias  = "eu"
  region = "eu-west-1"
}

module "errtraq" {
  source = "./errtraq"
  count  = 1
  providers = {
    aws        = aws
    aws.aws_eu = aws.eu
  }
}

output "ingest_url" {
  value = module.errtraq[0].ingest_url
}
`,
  );
  writeFileSync(
    resolve(root, "tests/module.tftest.hcl"),
    `${mock(undefined, "us-east-1")}\n${mock("eu", "eu-west-1")}\nrun "matching_providers" {\n  command = plan\n}\n`,
  );
  writeFileSync(
    resolve(target, "tests/region.tftest.hcl"),
    `${mock(undefined, "us-east-1")}\n${mock("aws_eu", "us-east-1")}\nrun "provider_in_another_region" {\n  command         = plan\n  expect_failures = [data.aws_region.errtraq_aws_eu]\n}\n`,
  );
  return { root, module: target };
}
