import {
  configReferenceBindingName,
  constructDeployedPlan,
  deployedPlan,
  deriveDeployment,
  env,
  out,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import aws from "../../../../stacks/aws-dynamodb.js";
import supabase from "../../../../stacks/supabase.js";
import { generate } from "../../../infra-gen/src/index.js";
import { create } from "./runtime.js";
import {
  BLOB_ACCESS_KEY_ID_BINDING,
  configSchema,
  existingInfra,
  existingS3Blob,
  infra,
  s3Blob,
} from "./stack.js";

const inputs = (config = {}) =>
  infra.inputs(configSchema.parse(config), {} as never);

describe("blob-s3 lifecycle configuration", () => {
  it("defaults to 30-day claim checks and 30 + 7 day overflow orphans", () => {
    expect(inputs()).toMatchObject({
      record_claim_retention_days: 30,
      max_event_retention_days: 30,
      overflow_orphan_margin_days: 7,
    });
  });
  it("passes configured ages to the module", () => {
    expect(
      inputs({
        recordClaimRetentionDays: 21,
        maxEventRetentionDays: 90,
        overflowOrphanMarginDays: 14,
      }),
    ).toMatchObject({
      record_claim_retention_days: 21,
      max_event_retention_days: 90,
      overflow_orphan_margin_days: 14,
    });
    expect(s3Blob({ maxEventRetentionDays: 90 }).config).toEqual({
      maxEventRetentionDays: 90,
    });
  });
  it.each([
    { recordClaimRetentionDays: 14 },
    { recordClaimRetentionDays: 20.5 },
    { maxEventRetentionDays: 0 },
    { overflowOrphanMarginDays: 0 },
  ])("rejects %j", (config) => {
    expect(configSchema.safeParse(config).success).toBe(false);
  });
});

describe("blob-s3 cron purpose", () => {
  it("declares the cron purpose for every capability, each from its own policy output", () => {
    expect(infra.resources.cron).toEqual(out("bucket_arn"));
    for (const capability of ["read", "write", "delete", "list"]) {
      expect(infra.capabilities[capability]?.cron).toEqual(
        out("policies", capability, "cron"),
      );
      expect(infra.capabilities[capability]?.cron).not.toEqual(
        infra.capabilities[capability]?.primary,
      );
    }
  });
  it("leaves an existing bucket without one: its own access control is the only one", () => {
    expect(Object.hasOwn(existingInfra.resources, "cron")).toBe(false);
    for (const policies of Object.values(existingInfra.capabilities))
      expect(Object.hasOwn(policies, "cron")).toBe(false);
  });
});

describe("existingS3Blob", () => {
  const options = {
    bucket: "errtraq",
    region: "local",
    endpoint: "https://s3.example.test/s3",
    forcePathStyle: true,
    accessKeyId: variable("ID"),
    secretAccessKey: variable("KEY"),
  };
  it("selects the runtime without a module and delivers the key pair as secret bindings", () => {
    const selection = existingS3Blob(options);
    expect(selection.existing).toEqual({});
    expect(selection.infra.module.provider).toBe("local");
    expect(selection.manifest.adapterAuthorization).toBe("secret-binding");
    expect(selection.runtimeModule).toBe("@moriyoshi/errtraq-blob-s3/runtime");
    expect(selection.infra.bindings.map((b) => [b.name, b.kind])).toEqual([
      ["ERRTRAQ_BLOB_BUCKET", "env"],
      [BLOB_ACCESS_KEY_ID_BINDING, "secret"],
      ["ERRTRAQ_BLOB_SECRET_ACCESS_KEY", "secret"],
    ]);
    expect(selection.config).toMatchObject({
      endpoint: options.endpoint,
      forcePathStyle: true,
      secretDelivery: "identifier",
    });
  });
  it("withholds the key pair from the roles the platform gives a workload identity (K-D6)", () => {
    const selection = existingS3Blob({
      ...options,
      withholdKeysFrom: ["archive"],
    });
    expect(
      selection.infra.bindings.map((b) => [b.name, b.withheldFrom ?? null]),
    ).toEqual([
      ["ERRTRAQ_BLOB_BUCKET", null],
      [BLOB_ACCESS_KEY_ID_BINDING, ["archive"]],
      ["ERRTRAQ_BLOB_SECRET_ACCESS_KEY", ["archive"]],
    ]);
    // Without the option every role holds the pair.
    expect(
      existingS3Blob(options).infra.bindings.some((b) => b.withheldFrom),
    ).toBe(false);
  });
  it("rejects mixed or non-secret credential references and a bad bucket", () => {
    expect(() =>
      existingS3Blob({ ...options, secretAccessKey: env("KEY") }),
    ).toThrow(/all be/);
    expect(() =>
      existingS3Blob({ ...options, bucket: variable("B") as never }),
    ).toThrow(/bucket/);
  });
  it("validates in the supabase stack and generates no AWS provider or module", () => {
    expect(validateStack(supabase)).toEqual([]);
    const view = deriveDeployment(resolveStack(supabase));
    const names = view.functions.flatMap((fn) =>
      fn.secretBindings.map((item) => item.binding.name),
    );
    expect(names).toContain(BLOB_ACCESS_KEY_ID_BINDING);
    expect(view.functions.some((fn) => fn.secretReads.length > 0)).toBe(true);
    const resolved = resolveStack(supabase);
    const files = JSON.stringify(
      generate(resolved, {
        outputDirectory: "infra/generated/example",
        modulesDirectory: "infra/modules",
        generationEnv: {},
        artifactPaths: Object.fromEntries(
          view.functions.map((fn) => [fn.id, `build/${fn.id}.mjs`]),
        ),
      }),
    );
    expect(files).not.toMatch(/hashicorp\/aws|blob-s3-existing/);
  });
  it("delivers existing-bucket endpoint and region references to deployed functions", async () => {
    const endpoint = env("S3_ENDPOINT");
    const region = variable("s3_region");
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(aws)),
      variables: {
        s3_region: { type: "string", sensitive: false },
        s3_key_id: { type: "string", sensitive: false },
        s3_key_secret: { type: "string", sensitive: false },
      },
      blob: existingS3Blob({
        ...options,
        endpoint,
        region,
        accessKeyId: variable("s3_key_id"),
        secretAccessKey: variable("s3_key_secret"),
      }),
    });
    const view = deriveDeployment(stack);
    const ingest = view.functions.find((fn) => fn.roles.includes("ingest"));
    const names = ingest?.envBindings.map((item) => item.binding.name);
    expect(names).toContain(configReferenceBindingName(endpoint));
    expect(names).toContain(configReferenceBindingName(region));
    const result = generate(stack, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: { S3_ENDPOINT: "https://s3.example.test" },
      artifactPaths: Object.fromEntries(
        view.functions.map((fn) => [fn.id, `build/${fn.id}.zip`]),
      ),
    });
    expect(result.kind).toBe("terraform");
    expect(JSON.stringify(result)).toContain(
      configReferenceBindingName(region),
    );
    expect(JSON.stringify(result)).toContain(
      configReferenceBindingName(endpoint),
    );
    const plan = deployedPlan(stack, ingest?.id ?? "missing");
    const selection = plan.selections.find((item) => item.path === "blob");
    if (!selection) throw new Error("Missing blob selection");
    const fetchSpy = vi.fn(
      async (_url: unknown, _options: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const built = await constructDeployedPlan(
        { ...plan, selections: [selection] },
        {
          [configReferenceBindingName(endpoint)]: "https://s3.example.test",
          [configReferenceBindingName(region)]: "eu-west-1",
          ERRTRAQ_BLOB_BUCKET: "example",
          ERRTRAQ_BLOB_ACCESS_KEY_ID: "key-id-ref",
          ERRTRAQ_BLOB_SECRET_ACCESS_KEY: "key-secret-ref",
        },
        async () => ({ create }),
        undefined,
        {
          read: async (id) =>
            id === "key-id-ref" ? "deployed-access-key" : "secret-value",
        },
      );
      try {
        const blob = built.instances.get("blob") as ReturnType<typeof create>;
        await blob.delete("payloads/project/event");
        expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
          "s3.example.test",
        );
        expect(
          new Headers(fetchSpy.mock.calls[0]?.[1].headers).get("authorization"),
        ).toContain("/eu-west-1/s3/aws4_request");
      } finally {
        await built.close();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
