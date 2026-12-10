import {
  type ActiveStore,
  type BootstrapVault,
  type KV,
  type Logger,
  type RateRejectionConfig,
  type RemoteBootstrapResponse,
  runRemoteBootstrap,
} from "@moriyoshi/errtraq-core/runtime";
import {
  CLOUD_PLATFORM_SCOPE,
  type Fetch,
  type TokenSource,
} from "@moriyoshi/errtraq-gcp-auth";
import { SECRET_MANAGER_ENDPOINT } from "./secrets.js";
import { BOOTSTRAP_SECRET_ENV } from "./stack.js";

/** Secret Manager secret ids; the same rule the module's IAM condition names exactly. */
export const BOOTSTRAP_SECRET_NAME = /^[A-Za-z0-9_-]{1,255}$/;
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
/** The one secret id the function's IAM condition allows; absent or malformed is a deployment bug. */
export function bootstrapSecretName(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const name = environment[BOOTSTRAP_SECRET_ENV];
  if (!name || !BOOTSTRAP_SECRET_NAME.test(name))
    throw new Error("Missing or invalid bootstrap secret name binding");
  return name;
}
export interface GcpBootstrapVaultOptions {
  projectId: string;
  tokens: Pick<TokenSource, "getAccessToken">;
  fetch?: Fetch;
  endpoint?: string;
  sleep?: (ms: number) => Promise<void>;
}
/**
 * Secret Manager create-or-read for the bootstrap secret. Secret creation and the first version
 * are two calls (AWS does both in one), so the canonical value is always **version 1**: a caller
 * that finds no version 1 adds its candidate and then reads version 1 back, so concurrent
 * bootstraps converge on whichever candidate became version 1 and the others are discarded. The
 * returned identifier names version 1 (operators read that version; later versions are ignored).
 * `replace` supersedes that value when its project was deleted: it adds the candidate as a new
 * version and then moves the secret's `errtraq-bootstrap-version` annotation to it with the
 * secret's `etag` as the precondition, so the move is a true compare-and-swap (a concurrent move
 * changes the etag and Secret Manager answers 409 ABORTED). The annotation names the canonical
 * version; a secret without it is canonical at version 1. A losing replace leaves its added
 * version behind, unreferenced. Version 1 and other superseded versions stay enabled and keep the
 * old DSN document; delete them as part of the project's cleanup if that matters.
 * Requires `secretmanager.secrets.create`, `secretmanager.secrets.get`,
 * `secretmanager.secrets.update`, `secretmanager.versions.add` and
 * `secretmanager.versions.access` on that one secret id (IAM condition, module in G6).
 */
export function gcpBootstrapVault(
  options: GcpBootstrapVaultOptions,
): BootstrapVault {
  if (!PROJECT_ID.test(options.projectId))
    throw new Error("Invalid Google project id");
  const fetcher = options.fetch ?? fetch;
  const endpoint = (options.endpoint ?? SECRET_MANAGER_ENDPOINT).replace(
    /\/+$/,
    "",
  );
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  // Only the status leaves this function: provider bodies can echo request data.
  const call = async (
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json?: Record<string, unknown> }> => {
    let response: Response;
    try {
      const token = await options.tokens.getAccessToken([CLOUD_PLATFORM_SCOPE]);
      response = await fetcher(`${endpoint}/v1/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("Secret Manager bootstrap operation failed");
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    try {
      const json: unknown = await response.json();
      if (!json || typeof json !== "object" || Array.isArray(json))
        throw new Error();
      return { status: response.status, json: json as Record<string, unknown> };
    } catch {
      throw new Error("Secret Manager bootstrap operation failed");
    }
  };
  const decode = (json: Record<string, unknown> | undefined): string => {
    const data = (json?.payload as { data?: unknown } | undefined)?.data;
    if (typeof data !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(data))
      throw new Error("Unable to read bootstrap secret");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(
          atob(data.replaceAll("-", "+").replaceAll("_", "/")),
          (c) => c.charCodeAt(0),
        ),
      );
    } catch {
      throw new Error("Unable to read bootstrap secret");
    }
  };
  const VERSION_ANNOTATION = "errtraq-bootstrap-version";
  const encode = (value: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(value)));
  /** The secret's etag, annotations and canonical version name (version 1 when unannotated). */
  const metadata = async (secret: string) => {
    const got = await call("GET", secret);
    if (got.status !== 200) throw new Error("Unable to read bootstrap secret");
    const annotations: Record<string, string> = {};
    const raw = got.json?.annotations;
    if (raw && typeof raw === "object" && !Array.isArray(raw))
      for (const [key, value] of Object.entries(raw))
        if (typeof value === "string") annotations[key] = value;
    const pinned = annotations[VERSION_ANNOTATION];
    if (pinned !== undefined && !/^[1-9][0-9]{0,17}$/.test(pinned))
      throw new Error("Unable to read bootstrap secret");
    return {
      etag: typeof got.json?.etag === "string" ? got.json.etag : undefined,
      annotations,
      version: `${secret}/versions/${pinned ?? "1"}`,
    };
  };
  return {
    async replace(name, expected, candidate) {
      if (!BOOTSTRAP_SECRET_NAME.test(name))
        throw new Error("Invalid bootstrap secret name");
      const secret = `projects/${options.projectId}/secrets/${name}`;
      const state = async () => {
        const meta = await metadata(secret);
        const read = await call("GET", `${meta.version}:access`);
        if (read.status !== 200)
          throw new Error("Unable to read bootstrap secret");
        return { meta, value: decode(read.json) };
      };
      const before = await state();
      if (before.value !== expected || !before.meta.etag)
        return {
          identifier: before.meta.version,
          value: before.value,
          replaced: false,
        };
      const added = await call("POST", `${secret}:addVersion`, {
        payload: { data: encode(candidate) },
      });
      const number = /\/versions\/([1-9][0-9]{0,17})$/.exec(
        String(added.json?.name ?? ""),
      )?.[1];
      if (added.status !== 200 || !number)
        throw new Error("Unable to replace bootstrap secret");
      const moved = await call("PATCH", `${secret}?updateMask=annotations`, {
        etag: before.meta.etag,
        annotations: {
          ...before.meta.annotations,
          [VERSION_ANNOTATION]: number,
        },
      });
      if (moved.status === 200)
        return {
          identifier: `${secret}/versions/${number}`,
          value: candidate,
          replaced: true,
        };
      // ABORTED (409) or a failed precondition (412): another writer moved the pointer first.
      if (moved.status !== 409 && moved.status !== 412)
        throw new Error("Unable to replace bootstrap secret");
      const now = await state();
      return {
        identifier: now.meta.version,
        value: now.value,
        replaced: false,
      };
    },
    async claim(name, candidate) {
      if (!BOOTSTRAP_SECRET_NAME.test(name))
        throw new Error("Invalid bootstrap secret name");
      const secret = `projects/${options.projectId}/secrets/${name}`;
      const created = await call(
        "POST",
        `projects/${options.projectId}/secrets?secretId=${encodeURIComponent(name)}`,
        { replication: { automatic: {} } },
      );
      // 409: another caller (or an earlier attempt) created the secret.
      if (created.status !== 200 && created.status !== 409)
        throw new Error("Unable to create bootstrap secret");
      const first = `${secret}/versions/1`;
      // A replaced secret names its canonical version in an annotation; otherwise it is version 1.
      const canonical = (await metadata(secret)).version;
      for (let attempt = 0; attempt < 8; attempt++) {
        const read = await call("GET", `${canonical}:access`);
        if (read.status === 200)
          return { identifier: canonical, value: decode(read.json) };
        if (canonical !== first)
          throw new Error("Unable to read bootstrap secret");
        if (read.status !== 404 && read.status !== 400)
          throw new Error("Unable to read bootstrap secret");
        // No version 1 yet (or it is not enabled): add ours and read version 1 back.
        const added = await call("POST", `${secret}:addVersion`, {
          payload: {
            data: encode(candidate),
          },
        });
        if (added.status === 200) {
          const read = await call("GET", `${first}:access`);
          if (read.status !== 200)
            throw new Error("Unable to read bootstrap secret");
          const value = decode(read.json);
          const won = (added.json?.name as string | undefined)?.endsWith(
            "/versions/1",
          );
          return {
            identifier: first,
            value,
            ...(won && value === candidate ? { created: true } : {}),
          };
        }
        await sleep(Math.random() * Math.min(500, 25 * 2 ** attempt));
      }
      throw new Error("Unable to read bootstrap secret");
    },
  };
}
export interface BootstrapHandlerOptions {
  stackName: string;
  store: ActiveStore;
  kv: KV;
  vault: BootstrapVault;
  /** Fixed by the deployment (see {@link bootstrapSecretName}); the invoker cannot choose it. */
  secretName: string;
  retentionDays?: number;
  maxRetentionDays?: number;
  rateRejection?: RateRejectionConfig;
  logger?: Pick<Logger, "info" | "error">;
}
/**
 * Handler of the operator-invoked bootstrap service. The body is the request document
 * (non-secret options only); the result is a non-secret summary or a scrubbed error document.
 * The DSN goes to the bootstrap secret and is never returned or logged.
 * The response field `secret.arn` carries the Secret Manager version resource name.
 */
export function createBootstrapHandler(
  options: BootstrapHandlerOptions,
): (body: unknown) => Promise<RemoteBootstrapResponse> {
  return (body) => runRemoteBootstrap(body, options);
}
