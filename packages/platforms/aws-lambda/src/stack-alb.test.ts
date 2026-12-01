import {
  deriveDeployment,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import shared from "../../../../stacks/aws-dynamodb.js";
import { awsLambda } from "./stack.js";

const LISTENER =
  "arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/example/50dc6c495c0c9188/f2f7dc8efc522ab2";
const POOL =
  "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example";
const grant = {
  claim: "email",
  value: "a@example.com",
  org: "default",
  scopes: ["event:read" as const],
};
const cognito = {
  cognito: {
    userPoolArn: POOL,
    clientId: "client",
    domain: "auth.example.com",
  },
};
const oidc = (extra: Record<string, unknown> = {}) => ({
  oidc: {
    issuer: "https://idp.example.com",
    authorizationEndpoint: "https://idp.example.com/authorize",
    tokenEndpoint: "https://idp.example.com/token",
    userInfoEndpoint: "https://idp.example.com/userinfo",
    clientId: "client",
    clientSecret: variable("client_secret"),
    ...extra,
  },
});
const alb = (extra: Record<string, unknown> = {}) => ({
  listenerArn: LISTENER,
  host: "errtraq.example.com",
  priority: 100,
  auth: cognito,
  ...extra,
});
const proxyAuth = { kind: "signed" as const, grants: [grant] };
const make = (config: Record<string, unknown> = {}) =>
  awsLambda({ alb: alb(), proxyAuth, ...config } as never);
const stackOf = (
  platform: ReturnType<typeof awsLambda>,
  variables: Record<string, unknown> = {},
) =>
  ({
    ...Object.fromEntries(Object.entries(shared)),
    platform,
    recordMode: "direct",
    variables,
  }) as never;
const inputsOf = (
  platform: ReturnType<typeof awsLambda>,
  variables: Record<string, unknown> = {},
) =>
  platform.infra.inputs(
    platform.config,
    deriveDeployment(resolveStack(stackOf(platform, variables))),
  );
const secretVariable = {
  client_secret: { type: "string", sensitive: true },
};
const deriveFlag = (inputs: Record<string, unknown>) =>
  (inputs.alb as { derive_proxy_signer: boolean }).derive_proxy_signer;

describe("alb option: shape and rules", () => {
  it("accepts a Cognito stack and passes the rule inputs to the module", () => {
    const platform = make();
    expect(validateStack(stackOf(platform))).toEqual([]);
    const inputs = inputsOf(platform);
    expect(inputs.alb).toEqual({
      listener_arn: LISTENER,
      host: "errtraq.example.com",
      priority: 100,
      derive_proxy_signer: true,
      auth: {
        cognito: {
          user_pool_arn: POOL,
          client_id: "client",
          domain: "auth.example.com",
        },
      },
    });
    expect(inputs).not.toHaveProperty("alb_oidc_client_secret");
    expect(platform.infra.module.outputs).toMatchObject({
      alb_target_group_arn: "string",
      alb_load_balancer_arn: "string",
      alb_api_url: "string",
    });
  });
  it("takes the listener, the pool and the client as stack variables", () => {
    const platform = make({
      alb: alb({
        listenerArn: variable("listener"),
        auth: {
          cognito: {
            userPoolArn: variable("pool"),
            clientId: variable("client"),
            domain: "auth.example.com",
          },
        },
      }),
    });
    const variables = {
      listener: { type: "string", sensitive: false, default: LISTENER },
      pool: { type: "string", sensitive: false, default: POOL },
      client: { type: "string", sensitive: false, default: "c" },
    };
    expect(validateStack(stackOf(platform, variables))).toEqual([]);
    expect(inputsOf(platform, variables).alb).toMatchObject({
      listener_arn: variable("listener"),
      auth: { cognito: { user_pool_arn: variable("pool") } },
    });
    // A variable of the wrong type is a validation error, not a Terraform failure.
    expect(
      validateStack(
        stackOf(platform, {
          ...variables,
          listener: { type: "string[]", sensitive: false },
        }),
      ).some((issue) => issue.message.includes("must have type string")),
    ).toBe(true);
  });
  it("needs api in http and in its own function, and refuses what it cannot serve", () => {
    expect(() => make({ http: ["ingest"] })).toThrow(
      /api role exposed over HTTP/,
    );
    expect(() => make({ split: ["ingest", "consumer", "cron"] })).toThrow(
      /function of its own/,
    );
    expect(() =>
      make({
        roles: ["ingest", "consumer", "cron"],
        split: ["ingest", "consumer", "cron"],
        http: ["ingest"],
      }),
    ).toThrow(/does not deploy/);
    expect(() => make({ ui: { directory: "dist", cdn: true } })).toThrow(
      /ui\.cdn and the CloudFront settings/,
    );
  });
  it("requires a host and a priority from 1 to 49999 (the sign-in rule takes the next one)", () => {
    const { host: _host, ...withoutHost } = alb();
    expect(() => awsLambda({ alb: withoutHost, proxyAuth } as never)).toThrow(
      /host/,
    );
    for (const host of [
      "",
      "Errtraq.example.com",
      "*.example.com",
      "localhost",
      "a.example.com:8443",
    ])
      expect(() => make({ alb: alb({ host }) })).toThrow();
    for (const priority of [0, -1, 50000, 50001, 1.5, "100"])
      expect(() => make({ alb: alb({ priority }) })).toThrow();
    for (const priority of [1, 49999])
      expect(() => make({ alb: alb({ priority }) })).not.toThrow();
  });
  it("accepts only an Application Load Balancer listener ARN", () => {
    for (const listenerArn of [
      "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/50dc6c495c0c9188",
      "arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/net/example/50dc6c495c0c9188/f2f7dc8efc522ab2",
      "listener",
    ])
      expect(() => make({ alb: alb({ listenerArn }) })).toThrow(/listener ARN/);
  });
  it("needs a way for the API to accept the users the load balancer signs in", () => {
    expect(() => awsLambda({ alb: alb() } as never)).toThrow(/proxyAuth/);
    expect(() => awsLambda({ alb: alb({ auth: undefined }) } as never)).toThrow(
      /needs proxyAuth/,
    );
    // Without alb.auth the operator's own rule signs users in; the API still needs the setting.
    expect(() =>
      awsLambda({ alb: alb({ auth: undefined }), proxyAuth } as never),
    ).not.toThrow();
    expect(() =>
      awsLambda({
        alb: alb({ auth: undefined }),
        issuers: [
          { issuer: "https://idp.example.com", audience: "a", grants: [grant] },
        ],
      } as never),
    ).not.toThrow();
  });
  it("routes only the API: the function of ingest is never the target", () => {
    const platform = make();
    const view = deriveDeployment(resolveStack(stackOf(platform)));
    const api = view.functions.find((fn) => fn.http.includes("api"));
    expect(api?.roles).toEqual(["api"]);
  });
});

describe("alb option: derived proxyAuth and public URL", () => {
  it("defaults the preset to aws-alb and leaves the signer to the module", () => {
    const platform = make();
    const inputs = inputsOf(platform);
    expect(inputs.auth_config).toEqual({
      proxy: { ...proxyAuth, preset: "aws-alb" },
    });
    expect(deriveFlag(inputs)).toBe(true);
    // The validated config carries no signer: the load balancer ARN is only known after the apply.
    expect(
      (platform.config as { proxyAuth: { signer?: unknown } }).proxyAuth.signer,
    ).toBeUndefined();
  });
  it("keeps an explicit signer or another preset as the stack wrote it", () => {
    const signer =
      "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/other/50dc6c495c0c9188";
    const explicit = make({
      proxyAuth: { ...proxyAuth, preset: "aws-alb", signer },
    });
    const inputs = inputsOf(explicit);
    expect(deriveFlag(inputs)).toBe(false);
    expect(inputs.auth_config).toMatchObject({ proxy: { signer } });
    const generic = make({
      proxyAuth: {
        ...proxyAuth,
        preset: "generic",
        header: "x-amzn-oidc-data",
        issuer: "https://idp.example.com",
        jwksUri: "https://idp.example.com/keys",
        audience: "errtraq",
      },
    });
    expect(deriveFlag(inputsOf(generic))).toBe(false);
  });
  it("defaults publicApiUrl to https://<host> and lets the stack override it", () => {
    expect(inputsOf(make()).public_api_url).toBe("https://errtraq.example.com");
    expect(
      inputsOf(make({ publicApiUrl: "https://other.example.com" }))
        .public_api_url,
    ).toBe("https://other.example.com");
  });
  it("counts the derived signer against the 3072-byte sign-in limit", () => {
    const grants = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...grant,
        value: `${"x".repeat(200)}${i}`,
      }));
    // Each grant takes about 260 bytes: 11 fit, and 12 would only fit without the ~140-byte signer.
    expect(() =>
      make({ proxyAuth: { kind: "signed", grants: grants(10) } }),
    ).not.toThrow();
    expect(() =>
      make({ proxyAuth: { kind: "signed", grants: grants(14) } }),
    ).toThrow(/serialize to more than 3072/);
    const bytes = (count: number) =>
      JSON.stringify({
        proxy: {
          kind: "signed",
          preset: "aws-alb",
          signer: "s".repeat(1),
          grants: grants(count),
        },
      }).length;
    expect(bytes(11)).toBeLessThan(3072);
  });
});

describe("alb option: UI and the function URL", () => {
  it("serves the UI from the API function and lets the function URL stay IAM-protected", () => {
    const platform = make({
      ui: { directory: "dist" },
      settings: { api: { urlAuth: "AWS_IAM" } },
    });
    expect(validateStack(stackOf(platform))).toEqual([]);
    const inputs = inputsOf(platform) as {
      ui: { cdn: boolean };
      functions: Record<string, { auth_type: string }>;
    };
    expect(inputs.ui.cdn).toBe(false);
    expect(inputs.functions.api?.auth_type).toBe("AWS_IAM");
    // Without alb the same combination is still refused (CloudFront cannot reach an IAM URL).
    const plain = awsLambda({
      ui: { directory: "dist" },
      settings: { api: { urlAuth: "AWS_IAM" } },
    });
    expect(() => inputsOf(plain)).toThrow(/without IAM authorization/);
  });
});

describe("alb.auth.oidc: the client secret", () => {
  it("accepts a variable declared sensitive and sends it as a sensitive module input", () => {
    const platform = make({ alb: alb({ auth: oidc() }) });
    expect(validateStack(stackOf(platform, secretVariable))).toEqual([]);
    const inputs = inputsOf(platform, secretVariable);
    expect(inputs.alb_oidc_client_secret).toEqual(variable("client_secret"));
    expect(platform.infra.module.sensitiveInputs).toContain(
      "alb_oidc_client_secret",
    );
    expect(inputs.alb).toMatchObject({
      auth: {
        oidc: {
          issuer: "https://idp.example.com",
          authorization_endpoint: "https://idp.example.com/authorize",
          token_endpoint: "https://idp.example.com/token",
          user_info_endpoint: "https://idp.example.com/userinfo",
          client_id: "client",
        },
      },
    });
    // The reference is not in the walked config (core refuses sensitive variables there).
    expect(
      JSON.stringify((platform.config as { alb: unknown }).alb),
    ).not.toContain('"clientSecret"');
    expect(JSON.stringify(inputs.alb)).not.toContain("secret");
  });
  it("refuses a literal secret and says why", () => {
    for (const clientSecret of ["literal-secret", "", 1, undefined]) {
      let message = "";
      try {
        make({ alb: alb({ auth: oidc({ clientSecret }) }) });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/declared with sensitive: true/);
      expect(message).toMatch(/Terraform state/);
      expect(message).not.toContain("literal-secret");
    }
  });
  it("refuses an undeclared variable, a non-sensitive one and a sensitive one with a default at validation", () => {
    const platform = make({ alb: alb({ auth: oidc() }) });
    expect(
      validateStack(stackOf(platform)).some((issue) =>
        issue.message.includes("Unknown variable client_secret"),
      ),
    ).toBe(true);
    // A variable that is not sensitive behind the secret input is refused too.
    expect(
      validateStack(
        stackOf(platform, {
          client_secret: { type: "string", sensitive: false },
        }),
      ).some((issue) =>
        issue.message.includes(
          "A sensitive module input requires a variable declared with sensitive: true (client_secret is not)",
        ),
      ),
    ).toBe(true);
    // A sensitive variable cannot carry a default either (and nothing leaks into tfvars).
    expect(
      validateStack(
        stackOf(platform, {
          client_secret: { type: "string", sensitive: true, default: "x" },
        }),
      ).some((issue) => issue.message.includes("cannot have stack defaults")),
    ).toBe(true);
  });
  it("accepts the OIDC endpoints only over https and exactly one sign-in method", () => {
    for (const bad of [
      oidc({ issuer: "http://idp.example.com" }),
      oidc({ tokenEndpoint: "idp.example.com/token" }),
      { ...cognito, ...oidc() },
      {},
    ])
      expect(() => make({ alb: alb({ auth: bad }) })).toThrow();
  });
  it("reads the same configuration twice (validation re-parses it)", () => {
    const platform = make({ alb: alb({ auth: oidc() }) });
    expect(platform.manifest.configSchema.parse(platform.config)).toEqual(
      platform.config,
    );
  });
});

describe('alb.auth "none": a forward-only rule', () => {
  const issuers = [
    { issuer: "https://idp.example.com", audience: "a", grants: [grant] },
  ];
  const forwardOnly = (extra: Record<string, unknown> = {}) =>
    awsLambda({
      alb: alb({ auth: "none" }),
      issuers,
      ...extra,
    } as never);
  it("passes forward_only to the module and derives no proxy settings", () => {
    const platform = forwardOnly();
    expect(validateStack(stackOf(platform))).toEqual([]);
    const inputs = inputsOf(platform);
    expect(inputs.alb).toEqual({
      listener_arn: LISTENER,
      host: "errtraq.example.com",
      priority: 100,
      derive_proxy_signer: false,
      forward_only: true,
    });
    expect(inputs.alb).not.toHaveProperty("auth");
    expect(inputs).not.toHaveProperty("alb_oidc_client_secret");
    expect(inputs.auth_config).not.toHaveProperty("proxy");
    expect(inputs.auth_config).toHaveProperty("issuers");
    expect(inputs.public_api_url).toBe("https://errtraq.example.com");
  });
  it("accepts the stack's own oidc setting instead of issuers", () => {
    expect(() =>
      awsLambda({
        alb: alb({ auth: "none" }),
        oidc: {
          issuer: "https://idp.example.com",
          audience: "a",
          grants: [grant],
        },
      } as never),
    ).not.toThrow();
  });
  it("refuses an explicit proxyAuth: nothing at the load balancer signs the header", () => {
    for (const proxy of [
      proxyAuth,
      { ...proxyAuth, preset: "aws-alb" },
      { kind: "unsigned", grants: [grant] },
    ])
      expect(() => forwardOnly({ proxyAuth: proxy })).toThrow(
        /nothing at the load balancer signs an identity header/,
      );
  });
  it("needs issuers or oidc: the API is the only sign-in", () => {
    expect(() => awsLambda({ alb: alb({ auth: "none" }) } as never)).toThrow(
      /needs issuers/,
    );
  });
  it("the other modes are unchanged: only the literal none is the forward-only word", () => {
    for (const auth of ["None", "forward", "", true])
      expect(() => make({ alb: alb({ auth }) })).toThrow();
    expect(inputsOf(make()).alb).not.toHaveProperty("forward_only");
  });
});
