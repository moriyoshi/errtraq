import {
  deriveDeployment,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import stack from "./aws-dynamodb-alb-ui.js";

const artifactPaths = {
  ingest: "../../dist/aws-dynamodb-alb-ui/ingest/bundle.zip",
  api: "../../dist/aws-dynamodb-alb-ui/api/bundle.zip",
  consumer: "../../dist/aws-dynamodb-alb-ui/consumer/bundle.zip",
  record: "../../dist/aws-dynamodb-alb-ui/record/bundle.zip",
  cron: "../../dist/aws-dynamodb-alb-ui/cron/bundle.zip",
};
const options = {
  outputDirectory: "infra/generated/aws-dynamodb-alb-ui",
  modulesDirectory: "infra/modules",
  generationEnv: {},
  artifactPaths,
  buildValues: {
    "ui-shell-template-sha256": "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE=",
  },
};
const main = (result: ReturnType<typeof generate>) => {
  if (result.kind !== "terraform") throw new Error("expected terraform");
  return JSON.parse(result.files["main.tf.json"] ?? "{}");
};
const ref = (name: string) => ["$", `{var.${name}}`].join("");

describe("aws-dynamodb-alb-ui", () => {
  it("validates, serves the API alone through the load balancer and keeps ingest on its URL", () => {
    expect(validateStack(stack)).toEqual([]);
    const view = deriveDeployment(stack);
    const api = view.functions.find((fn) => fn.http.includes("api"));
    expect(api?.roles).toEqual(["api"]);
    expect(
      view.functions.find((fn) => fn.http.includes("ingest"))?.id,
    ).not.toBe(api?.id);
    expect(stack.platform.infra.module.outputs).toMatchObject({
      alb_target_group_arn: "string",
      alb_load_balancer_arn: "string",
      alb_api_url: "string",
    });
  });
  it("passes the listener rule to the module and surfaces the target outputs", () => {
    const result = generate(stack, options);
    const platform = main(result).module.platform;
    expect(platform.alb).toEqual({
      listener_arn: ref("alb_listener_arn"),
      host: "errtraq.example.com",
      priority: 100,
      derive_proxy_signer: true,
      auth: {
        cognito: {
          user_pool_arn: ref("alb_user_pool_arn"),
          client_id: ref("alb_user_pool_client_id"),
          domain: "auth.example.com",
        },
      },
    });
    // The load balancer, not a literal, signs the assertion; the origin defaults to the host.
    expect(platform.auth_config.proxy).toMatchObject({
      kind: "signed",
      preset: "aws-alb",
    });
    expect(platform.auth_config.proxy).not.toHaveProperty("signer");
    expect(platform.public_api_url).toBe("https://errtraq.example.com");
    expect(platform.ui).toEqual({
      build_anchor: artifactPaths.api,
      price_class: "PriceClass_100",
      cdn: false,
    });
    expect(platform).not.toHaveProperty("alb_oidc_client_secret");
    expect(main(result)).toMatchSnapshot("main");
    if (result.kind !== "terraform") throw new Error("expected terraform");
    expect(result.files["outputs.tf.json"]).toMatchSnapshot("outputs");
    const outputs = JSON.parse(result.files["outputs.tf.json"] ?? "{}");
    expect(Object.keys(outputs.output).sort()).toEqual([
      "alb_api_url",
      "alb_load_balancer_arn",
      "alb_target_group_arn",
      "api_url",
      "ingest_url",
    ]);
  });
  it("sends an OIDC client secret as a sensitive variable and by reference only", () => {
    const platform = awsLambda({
      ...(stack.platform.config as object),
      alb: {
        listenerArn: variable("alb_listener_arn"),
        host: "errtraq.example.com",
        priority: 100,
        auth: {
          oidc: {
            issuer: "https://idp.example.com",
            authorizationEndpoint: "https://idp.example.com/authorize",
            tokenEndpoint: "https://idp.example.com/token",
            userInfoEndpoint: "https://idp.example.com/userinfo",
            clientId: "exampleclientid",
            clientSecret: variable("alb_oidc_client_secret"),
          },
        },
      },
    } as never);
    const oidc = resolveStack({
      ...Object.fromEntries(Object.entries(stack)),
      platform,
      variables: {
        ...stack.variables,
        alb_oidc_client_secret: { type: "string", sensitive: true },
      },
    });
    const result = generate(oidc, options);
    expect(main(result).module.platform.alb_oidc_client_secret).toBe(
      ref("alb_oidc_client_secret"),
    );
    if (result.kind !== "terraform") throw new Error("expected terraform");
    expect(
      JSON.parse(result.files["variables.tf.json"] ?? "{}").variable
        .alb_oidc_client_secret,
    ).toMatchObject({ type: "string", sensitive: true });
    expect(result.files["terraform.tfvars.json"]).not.toContain(
      "alb_oidc_client_secret",
    );
    // A non-sensitive variable behind the secret input is refused when the stack is resolved.
    expect(() =>
      resolveStack({
        ...Object.fromEntries(Object.entries(oidc)),
        variables: {
          ...stack.variables,
          alb_oidc_client_secret: { type: "string", sensitive: false },
        },
      }),
    ).toThrow(
      /sensitive module input requires.*alb_oidc_client_secret is not/s,
    );
  });
});
