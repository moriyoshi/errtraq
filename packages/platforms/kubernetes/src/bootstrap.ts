import {
  type ActiveStore,
  type BootstrapVault,
  errorFields,
  type KV,
  type Logger,
  type RateRejectionConfig,
  runRemoteBootstrap,
} from "@moriyoshi/errtraq-core/runtime";
import {
  BOOTSTRAP_ORG_ENV,
  BOOTSTRAP_PROJECT_ENV,
  BOOTSTRAP_SECRET_ENV,
  PUBLIC_INGEST_URL_ENV,
} from "./stack.js";

/** A KV that also owns a schema (a D1-style KV); Kubernetes KVs normally do not. */
export type MigratableKv = KV & { migrate?(): Promise<void> };
/**
 * The DSN document lives in the KV under a fixed key. A DSN carries the project's public key
 * (it is embedded in client applications), so the KV is an adequate vault and the pod needs no
 * Kubernetes API access to publish it. The claim converges: the candidate of one org and
 * project is always the same document.
 */
export function kvBootstrapVault(kv: KV): Required<BootstrapVault> {
  return {
    async claim(name, candidate) {
      const key = `bootstrap/${name}`;
      const existing = await kv.get(key);
      if (existing === null) await kv.put(key, candidate);
      const value = await kv.get(key);
      if (value === null) throw new Error("Unable to read bootstrap secret");
      return {
        identifier: `kv:${key}`,
        value,
        ...(existing === null && value === candidate ? { created: true } : {}),
      };
    },
    // The KV port has no conditional write, so this is read, check, write, read back: a caller that
    // changed the document between the check and the write can be overwritten (callers hold the
    // same candidate in practice, so concurrent runs still converge on one document).
    async replace(name, expected, candidate) {
      const key = `bootstrap/${name}`;
      const identifier = `kv:${key}`;
      const current = await kv.get(key);
      if (current === null) throw new Error("Unable to read bootstrap secret");
      if (current !== expected)
        return { identifier, value: current, replaced: false };
      await kv.put(key, candidate);
      const value = await kv.get(key);
      if (value === null) throw new Error("Unable to read bootstrap secret");
      return { identifier, value, replaced: value === candidate };
    },
  };
}
export interface BootstrapJobOptions {
  stackName: string;
  store: ActiveStore;
  kv: MigratableKv;
  environment: Readonly<Record<string, string | undefined>>;
  retentionDays?: number;
  maxRetentionDays?: number;
  rateRejection?: RateRejectionConfig;
  logger: Pick<Logger, "info" | "error">;
}
/**
 * The hook Job: migrate the schemas, then create the organization, project and DSN key
 * idempotently. It logs ids and flags only, never the DSN or a credential. Returns whether it
 * succeeded; the entry maps that to the exit status, which Helm reports.
 */
export async function runBootstrapJob(
  options: BootstrapJobOptions,
): Promise<boolean> {
  const { environment: env } = options;
  const secretName = env[BOOTSTRAP_SECRET_ENV];
  if (!secretName) {
    options.logger.error("Bootstrap is not configured", {
      missing: BOOTSTRAP_SECRET_ENV,
    });
    return false;
  }
  try {
    await options.store.migrate();
    await options.kv.migrate?.();
  } catch (error) {
    options.logger.error("Bootstrap migration failed", errorFields(error));
    return false;
  }
  const orgSlug = env[BOOTSTRAP_ORG_ENV] ?? "default";
  const projectSlug = env[BOOTSTRAP_PROJECT_ENV] ?? "default";
  const result = await runRemoteBootstrap(
    {
      version: 1,
      orgSlug,
      projectSlug,
      ingestUrl: env[PUBLIC_INGEST_URL_ENV] ?? "",
    },
    {
      stackName: options.stackName,
      store: options.store,
      kv: options.kv,
      vault: kvBootstrapVault(options.kv),
      secretName,
      ...(options.retentionDays === undefined
        ? {}
        : { retentionDays: options.retentionDays }),
      ...(options.maxRetentionDays === undefined
        ? {}
        : { maxRetentionDays: options.maxRetentionDays }),
      ...(options.rateRejection
        ? { rateRejection: options.rateRejection }
        : {}),
      logger: options.logger,
    },
  );
  if (!result.ok) {
    options.logger.error("Bootstrap rejected", {
      code: result.error.code,
      message: result.error.message,
    });
    return false;
  }
  // Where the DSN is, never the DSN: the KV document, and the API path that lists it.
  options.logger.info("Bootstrap DSN stored", {
    location: result.secret.arn,
    keysApi: `/api/0/projects/${orgSlug}/${projectSlug}/keys/`,
  });
  return true;
}
