import {
  type ActiveStore,
  type BootstrapVault,
  type KV,
  type Logger,
  type RateRejectionConfig,
  runRemoteBootstrap,
} from "@moriyoshi/errtraq-core/runtime";
import { BOOTSTRAP_ROUTE, HEALTH_ROUTE, MIGRATE_ROUTE } from "./stack.js";

/** Shortest bearer token the bootstrap Worker accepts; a shorter or missing one fails closed. */
export const MIN_BOOTSTRAP_TOKEN_LENGTH = 32;
/** The request documents are tiny: refuse anything larger before parsing. */
const MAX_BODY_BYTES = 16_384;
/** A KV that also owns a schema (the D1 KV adapter). */
export type MigratableKv = KV & { migrate?(): Promise<void> };
/**
 * Compare two secrets without leaking where they differ: both are hashed to fixed-length digests
 * with SHA-256 and the digests are compared over their whole length.
 */
async function equalSecrets(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map(
      async (value) =>
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", encoder.encode(value)),
        ),
    ),
  );
  if (!x || !y) return false;
  let difference = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) difference |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return difference === 0;
}
/**
 * The DSN document lives in the D1 KV under a fixed key. A DSN carries the project's public key
 * (it is embedded in client applications), so the KV is an adequate vault; the claim converges
 * because the candidate of one org and project is always the same document.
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
export interface BootstrapWorkerOptions {
  stackName: string;
  store: ActiveStore;
  kv: MigratableKv;
  /** The volatile-group KV whose schema this Worker also creates (kv-d1), when it is not the durable one. */
  volatileKv?: MigratableKv;
  /** The operator's bearer token (a secret binding set outside Terraform); absent fails closed. */
  token: string | undefined;
  /** The KV key suffix of the DSN document; fixed by the deployment, never by the caller. */
  secretName: string;
  retentionDays?: number;
  maxRetentionDays?: number;
  rateRejection?: RateRejectionConfig;
  logger?: Pick<Logger, "info" | "error">;
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
/**
 * `fetch` of the bootstrap Worker. Every route except the health probe needs
 * `Authorization: Bearer <ERRTRAQ_BOOTSTRAP_TOKEN>`: the Worker has no other trust anchor, and
 * nothing runs (no migration, no store access) before the check. `POST /_errtraq/migrate`
 * creates or upgrades the store and KV schemas; `POST /_errtraq/bootstrap` does that and then
 * creates the organization, project and DSN key (idempotently) and answers with the DSN.
 */
export function createBootstrapFetch(
  options: BootstrapWorkerOptions,
): (request: Request) => Promise<Response> {
  const migrate = async () => {
    await options.store.migrate();
    // A D1 KV owns a table of its own; the store's KV facet (`store.kv`) is created by the store's migration.
    await options.kv.migrate?.();
    if (options.volatileKv && options.volatileKv !== options.kv)
      await options.volatileKv.migrate?.();
  };
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (path === HEALTH_ROUTE && request.method === "GET")
      return json(200, { status: "ok" });
    if (path !== BOOTSTRAP_ROUTE && path !== MIGRATE_ROUTE)
      return new Response(null, { status: 404 });
    if (request.method !== "POST")
      return new Response(null, {
        status: 405,
        headers: { allow: "POST" },
      });
    const token = options.token;
    if (!token || token.length < MIN_BOOTSTRAP_TOKEN_LENGTH)
      return json(503, { error: "The bootstrap token is not configured" });
    const header = request.headers.get("authorization") ?? "";
    const presented = /^Bearer (\S+)$/.exec(header)?.[1];
    if (!presented || !(await equalSecrets(presented, token)))
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": "Bearer" },
      });
    try {
      if (path === MIGRATE_ROUTE) {
        await migrate();
        options.logger?.info("Schemas migrated");
        return json(200, { ok: true, version: 1, migrated: ["store", "kv"] });
      }
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES)
        return json(413, { error: "Request too large" });
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { error: "Invalid JSON" });
      }
      await migrate();
      let claimed: string | undefined;
      const vault = kvBootstrapVault(options.kv);
      const result = await runRemoteBootstrap(body, {
        stackName: options.stackName,
        store: options.store,
        kv: options.kv,
        vault: {
          claim: async (name, candidate) => {
            const claim = await vault.claim(name, candidate);
            claimed = claim.value;
            return claim;
          },
          replace: async (name, expected, candidate) => {
            const replaced = await vault.replace(name, expected, candidate);
            claimed = replaced.value;
            return replaced;
          },
        },
        secretName: options.secretName,
        ...(options.retentionDays === undefined
          ? {}
          : { retentionDays: options.retentionDays }),
        ...(options.maxRetentionDays === undefined
          ? {}
          : { maxRetentionDays: options.maxRetentionDays }),
        ...(options.rateRejection
          ? { rateRejection: options.rateRejection }
          : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      });
      if (!result.ok) return json(200, result);
      let dsn: unknown;
      try {
        dsn = (JSON.parse(claimed ?? "") as { dsn?: unknown }).dsn;
      } catch {
        dsn = undefined;
      }
      // The authenticated operator receives the DSN (its key is public by design).
      return json(200, {
        ...result,
        ...(typeof dsn === "string" ? { dsn } : {}),
      });
    } catch (error) {
      options.logger?.error("Bootstrap failed", {
        errorName: error instanceof Error ? error.name.slice(0, 64) : "unknown",
      });
      return json(500, {
        error: "Bootstrap failed; the Worker log names the error class",
      });
    }
  };
}
