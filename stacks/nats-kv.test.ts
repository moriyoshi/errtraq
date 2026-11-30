import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import {
  deriveDeployment,
  resolveStack,
  type StackConfig,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { natsKv } from "@moriyoshi/errtraq-kv-nats/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import aws from "./aws-nats-kv.js";
import cloudflare from "./cloudflare.js";
import kubernetes from "./kubernetes.js";
import local from "./local-nats-kv.js";

const copy = (stack: object) =>
  Object.fromEntries(Object.entries(stack)) as StackConfig;
const messages = (stack: StackConfig) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const servers = ["nats://nats.internal:4222"];

describe("kv-nats example stacks", () => {
  it("validates the standalone stack, whose server URL comes from the environment", () => {
    expect(messages(local)).toEqual([]);
    expect(local.kv.config).toMatchObject({
      servers: [{ name: "ERRTRAQ_NATS_URL", phase: "runtime" }],
      bucket: "errtraq_kv",
      reachableFromFunctions: false,
    });
    expect(local.kv.manifest.requires).toEqual(["long-lived-process"]);
  });
  it("validates Lambda with the reachable-server declaration and generates its wiring", () => {
    expect(messages(aws)).toEqual([]);
    const view = deriveDeployment(aws);
    const result = generate(aws, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: Object.fromEntries(
        view.functions.map((fn) => [fn.id, `build/${fn.id}.mjs`]),
      ),
    });
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const root = JSON.parse(result.files["main.tf.json"] ?? "{}");
    // The existing server has no module: nothing of kv-nats is provisioned.
    expect(Object.keys(root.module)).not.toContain("kv");
    // The credential binding is delivered as a secret, never as a plain environment value.
    expect(result.files["main.tf.json"]).toContain(
      "ERRTRAQ_KV_NATS_CREDENTIALS",
    );
    const environments = Object.values(
      root.module.platform.functions as Record<
        string,
        { environment: Record<string, string> }
      >,
    ).map((fn) => fn.environment);
    const using = environments.filter(
      (environment) => environment.ERRTRAQ_KV_NATS_BUCKET,
    );
    expect(using.length).toBeGreaterThan(0);
    for (const environment of using) {
      expect(environment.ERRTRAQ_KV_NATS_BUCKET).toBe("errtraq_kv");
      expect(environment.ERRTRAQ_CONFIG_VAR_nats_url).toBe(
        "$" + "{var.nats_url}",
      );
    }
  });
  it("rejects the same KV on Lambda without the declaration", () => {
    const stack = copy({
      ...copy(aws),
      kv: natsKv({
        servers,
        auth: "token",
        secret: aws.kv.infra.bindings.find((b) => b.kind === "secret")
          ?.value as never,
      }),
    });
    expect(messages(stack).join("\n")).toContain("long-lived-process");
  });
  it("accepts Cloud Run with the declaration and rejects it without", () => {
    const base = {
      name: "gcp-nats-kv",
      providers: {
        google: {
          source: "hashicorp/google",
          version: "~> 8.0",
          project: "example-project",
          region: "europe-west1",
          tags: { app: "errtraq" },
        },
      },
      variables: {
        nats_credentials: { type: "string", sensitive: false, default: "id" },
      },
      platform: cloudRun({
        projectId: "example-project",
        region: "europe-west1",
        image: `europe-docker.pkg.dev/example/errtraq/app@sha256:${"a".repeat(64)}`,
      }),
      store: firestoreStore({
        projectId: "example-project",
        location: "europe-west1",
      }),
      queue: pubsubQueue({
        projectId: "example-project",
        region: "europe-west1",
        mode: "shared",
      }),
      blob: gcsBlob({ location: "europe-west1" }),
    };
    const stackWith = (reachableFromFunctions: boolean) =>
      copy({
        ...base,
        kv: natsKv({
          servers,
          auth: "token",
          secret: variable("nats_credentials"),
          reachableFromFunctions,
        }),
      });
    expect(messages(stackWith(true)).filter((m) => m.startsWith("kv"))).toEqual(
      [],
    );
    expect(messages(stackWith(false)).join("\n")).toContain(
      "long-lived-process",
    );
  });
  it("validates on the Kubernetes platform in place of its Redis KV", () => {
    expect(messages(kubernetes)).toEqual([]);
    const stack = copy({
      ...copy(kubernetes),
      kv: natsKv({
        servers: ["nats://nats.messaging.svc:4222"],
        auth: "token",
        secret: variable("ERRTRAQ_NATS_CREDENTIALS"),
      }),
    });
    expect(messages(stack)).toEqual([]);
  });
  it("rejects Workers, which cannot open a NATS connection", () => {
    const stack = copy({
      ...copy(cloudflare),
      kv: natsKv({ servers, reachableFromFunctions: true }),
    });
    const found = messages(stack).filter((m) => m.startsWith("kv"));
    expect(found.length).toBeGreaterThan(0);
    expect(found.join("\n")).toMatch(/runtime|workers/i);
    expect(resolveStack).toBeDefined();
  });
});
