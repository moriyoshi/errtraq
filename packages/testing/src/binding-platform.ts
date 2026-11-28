import type {
  PlatformManifest,
  PlatformSelection,
} from "@moriyoshi/errtraq-core";

/** An offline platform exercising whole-resource bindings and externally supplied secrets. */
export function bindingPlatform(
  configSchema: PlatformManifest["configSchema"],
  queueTriggerExtrasSchema: NonNullable<
    PlatformManifest["queueTriggerExtrasSchema"]
  >,
): PlatformSelection {
  return {
    manifest: {
      id: "test-bindings",
      kind: "platform",
      runtime: "test",
      compute: "function",
      configSchema,
      capabilities: {},
      runtimes: ["test"],
      requires: [],
      provides: [],
      authorization: "bindings",
      bindingAuthorization: "presence",
      literalQueueNamePattern: "^[a-z][a-z0-9-]{0,62}$",
      valueSecrets: "external",
      queueTriggerExtrasSchema,
      bindingKinds: ["platform", "secret"],
      reservedBindings: [],
    },
    config: {
      roles: ["ingest", "api", "consumer", "cron"],
      split: ["ingest", "api", "consumer", "cron"],
    },
    runtimeModule: "test-bindings",
    infra: {
      module: { provider: "test", component: "worker", outputs: {} },
      inputs: () => ({}),
      resources: {},
      capabilities: {},
      bindings: [],
    },
  };
}
