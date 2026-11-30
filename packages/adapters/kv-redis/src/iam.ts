/**
 * Credential providers for managed Redis-compatible servers that take a short-lived token as the
 * password (ElastiCache and MemoryDB IAM, Memorystore IAM). They are plain functions over an
 * injected token source, shaped like node-redis 6.4's `credentialsProvider` (read from
 * `@redis/client/dist/lib/authx/credentials-provider.d.ts`), and unit-tested with fakes.
 */

export interface BasicAuth {
  username: string;
  password: string;
}
/** Called by node-redis on every (re)connect. */
export interface AsyncCredentialsProviderLike {
  readonly type: "async-credentials-provider";
  credentials(): Promise<BasicAuth>;
}
export interface StreamingListener {
  onNext(credentials: BasicAuth): void;
  onError(error: Error): void;
}
/** node-redis sends `AUTH` on the live connection whenever `onNext` pushes new credentials. */
export interface StreamingCredentialsProviderLike {
  readonly type: "streaming-credentials-provider";
  subscribe(
    listener: StreamingListener,
  ): Promise<[BasicAuth, { dispose(): void }]>;
  onReAuthenticationError(error: Error): void;
}
export type CredentialsProviderLike =
  | AsyncCredentialsProviderLike
  | StreamingCredentialsProviderLike;

/** An AWS IAM token is valid for 15 minutes; reuse one for at most this long (verify: 900 s). */
export const AWS_TOKEN_REUSE_MS = 10 * 60 * 1000;
/** Re-sign this far ahead of the token expiry on a live connection. */
export const DEFAULT_GCP_REFRESH_MS = 30 * 60 * 1000;

/**
 * Re-signs before expiry: a token is reused for `ttlMs` (default 10 minutes of the 15), so a
 * reconnect never presents a token about to lapse, and a burst of reconnects signs once. A failed
 * signing is not cached.
 */
export function cachedToken(
  sign: () => Promise<string>,
  options: { ttlMs?: number; now?: () => number } = {},
): () => Promise<string> {
  const ttlMs = options.ttlMs ?? AWS_TOKEN_REUSE_MS;
  const now = options.now ?? Date.now;
  let cached: { token: Promise<string>; expiresAt: number } | undefined;
  return () => {
    if (!cached || now() >= cached.expiresAt) {
      const entry = { token: sign(), expiresAt: now() + ttlMs };
      cached = entry;
      entry.token.catch(() => {
        if (cached === entry) cached = undefined;
      });
    }
    return cached.token;
  };
}

/**
 * ElastiCache and MemoryDB: the IAM token is only checked at `AUTH`, so an async provider that
 * signs on every (re)connect is enough, together with the transport's recycle before the 12 h
 * connection cap (verify).
 */
export function awsIamCredentials(options: {
  user: string;
  token: () => Promise<string>;
}): AsyncCredentialsProviderLike {
  return {
    type: "async-credentials-provider",
    credentials: async () => ({
      username: options.user,
      password: await options.token(),
    }),
  };
}

/**
 * Memorystore: the OAuth access token lives about an hour and the server may require re-`AUTH` on
 * a live connection (verify), so a streaming provider pushes a fresh token every `refreshMs`. The
 * user name is `default` (verify). A failed refresh ends the stream (node-redis disposes it); the
 * next failed command discards the connection and the next connect fetches a token again.
 */
export function gcpIamCredentials(options: {
  user?: string;
  accessToken: () => Promise<string>;
  refreshMs?: number;
  /** Injected for tests; the real timer is unref'd so it never keeps a process alive. */
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  onReAuthenticationError?: (error: Error) => void;
}): StreamingCredentialsProviderLike {
  const username = options.user ?? "default";
  const refreshMs = options.refreshMs ?? DEFAULT_GCP_REFRESH_MS;
  const start =
    options.setInterval ??
    ((callback: () => void, ms: number) => {
      const handle = setInterval(callback, ms);
      handle.unref?.();
      return handle;
    });
  const stop =
    options.clearInterval ??
    ((handle: unknown) => clearInterval(handle as NodeJS.Timeout));
  const read = async (): Promise<BasicAuth> => ({
    username,
    password: await options.accessToken(),
  });
  return {
    type: "streaming-credentials-provider",
    async subscribe(listener) {
      const initial = await read();
      let disposed = false;
      const handle = start(() => {
        read().then(
          (credentials) => {
            if (!disposed) listener.onNext(credentials);
          },
          (error: unknown) => {
            if (!disposed)
              listener.onError(
                error instanceof Error ? error : new Error(String(error)),
              );
          },
        );
      }, refreshMs);
      return [
        initial,
        {
          dispose() {
            disposed = true;
            stop(handle);
          },
        },
      ];
    },
    onReAuthenticationError: (error) =>
      options.onReAuthenticationError?.(error),
  };
}

/**
 * The key of a command `RedisKV` sends, which `createCluster().sendCommand(firstKey, ...)` needs to
 * route by slot. Every command touches exactly one key (`GET k`, `SET k ...`, `DEL k`,
 * `EVAL script 1 k ...`), so no `CROSSSLOT` can arise; anything else is refused here instead of
 * being routed wrongly.
 */
export function keyOf(args: readonly string[]): string {
  const name = args[0]?.toUpperCase();
  let key: string | undefined;
  if (name === "GET" || name === "DEL" || name === "SET") {
    if (args.length < 2 || (name !== "SET" && args.length !== 2))
      throw new Error(`Unexpected ${name} shape for a cluster`);
    key = args[1];
  } else if (name === "EVAL") {
    if (args[2] !== "1")
      throw new Error("A cluster EVAL must declare exactly one key");
    key = args[3];
  } else throw new Error(`No key rule for ${String(name)} in cluster mode`);
  if (key === undefined) throw new Error("Command has no key");
  return key;
}
