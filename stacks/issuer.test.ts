import type {
  DeploymentFunction,
  ResolvedStack,
} from "@moriyoshi/errtraq-core";
import * as core from "@moriyoshi/errtraq-core";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import awsStack from "./aws-dynamodb-issuer.ts";
import cloudflareStack from "./cloudflare-issuer.js";
import localStack from "./local.ts";

const gcpEnv = {
  ERRTRAQ_GCP_PROJECT: "example-project",
  ERRTRAQ_GCP_REGION: "europe-west1",
};
afterEach(() => vi.unstubAllEnvs());
interface Loaded {
  stack: ResolvedStack;
  core: typeof core;
  generate: typeof generate;
}
/** The GCP example reads its project and region from the environment when imported. */
async function gcpStack(): Promise<Loaded> {
  vi.resetModules();
  for (const [key, value] of Object.entries(gcpEnv)) vi.stubEnv(key, value);
  const fresh = await import("@moriyoshi/errtraq-core");
  const freshGenerate = (await import("../packages/infra-gen/src/index.js"))
    .generate;
  return {
    stack: (await import("./gcp-firestore-issuer.js")).default as ResolvedStack,
    core: fresh,
    generate: freshGenerate,
  };
}
const platforms = {
  aws: async (): Promise<Loaded> => ({
    stack: awsStack as ResolvedStack,
    core,
    generate,
  }),
  gcp: gcpStack,
  cloudflare: async (): Promise<Loaded> => ({
    stack: cloudflareStack as ResolvedStack,
    core,
    generate,
  }),
} as const;
const names = (items: { binding: { name: string } }[]) =>
  items.map((item) => item.binding.name);

describe.each(Object.keys(platforms) as (keyof typeof platforms)[])(
  "the issuer role on %s",
  (platform) => {
    it("is its own function, exposed over HTTP, next to the other roles", async () => {
      const { stack, core: api } = await platforms[platform]();
      expect(api.validateStack(stack)).toEqual([]);
      const view = api.deriveDeployment(stack);
      const issuer = view.functions.find((fn) => fn.roles.includes("issuer"));
      expect(issuer).toMatchObject({
        id: "issuer",
        roles: ["issuer"],
        http: ["issuer"],
      });
      // No other function hosts it, even when the stack groups everything else.
      expect(
        view.functions.filter((fn) => fn.roles.includes("issuer")),
      ).toHaveLength(1);
      // Triggers (queues, cron) never target the issuer.
      expect(
        view.triggers.some((trigger) => trigger.functionId === "issuer"),
      ).toBe(false);
    });

    it("holds the signer and no data-plane access, and nothing else holds the signer", async () => {
      const { stack, core: api } = await platforms[platform]();
      const view = api.deriveDeployment(stack);
      const access = api.deriveAccess(stack);
      const grants = (fn: DeploymentFunction) =>
        access.grants.filter((grant) => grant.functionId === fn.id);
      const issuer = view.functions.find((fn) => fn.id === "issuer");
      if (!issuer) throw new Error("issuer function is missing");
      // The role's whole access is the one signing grant: no store, queue, blob, KV or archive.
      expect(
        grants(issuer).map((g) => `${g.selection}:${g.capability}`),
      ).toEqual(["signer:sign"]);
      expect(
        access.bindings
          .filter((item) => item.functionId === "issuer")
          .map((item) => item.selection),
      ).not.toContainEqual(expect.stringMatching(/^(store|queue|blob|kv)/));
      // No stack-level secrets (erasure peppers, alert channels) either.
      expect(issuer.secretReads.map((item) => item.bindingName)).toEqual(
        platform === "gcp" || platform === "aws" ? [] : [],
      );
      for (const fn of view.functions.filter((item) => item.id !== "issuer")) {
        expect(
          grants(fn).filter((grant) => grant.selection === "signer"),
        ).toEqual([]);
        expect(
          [...fn.envBindings, ...fn.secretBindings, ...fn.platformBindings]
            .filter((item) => item.selection === "signer")
            .map((item) => item.binding.name),
        ).toEqual([]);
        expect(
          fn.policies.filter((grant) => grant.selection === "signer"),
        ).toEqual([]);
        expect(
          fn.secretReads.filter((item) => item.selection === "signer"),
        ).toEqual([]);
        expect(
          fn.bindingGrants?.filter((g) => g.selection === "signer") ?? [],
        ).toEqual([]);
      }
      // What the issuer function receives of the signer, by platform.
      const delivered = names([
        ...issuer.envBindings,
        ...issuer.secretBindings,
      ]).filter((name) => name.startsWith("ERRTRAQ_SIGNER_"));
      expect(delivered).toEqual(
        platform === "aws"
          ? ["ERRTRAQ_SIGNER_KEY_ID"]
          : platform === "gcp"
            ? ["ERRTRAQ_SIGNER_KEY_VERSION"]
            : ["ERRTRAQ_SIGNER_JWK"],
      );
    });

    it("renders the issuer settings and the signer wiring into the generated Terraform", async () => {
      const { stack, core: api, generate: gen } = await platforms[platform]();
      const view = api.deriveDeployment(stack);
      const result = gen(stack, {
        outputDirectory: `infra/generated/issuer-${platform}`,
        modulesDirectory: "infra/modules",
        generationEnv: {},
        artifactPaths: Object.fromEntries(
          view.functions.map((fn) => [fn.id, `build/${fn.id}.zip`]),
        ),
      });
      if (result.kind !== "terraform") throw new Error("expected terraform");
      const main = JSON.parse(result.files["main.tf.json"] ?? "{}") as {
        module: Record<string, Record<string, unknown>>;
      };
      const platformInput = main.module.platform as Record<string, unknown>;
      const config = platformInput.issuer_config as {
        issuer: string;
        audience: string;
        tokenIssuer: { clients: { id: string }[] };
      };
      expect(config.issuer).toMatch(/^errtraq:/);
      expect(config.audience).toBe("errtraq");
      expect(config.tokenIssuer.clients.map((client) => client.id)).toEqual([
        "ci-uploader",
      ]);
      // The clients' public keys are data; no private key material reaches the root.
      expect(result.files["main.tf.json"]).not.toContain('"d"');
      expect(result.files["main.tf.json"]).toMatchSnapshot("main");
      expect(result.files["outputs.tf.json"]).toMatchSnapshot("outputs");
      if (platform === "cloudflare") {
        expect(main.module.signer).toBeUndefined();
        return;
      }
      // A KMS signer is a module of its own, and its public key set is the API's errtraq jwks.
      expect(main.module.signer).toBeDefined();
      const auth = platformInput.auth_config as {
        issuers: { jwks: unknown }[];
      };
      expect(auth.issuers[0]?.jwks).toBe(
        ["$", "{module.signer.public_jwks}"].join(""),
      );
      const functions = platformInput.functions as Record<
        string,
        { policies: string[] }
      >;
      expect(functions.issuer?.policies).toEqual([
        ["$", '{module.signer.policies["sign"]["primary"]}'].join(""),
      ]);
      for (const [id, fn] of Object.entries(functions))
        if (id !== "issuer")
          expect(JSON.stringify(fn.policies)).not.toContain("module.signer");
    });
  },
);

describe("the issuer role needs a signer, and a signer needs the role", () => {
  const without = (stack: ResolvedStack, drop: string) =>
    Object.fromEntries(
      Object.entries(stack).filter(([key]) => key !== drop),
    ) as never;
  it("rejects the role without a signer", () => {
    const issues = core.validateStack(without(awsStack, "signer"));
    expect(issues.map((issue) => issue.message)).toContain(
      "The issuer role requires a signer selection",
    );
  });
  it("rejects a signer without the role", () => {
    const platform = awsStack.platform as unknown as {
      config: { roles: string[] };
    };
    const issues = core.validateStack({
      ...Object.fromEntries(Object.entries(awsStack)),
      platform: {
        ...awsStack.platform,
        config: {
          ...platform.config,
          roles: platform.config.roles.filter((role) => role !== "issuer"),
          tokenIssuer: undefined,
        },
      },
    } as never);
    expect(issues.map((issue) => issue.message)).toContain(
      "A signer selection requires the issuer role",
    );
  });
  it("rejects the signer's key set when the signer has no such output", () => {
    // signer-secret has no module outputs, so the errtraq entry cannot reference one.
    const stack = {
      ...Object.fromEntries(Object.entries(awsStack)),
      signer: cloudflareStack.signer,
    };
    expect(
      core
        .validateStack(stack as never)
        .some((issue) =>
          issue.message.includes("Unknown output signer.public_jwks"),
        ),
    ).toBe(true);
  });
});

const clientKey = {
  kty: "EC",
  crv: "P-256",
  x: "BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w",
  y: "HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8",
};
const client = (id: string) => ({
  id,
  org: "default",
  scopes: ["event:write"],
  auth: {
    method: "private_key_jwt",
    jwks: { keys: [{ ...clientKey, kid: id }] },
  },
});
const errtraqIssuer = {
  preset: "errtraq" as const,
  issuer: "errtraq:demo",
  audience: "errtraq",
  jwks: core.signerPublicJwks(),
};
const policy = {
  publicUrl: "https://tokens.example.com",
  clients: [client("ci")],
};
const roles = ["ingest", "api", "consumer", "cron", "issuer"] as const;

describe("the platforms' issuer settings", () => {
  it("require tokenIssuer with the role, and refuse it without", () => {
    expect(() =>
      awsLambda({ roles: [...roles], issuers: [errtraqIssuer] }),
    ).toThrow(/tokenIssuer is required/);
    expect(() => awsLambda({ tokenIssuer: policy })).toThrow(
      /invalid without it/,
    );
    expect(() =>
      cloudRun({
        projectId: "example-project",
        region: "europe-west1",
        image: core.variable("IMAGE"),
        tokenIssuer: policy,
      }),
    ).toThrow(/invalid without it/);
  });
  it("need the errtraq issuer entry the API trusts the tokens through", () => {
    expect(() => awsLambda({ roles: [...roles], tokenIssuer: policy })).toThrow(
      /errtraq/,
    );
  });
  it("hold the issuer's lifetimes under the API's cap", () => {
    expect(() =>
      awsLambda({
        roles: [...roles],
        issuers: [{ ...errtraqIssuer, maxLifetimeSec: 3600 }],
        tokenIssuer: { ...policy, maxLifetimeSec: 7200 },
      }),
    ).toThrow(/exceeds the errtraq issuer's maxLifetimeSec/);
  });
  it("refuse a function URL with IAM authorization on Lambda (a TI-d decision)", () => {
    expect(() =>
      awsLambda({
        roles: [...roles],
        issuers: [errtraqIssuer],
        tokenIssuer: policy,
        settings: { issuer: { urlAuth: "AWS_IAM" } },
      }),
    ).toThrow(/urlAuth NONE/);
  });
  it("keep the Lambda environment under 4 KB", () => {
    const many = Array.from({ length: 40 }, (_, i) => client(`client-${i}`));
    expect(() =>
      awsLambda({
        roles: [...roles],
        issuers: [errtraqIssuer],
        tokenIssuer: { ...policy, clients: many },
      }),
    ).toThrow(/more than 3072 bytes/);
  });
  it("give the issuer role its own function with a short timeout and its own URL on Lambda", () => {
    const config = awsLambda({
      roles: [...roles],
      split: [],
      issuers: [errtraqIssuer],
      tokenIssuer: policy,
    }).config as {
      http: string[];
      settings: { issuer: { timeoutSec: number } };
    };
    expect(config.http).toEqual(["ingest", "api", "issuer"]);
    expect(config.settings.issuer.timeoutSec).toBe(10);
  });
  it("keep Cloudflare's issuer route and its origin the same", () => {
    const base = {
      accountId: "0123456789abcdef0123456789abcdef",
      roles: [...roles],
      issuers: [errtraqIssuer],
    };
    const exposure = {
      ingest: {
        hostname: "i.example.com",
        zoneId: "fedcba9876543210fedcba9876543210",
      },
      api: {
        hostname: "a.example.com",
        zoneId: "fedcba9876543210fedcba9876543210",
      },
    };
    expect(() =>
      cloudflare({ ...base, exposure, tokenIssuer: policy }),
    ).toThrow(/exposure.issuer is required/);
    expect(() =>
      cloudflare({
        ...base,
        exposure: {
          ...exposure,
          issuer: {
            hostname: "other.example.com",
            zoneId: "fedcba9876543210fedcba9876543210",
          },
        },
        tokenIssuer: policy,
      }),
    ).toThrow(/must be https:\/\/other.example.com/);
  });
  it("keep a Cloud Run issuer public and apart from IAP", () => {
    expect(() =>
      cloudRun({
        projectId: "example-project",
        region: "europe-west1",
        image: core.variable("IMAGE"),
        roles: [...roles],
        issuers: [errtraqIssuer],
        tokenIssuer: policy,
        iap: { members: ["user:ops@example.com"] },
        proxyAuth: { kind: "signed", preset: "google-iap", grants: [] },
        split: ["ingest", "api", "consumer", "cron"],
      }),
    ).toThrow();
  });
  it("allow a module output in the errtraq entry's jwks and nowhere else", () => {
    const elsewhere = {
      ...Object.fromEntries(Object.entries(awsStack)),
      platform: awsLambda({
        roles: [...roles],
        issuers: [
          { ...errtraqIssuer, audience: core.output("signer", "key_arn") },
        ] as never,
        tokenIssuer: policy,
      }),
    };
    expect(
      core
        .validateStack(elsewhere as never)
        .some((issue) =>
          issue.message.includes(
            "Only runtime environment and variable references are allowed in config",
          ),
        ),
    ).toBe(true);
  });
  it("are refused on a platform that does not run the issuer role through the stack", () => {
    const issues = core.validateStack({
      ...Object.fromEntries(Object.entries(localStack)),
      signer: awsStack.signer,
    } as never);
    expect(issues.map((issue) => issue.message).join("\n")).toMatch(
      /does not deploy the issuer role through the stack/,
    );
  });
});
