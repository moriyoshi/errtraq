import {
  connect,
  credsAuthenticator,
  type NatsConnection,
} from "@nats-io/transport-node";

export interface ConnectOptions {
  servers: string[];
  auth: "none" | "token" | "userpass" | "creds";
  /** Read when `auth` is not "none". */
  secret?: () => Promise<string>;
  /** CA and client certificate files, read by the client (`tls://` servers). */
  tls?: { caPath?: string; certPath?: string; keyPath?: string } | undefined;
  name?: string;
}

/** Servers older than this have no per-message TTL (`allow_msg_ttl`, the `Nats-TTL` header). */
export const MIN_SERVER_VERSION = [2, 11, 0] as const;

/**
 * Per-key expiry is stored as a per-message TTL, which exists from NATS 2.11. An older server
 * would accept the header and ignore it, so values would never expire: refuse it up front, not
 * silently degrade.
 */
export function assertServerVersion(version: string | undefined): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) throw new Error(`Unrecognized NATS server version: ${version}`);
  const actual = [match[1], match[2], match[3]].map(Number);
  for (const [index, minimum] of MIN_SERVER_VERSION.entries()) {
    const part = actual[index] as number;
    if (part > minimum) return;
    if (part < minimum)
      throw new Error(
        `kv-nats needs NATS server ${MIN_SERVER_VERSION.join(".")} or later (per-message TTL); connected to ${version}`,
      );
  }
}

/** The client's `tls` connect option: empty (system roots) unless files are configured. */
export function natsTlsOptions(
  options: Pick<ConnectOptions, "servers" | "tls">,
): { tls?: Record<string, string> } {
  if (!options.servers.some((server) => server.startsWith("tls://"))) return {};
  const { caPath, certPath, keyPath } = options.tls ?? {};
  return {
    tls: {
      ...(caPath ? { caFile: caPath } : {}),
      ...(certPath ? { certFile: certPath } : {}),
      ...(keyPath ? { keyFile: keyPath } : {}),
    },
  };
}

/**
 * Connect to the operator's servers (duplicated from queue-nats: adapters never import each other).
 * `tls://` servers use TLS with the system roots, or with the `tls` files (CA, client certificate). Reconnects are
 * unbounded: a KV client rides out a server restart, and a request fails with a timeout meanwhile.
 */
export async function connectNats(
  options: ConnectOptions,
): Promise<NatsConnection> {
  const secret = options.auth === "none" ? undefined : await options.secret?.();
  if (options.auth !== "none" && !secret)
    throw new Error(`NATS auth "${options.auth}" needs a credential`);
  const credentials: Record<string, unknown> = {};
  if (options.auth === "token") credentials.token = secret;
  else if (options.auth === "userpass") {
    const split = (secret ?? "").indexOf(":");
    if (split < 1)
      throw new Error("NATS userpass secret must be user:password");
    credentials.user = (secret ?? "").slice(0, split);
    credentials.pass = (secret ?? "").slice(split + 1);
  } else if (options.auth === "creds")
    credentials.authenticator = credsAuthenticator(
      new TextEncoder().encode(secret),
    );
  const nc = await connect({
    servers: options.servers,
    name: options.name ?? "errtraq-kv-nats",
    maxReconnectAttempts: -1,
    ...natsTlsOptions(options),
    ...credentials,
  });
  try {
    assertServerVersion(nc.info?.version);
  } catch (error) {
    await nc.close();
    throw error;
  }
  return nc;
}
