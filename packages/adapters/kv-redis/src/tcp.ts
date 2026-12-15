import { readFile } from "node:fs/promises";
import {
  signElastiCacheAuthToken,
  signMemoryDbAuthToken,
} from "@moriyoshi/errtraq-aws-signing";
import type { CreateContext } from "@moriyoshi/errtraq-core";
import {
  createClient,
  createCluster,
  ErrorReply,
  ReconnectStrategyError,
  type RedisClientOptions,
  type RedisClusterOptions,
  TimeoutError,
  TimeoutReadError,
} from "redis";
import {
  awsIamCredentials,
  type CredentialsProviderLike,
  cachedToken,
  gcpIamCredentials,
  keyOf,
} from "./iam.js";
import {
  RedisKV,
  RedisReplyError,
  type RedisTransport,
  RedisTransportError,
} from "./kv.js";
import { secretReader } from "./runtime.js";
import {
  configSchema,
  REDIS_CA_BINDING,
  REDIS_CACHE_NAME_BINDING,
  REDIS_HOST_BINDING,
  REDIS_PORT_BINDING,
  REDIS_SECRET_BINDING,
  REDIS_USER_BINDING,
  type RedisKvConfig,
  type RedisKvParsedConfig,
} from "./stack.js";

/**
 * node-redis command options the transport sets: `timeout` also rejects a command already sent
 * (`rejectInFlight`), and the client discards the late reply.
 */
export interface TcpCommandOptions {
  timeout: number;
  rejectInFlight: true;
}
export interface TcpClientLike {
  connect(): Promise<unknown>;
  sendCommand(args: string[], options?: TcpCommandOptions): Promise<unknown>;
  on(event: "error", listener: (error: Error) => void): unknown;
  close(): Promise<unknown>;
  destroy(): unknown;
}
/** A managed server reached by name, authenticated by a credentials provider (never a password). */
export interface TcpEndpoint {
  host: string;
  port: number;
  /** Verify the certificate and the host name (`rediss`). */
  tls: boolean;
  /** The name checked against the certificate when it is not `host`. */
  servername?: string;
  /** PEM of the server's CA when it is not in Node's store. */
  ca?: string;
  /** PEM of the client certificate (with `key`) for a server that requires one. */
  cert?: string;
  key?: string;
  /** Asked on every (re)connect (async) or pushed on a live connection (streaming). */
  credentials?: CredentialsProviderLike;
}
/** TLS material of a URL target: file contents read when the connection is opened. */
export interface TcpTlsMaterial {
  ca?: string;
  cert?: string;
  key?: string;
}
export type TcpTarget = { cluster: boolean } & (
  | { url: string; tls?: TcpTlsMaterial; endpoint?: undefined }
  | { endpoint: TcpEndpoint; url?: undefined }
);
export interface TcpTransportOptions {
  /** The `redis://` or `rediss://` URL (a secret), resolved on first use. */
  url?: () => Promise<string>;
  /** With `url`: the private CA and client certificate, read on every new connection. */
  tls?: () => Promise<TcpTlsMaterial>;
  /** A managed endpoint with a credentials provider, resolved on every new connection. */
  endpoint?: () => Promise<TcpEndpoint>;
  /** Use the cluster client, which follows `MOVED`. Every command has exactly one key. */
  cluster?: boolean;
  /**
   * Close and rebuild the connection once it is this old, ahead of the server's connection cap (12 h
   * on ElastiCache and MemoryDB, verify). Absent means never.
   */
  maxAgeMs?: number;
  now?: () => number;
  /** Time limit of one command in milliseconds (default `DEFAULT_REQUEST_TIMEOUT_MS`). */
  requestTimeoutMs?: number;
  /**
   * Time limit of opening a connection in milliseconds: the socket, AUTH, `HELLO` and cluster
   * discovery together (default `DEFAULT_OPEN_TIMEOUT_MS`).
   */
  openTimeoutMs?: number;
  /** Replaces node-redis in tests. */
  connect?: (target: TcpTarget) => TcpClientLike;
}
/** The REST transport's default too. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
/**
 * A refused `AUTH` (an expired or wrong token) reaches `connect()` wrapped in a reconnect or
 * root-node error that hides the server's reply; recover the reply so it maps to access denied.
 */
function authFailure(error: unknown): RedisReplyError | undefined {
  const inner =
    error instanceof ReconnectStrategyError ? error.socketError : error;
  if (
    inner instanceof Error &&
    (inner instanceof ErrorReply ||
      /^(WRONGPASS|NOPERM|NOAUTH)\b/.test(inner.message))
  )
    return new RedisReplyError(inner.message);
  return undefined;
}
const CONNECT_TIMEOUT_MS = 5000;
/**
 * node-redis's `connectTimeout` ends once the socket is up, so a server that accepts it and never
 * answers the handshake would hang `connect()`; this bounds the whole open: the socket's own limit
 * plus one command's worth for the handshake.
 */
export const DEFAULT_OPEN_TIMEOUT_MS =
  CONNECT_TIMEOUT_MS + DEFAULT_REQUEST_TIMEOUT_MS;
// Fail the command instead of retrying forever; the next command reconnects.
const reconnectStrategy = (retries: number) =>
  retries >= 2 ? new Error("Redis reconnect gave up") : 100;

interface ClusterLike {
  connect(): Promise<unknown>;
  sendCommand(
    firstKey: string,
    isReadonly: boolean,
    args: string[],
    options?: TcpCommandOptions,
  ): Promise<unknown>;
  on(event: "error", listener: (error: Error) => void): unknown;
  close(): Promise<unknown>;
  destroy(): unknown;
}
/** The node-redis client for a target: standalone, or a cluster client adapted to `sendCommand(args)`. */
export function nodeRedisClient(target: TcpTarget): TcpClientLike {
  const socketBase = { connectTimeout: CONNECT_TIMEOUT_MS, reconnectStrategy };
  if (!target.cluster) {
    if (target.url !== undefined)
      return createClient({
        url: target.url,
        socket: { ...socketBase, ...tlsSocket(target.tls) },
      } as RedisClientOptions) as unknown as TcpClientLike;
    const { endpoint } = target;
    return createClient({
      socket: { ...socketBase, ...endpointSocket(endpoint, true) },
      ...(endpoint.credentials
        ? { credentialsProvider: endpoint.credentials }
        : {}),
    } as RedisClientOptions) as unknown as TcpClientLike;
  }
  // A cluster client builds each discovered node from `defaults`, not from the root node.
  let cluster: ClusterLike;
  if (target.url !== undefined) {
    const parsed = new URL(target.url);
    const tls = parsed.protocol === "rediss:";
    cluster = createCluster({
      rootNodes: [
        {
          socket: {
            ...socketBase,
            host: parsed.hostname,
            port: Number(parsed.port || 6379),
            tls,
            ...tlsSocket(target.tls),
          },
        },
      ],
      defaults: {
        socket: { ...socketBase, tls, ...tlsSocket(target.tls) },
        ...(parsed.username
          ? { username: decodeURIComponent(parsed.username) }
          : {}),
        ...(parsed.password
          ? { password: decodeURIComponent(parsed.password) }
          : {}),
      },
    } as RedisClusterOptions) as unknown as ClusterLike;
  } else {
    const { endpoint } = target;
    cluster = createCluster({
      rootNodes: [
        { socket: { ...socketBase, ...endpointSocket(endpoint, true) } },
      ],
      defaults: {
        socket: { ...socketBase, ...endpointSocket(endpoint, false) },
        ...(endpoint.credentials
          ? { credentialsProvider: endpoint.credentials }
          : {}),
      },
    } as RedisClusterOptions) as unknown as ClusterLike;
  }
  return {
    connect: () => cluster.connect(),
    sendCommand: (args, options) =>
      cluster.sendCommand(keyOf(args), false, args, options),
    on: (event, listener) => cluster.on(event, listener),
    close: () => cluster.close(),
    destroy: () => cluster.destroy(),
  };
}
/** The socket options carrying a private CA and client certificate; certificate checks stay on. */
export function tlsSocket(tls: TcpTlsMaterial | undefined) {
  return {
    ...(tls?.ca ? { ca: tls.ca } : {}),
    ...(tls?.cert ? { cert: tls.cert } : {}),
    ...(tls?.key ? { key: tls.key } : {}),
  };
}
function endpointSocket(endpoint: TcpEndpoint, root: boolean) {
  return {
    ...(root ? { host: endpoint.host, port: endpoint.port } : {}),
    tls: endpoint.tls,
    ...(endpoint.tls && root && endpoint.servername
      ? { servername: endpoint.servername }
      : {}),
    ...(endpoint.tls
      ? tlsSocket({
          ...(endpoint.ca ? { ca: endpoint.ca } : {}),
          ...(endpoint.cert ? { cert: endpoint.cert } : {}),
          ...(endpoint.key ? { key: endpoint.key } : {}),
        })
      : {}),
  };
}

/** One node-redis connection, opened on the first command and rebuilt after a failed connect. */
export class TcpTransport implements RedisTransport {
  private client: Promise<TcpClientLike> | undefined;
  private openedAt: number | undefined;
  /** Set once any connection of this transport got through connect (so AUTH succeeded). */
  private everConnected = false;
  constructor(private readonly options: TcpTransportOptions) {
    if (!options.url === !options.endpoint)
      throw new Error("A TCP transport takes exactly one of url and endpoint");
  }
  private now(): number {
    return (this.options.now ?? Date.now)();
  }
  /** Retire a connection older than the limit; its queued commands finish before it closes. */
  private recycleIfOld(): void {
    const { maxAgeMs } = this.options;
    if (
      !maxAgeMs ||
      !this.client ||
      this.openedAt === undefined ||
      this.now() - this.openedAt < maxAgeMs
    )
      return;
    const old = this.client;
    this.client = undefined;
    this.openedAt = undefined;
    void old
      .then((client) => client.close().catch(() => client.destroy()))
      .catch(() => {});
  }
  private async urlTarget(cluster: boolean): Promise<TcpTarget> {
    const url = await (this.options.url as () => Promise<string>)();
    const tls = this.options.tls ? await this.options.tls() : undefined;
    if (tls && Object.keys(tls).length > 0 && !url.startsWith("rediss:"))
      throw new Error(
        "Redis tls options need a rediss:// connection URL; a redis:// URL is not encrypted",
      );
    return { cluster, url, ...(tls ? { tls } : {}) };
  }
  private open(): Promise<TcpClientLike> {
    this.recycleIfOld();
    this.client ??= (async () => {
      const cluster = this.options.cluster ?? false;
      const target: TcpTarget = this.options.endpoint
        ? { cluster, endpoint: await this.options.endpoint() }
        : await this.urlTarget(cluster);
      const client = (this.options.connect ?? nodeRedisClient)(target);
      // node-redis reconnects by itself; an unhandled `error` event would crash the process.
      let lastError: Error | undefined;
      client.on("error", (error) => {
        lastError = error;
      });
      const connecting = client.connect();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new RedisTransportError("unavailable", "Redis connect timed out"),
            ),
          this.options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
        );
      });
      try {
        await Promise.race([connecting, timedOut]);
      } catch (error) {
        // An abandoned connect can still reject once destroyed.
        connecting.catch(() => {});
        client.destroy();
        if (error instanceof RedisTransportError) throw error;
        throw this.transientAuth(
          authFailure(error) ?? authFailure(lastError) ?? error,
        );
      } finally {
        clearTimeout(timer);
      }
      this.everConnected = true;
      this.openedAt = this.now();
      return client;
    })().catch((error) => {
      this.client = undefined;
      throw error;
    });
    return this.client;
  }
  async command(args: readonly (string | number)[]): Promise<unknown> {
    const pending = this.open();
    try {
      const client = await pending;
      // Never retried here: a timed-out write may have been applied, so the caller decides.
      return await client.sendCommand(args.map(String), {
        timeout: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        rejectInFlight: true,
      });
    } catch (error) {
      if (error instanceof ErrorReply)
        throw this.transientAuth(new RedisReplyError(error.message));
      if (
        error instanceof RedisReplyError ||
        error instanceof RedisTransportError
      )
        throw this.transientAuth(error);
      // A broken or stalled connection is dropped, so the next command opens a fresh one.
      void this.discard(pending);
      throw new RedisTransportError(
        "unavailable",
        error instanceof TimeoutError || error instanceof TimeoutReadError
          ? "Redis command timed out"
          : "Redis connection failed",
        undefined,
        { cause: error },
      );
    }
  }
  /**
   * After a failover the new primary can briefly refuse a re-`AUTH` with the IAM token. Once this
   * transport has authenticated, WRONGPASS or NOAUTH is transient; a first-AUTH failure and NOPERM
   * stay access denied (a missing grant must still read as such).
   */
  private transientAuth<T>(error: T): T | RedisTransportError {
    if (
      this.everConnected &&
      error instanceof RedisReplyError &&
      /^(WRONGPASS|NOAUTH)\b/.test(error.message)
    )
      return new RedisTransportError(
        "unavailable",
        "Redis re-authentication failed",
        undefined,
        { cause: error },
      );
    return error;
  }
  private async discard(pending: Promise<TcpClientLike>): Promise<void> {
    if (this.client !== pending) return;
    this.client = undefined;
    this.openedAt = undefined;
    (await pending.catch(() => undefined))?.destroy();
  }
  /** Close the connection; tests and a Node process that wants to exit call this. */
  async close(): Promise<void> {
    const pending = this.client;
    this.client = undefined;
    this.openedAt = undefined;
    if (pending) await (await pending.catch(() => undefined))?.close();
  }
}

/** Signs the IAM token (the AUTH password) for ElastiCache or MemoryDB. */
export type AwsTokenSigner = (input: {
  service: "elasticache" | "memorydb";
  cacheName: string;
  user: string;
  region: string;
  serverless?: boolean;
}) => Promise<string>;
/**
 * The default AWS token signer: `signElastiCacheAuthToken` or `signMemoryDbAuthToken` from
 * `@moriyoshi/errtraq-aws-signing` with the function's credentials from the environment
 * (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`), as the RDS IAM runtime does.
 * The environment is read at every signing, so refreshed credentials are picked up.
 */
export function awsEnvironmentTokenSigner(
  environment: () => Readonly<Record<string, string | undefined>>,
): AwsTokenSigner {
  return async ({ service, cacheName, user, region, serverless }) => {
    const env = environment();
    const credentials = {
      accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
      ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
    };
    return service === "memorydb"
      ? signMemoryDbAuthToken({ cacheName, user, region, credentials })
      : signElastiCacheAuthToken({
          cacheName,
          user,
          region,
          credentials,
          ...(serverless === undefined ? {} : { serverless }),
        });
  };
}
export interface TcpCreateOptions {
  /**
   * Replaces the AWS token signer (tests). Also read from the host binding `awsIamToken`. Absent,
   * `awsEnvironmentTokenSigner` signs with the function's environment credentials.
   */
  signToken?: AwsTokenSigner;
  /** The GCP access-token getter; also read from the `accessToken` host binding (Cloud Run). */
  accessToken?: () => Promise<string>;
  connect?: (target: TcpTarget) => TcpClientLike;
  now?: () => number;
  readFile?: (path: string) => Promise<string>;
}
/** Connections of an IAM-authenticated server are recycled before the 12 h cap (verify). */
export const DEFAULT_IAM_MAX_AGE_MS = 11 * 60 * 60 * 1000;

type ResolvedAuth =
  | Extract<NonNullable<RedisKvParsedTcp["auth"]>, { kind: "gcp-iam" }>
  | (Extract<NonNullable<RedisKvParsedTcp["auth"]>, { kind: "aws-iam" }> & {
      cacheName: string;
      user: string;
    });
function credentialsFor(
  auth: ResolvedAuth,
  bindings: Record<string, unknown>,
  options: TcpCreateOptions,
  environment: () => Readonly<Record<string, string | undefined>>,
): CredentialsProviderLike {
  if (auth.kind === "gcp-iam") {
    const accessToken =
      options.accessToken ??
      (typeof bindings.accessToken === "function"
        ? (bindings.accessToken as () => Promise<string>)
        : undefined);
    if (!accessToken)
      throw new Error("gcp-iam auth requires the accessToken host binding");
    return gcpIamCredentials({
      ...(auth.user ? { user: auth.user } : {}),
      accessToken,
    });
  }
  const signer =
    options.signToken ??
    (typeof bindings.awsIamToken === "function"
      ? (bindings.awsIamToken as AwsTokenSigner)
      : awsEnvironmentTokenSigner(environment));
  const { service, cacheName, user, region, serverless } = auth;
  return awsIamCredentials({
    user,
    token: cachedToken(
      () =>
        signer({
          service,
          cacheName,
          user,
          region,
          ...(serverless === undefined ? {} : { serverless }),
        }),
      options.now ? { now: options.now } : {},
    ),
  });
}
type RedisKvParsedTcp = Extract<
  ReturnType<typeof configSchema.parse>,
  { transport: "tcp" }
>;

function bindingString(bindings: Record<string, unknown>, name: string) {
  const value = bindings[name];
  if (typeof value !== "string" || !value)
    throw new Error(`Missing Redis binding ${name}`);
  return value;
}
/** The endpoint, cache name and user of a stack-created server, from the module-output bindings. */
function resolveEndpoint(
  config: Extract<RedisKvParsedConfig, { transport: "tcp" }>,
  bindings: Record<string, unknown>,
): { host: string; port: number; auth: ResolvedAuth } {
  const auth = config.auth as NonNullable<typeof config.auth>;
  if (config.endpointFrom !== "bindings")
    return {
      host: config.host as string,
      port: config.port ?? 6379,
      auth: auth as ResolvedAuth,
    };
  const port = Number(bindingString(bindings, REDIS_PORT_BINDING));
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`Invalid Redis binding ${REDIS_PORT_BINDING}`);
  return {
    host: bindingString(bindings, REDIS_HOST_BINDING),
    port,
    auth:
      auth.kind === "aws-iam"
        ? {
            ...auth,
            cacheName: bindingString(bindings, REDIS_CACHE_NAME_BINDING),
            user: bindingString(bindings, REDIS_USER_BINDING),
          }
        : auth,
  };
}

function fileReader(options: TcpCreateOptions) {
  return options.readFile ?? ((path: string) => readFile(path, "utf8"));
}
/** The client certificate and key files, read on every connection so a rotated Secret is picked up. */
async function clientPair(
  tls: { certPath?: string | undefined; keyPath?: string | undefined },
  read: (path: string) => Promise<string>,
): Promise<{ cert?: string; key?: string }> {
  if (!tls.certPath || !tls.keyPath) return {};
  const [cert, key] = await Promise.all([
    read(tls.certPath),
    read(tls.keyPath),
  ]);
  return { cert, key };
}

/** Build the TCP-transport KV (Node only). */
export function create(
  context: CreateContext<RedisKvConfig, Record<string, unknown>>,
  options: TcpCreateOptions = {},
): RedisKV & { close(): Promise<void> } {
  const config = configSchema.parse(context.config);
  if (config.transport !== "tcp")
    throw new Error(
      "The rest transport is created by @moriyoshi/errtraq-kv-redis/runtime",
    );
  const { auth } = config;
  let source: Pick<TcpTransportOptions, "url" | "endpoint">;
  if (auth) {
    // The token is the password: a connection URL secret next to it could only be a stale password.
    if (context.bindings[REDIS_SECRET_BINDING] !== undefined)
      throw new Error(
        `Redis auth ${auth.kind} excludes a connection URL secret (${REDIS_SECRET_BINDING})`,
      );
    const endpoint = resolveEndpoint(config, context.bindings);
    const credentials = credentialsFor(
      endpoint.auth,
      context.bindings,
      options,
      () => context.environment ?? process.env,
    );
    const tls = config.tls ?? true;
    const tlsOptions = typeof tls === "object" ? tls : {};
    const readCa = fileReader(options);
    // The CA: a PEM file, PEM text in the config, or the PEM an env binding carries (module output).
    const ca = tlsOptions.caPath
      ? () => readCa(tlsOptions.caPath as string)
      : tlsOptions.caPem
        ? async () => tlsOptions.caPem as string
        : tlsOptions.caFrom === "bindings"
          ? (
              (pem) => async () =>
                pem
            )(bindingString(context.bindings, REDIS_CA_BINDING))
          : undefined;
    source = {
      endpoint: async () => ({
        host: endpoint.host,
        port: endpoint.port,
        tls: tls !== false,
        ...(tlsOptions.servername ? { servername: tlsOptions.servername } : {}),
        ...(ca ? { ca: await ca() } : {}),
        ...(await clientPair(tlsOptions, readCa)),
        credentials,
      }),
    };
  } else {
    const tls = typeof config.tls === "object" ? config.tls : undefined;
    const read = fileReader(options);
    source = {
      url: secretReader(config, context.bindings, context.secretSource),
      ...(tls
        ? {
            tls: async (): Promise<TcpTlsMaterial> => ({
              ...(tls.caPath
                ? { ca: await read(tls.caPath) }
                : tls.caPem
                  ? { ca: tls.caPem }
                  : {}),
              ...(await clientPair(tls, read)),
            }),
          }
        : {}),
    };
  }
  const maxAgeMs =
    config.connectionMaxAgeMs ?? (auth ? DEFAULT_IAM_MAX_AGE_MS : undefined);
  const transport = new TcpTransport({
    ...source,
    cluster: config.cluster ?? auth !== undefined,
    ...(config.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: config.requestTimeoutMs }),
    ...(config.openTimeoutMs === undefined
      ? {}
      : { openTimeoutMs: config.openTimeoutMs }),
    ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
    ...(options.now ? { now: options.now } : {}),
    ...(options.connect ? { connect: options.connect } : {}),
  });
  const kv = new RedisKV({
    transport,
    ...(config.keyPrefix === undefined ? {} : { keyPrefix: config.keyPrefix }),
  });
  return Object.assign(kv, { close: () => transport.close() });
}
export { RedisKV } from "./kv.js";
