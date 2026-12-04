import {
  CLOUD_PLATFORM_SCOPE,
  type Fetch,
  type TokenSource,
} from "@moriyoshi/errtraq-gcp-auth";

/** The part of a Cloud SQL instance the operator command inspects. */
export interface CloudSqlInstanceInfo {
  connectionName: string | undefined;
  /** `RUNNABLE` when the instance serves connections. */
  state: string | undefined;
  /** For example `POSTGRES_16`. */
  databaseVersion: string | undefined;
  ipAddresses: string[];
  dnsName: string | undefined;
}
export interface CloudSqlUserInfo {
  name: string;
  /** `BUILT_IN`, `CLOUD_IAM_USER`, `CLOUD_IAM_SERVICE_ACCOUNT`, `CLOUD_IAM_GROUP...`. */
  type: string | undefined;
}
/** The Cloud SQL Admin API calls the IAM user retirement needs; tests inject a fake. */
export interface CloudSqlAdmin {
  /** `null` when the instance does not exist. */
  getInstance(
    project: string,
    instance: string,
  ): Promise<CloudSqlInstanceInfo | null>;
  listUsers(project: string, instance: string): Promise<CloudSqlUserInfo[]>;
  /** Deletes the user and waits for the operation to finish. */
  deleteUser(project: string, instance: string, name: string): Promise<void>;
}
/** A failed Admin API call. The message is fixed: a response body can name accounts and hosts. */
export class CloudSqlAdminError extends Error {
  override name = "CloudSqlAdminError";
  constructor(
    readonly action: string,
    readonly status?: number,
    readonly reason?: string,
  ) {
    super(
      `Cloud SQL Admin API ${action} failed${status ? ` (HTTP ${status}${reason ? ` ${reason}` : ""})` : ""}`,
    );
  }
}

export interface CloudSqlAdminOptions {
  tokens: Pick<TokenSource, "getAccessToken">;
  fetch?: Fetch;
  /** Base URL (an emulator); default the public endpoint. */
  endpoint?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How long to wait for the delete operation (default five minutes). */
  operationTimeoutMs?: number;
  pollIntervalMs?: number;
}

const segment = encodeURIComponent;
const STATUS = /^[A-Z][A-Z_]{2,40}$/;

/** A Cloud SQL Admin API client over `fetch` with the operator's access token. */
export function createCloudSqlAdmin(
  options: CloudSqlAdminOptions,
): CloudSqlAdmin {
  const fetcher = options.fetch ?? fetch;
  const endpoint = (
    options.endpoint ?? "https://sqladmin.googleapis.com"
  ).replace(/\/+$/, "");
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const timeout = options.operationTimeoutMs ?? 300_000;
  const interval = options.pollIntervalMs ?? 2_000;

  async function call(
    action: string,
    method: "GET" | "DELETE",
    path: string,
    allowNotFound = false,
  ): Promise<unknown> {
    let response: Response;
    try {
      const token = await options.tokens.getAccessToken([CLOUD_PLATFORM_SCOPE]);
      response = await fetcher(`${endpoint}${path}`, {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new CloudSqlAdminError(action);
    }
    if (allowNotFound && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    const body = (await response.json().catch(() => null)) as {
      error?: { status?: unknown };
    } | null;
    if (!response.ok) {
      const status = body?.error?.status;
      throw new CloudSqlAdminError(
        action,
        response.status,
        typeof status === "string" && STATUS.test(status) ? status : undefined,
      );
    }
    return body;
  }
  const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;

  return {
    async getInstance(project, instance) {
      const body = (await call(
        "instances.get",
        "GET",
        `/v1/projects/${segment(project)}/instances/${segment(instance)}`,
        true,
      )) as Record<string, unknown> | null;
      if (!body) return null;
      const addresses = Array.isArray(body.ipAddresses) ? body.ipAddresses : [];
      return {
        connectionName: text(body.connectionName),
        state: text(body.state),
        databaseVersion: text(body.databaseVersion),
        ipAddresses: addresses.flatMap((entry) => {
          const address = text((entry as { ipAddress?: unknown })?.ipAddress);
          return address ? [address] : [];
        }),
        dnsName: text(body.dnsName)?.replace(/\.$/, ""),
      };
    },
    async listUsers(project, instance) {
      const body = (await call(
        "users.list",
        "GET",
        `/v1/projects/${segment(project)}/instances/${segment(instance)}/users`,
      )) as { items?: unknown } | null;
      const items = Array.isArray(body?.items) ? body.items : [];
      return items.flatMap((entry) => {
        const name = text((entry as { name?: unknown })?.name);
        return name
          ? [{ name, type: text((entry as { type?: unknown }).type) }]
          : [];
      });
    },
    async deleteUser(project, instance, name) {
      const operation = (await call(
        "users.delete",
        "DELETE",
        `/v1/projects/${segment(project)}/instances/${segment(instance)}/users?name=${segment(name)}`,
      )) as { name?: unknown; status?: unknown; error?: unknown } | null;
      const operationName = text(operation?.name);
      if (!operationName) throw new CloudSqlAdminError("users.delete");
      const deadline = now() + timeout;
      let current = operation;
      while (current?.status !== "DONE") {
        if (now() >= deadline) throw new CloudSqlAdminError("users.delete");
        await sleep(interval);
        current = (await call(
          "operations.get",
          "GET",
          `/v1/projects/${segment(project)}/operations/${segment(operationName)}`,
        )) as typeof operation;
      }
      if (current.error) throw new CloudSqlAdminError("users.delete");
    },
  };
}
