import { createServer, type Server } from "node:net";
import {
  KVAccessDeniedError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import { ErrorReply, ReconnectStrategyError, TimeoutReadError } from "redis";
import { afterEach, describe, expect, it } from "vitest";
import { RedisKV } from "./kv.js";
import {
  REDIS_CA_BINDING,
  REDIS_CACHE_NAME_BINDING,
  REDIS_HOST_BINDING,
  REDIS_PORT_BINDING,
  REDIS_SECRET_BINDING,
  REDIS_USER_BINDING,
} from "./stack.js";
import {
  create,
  DEFAULT_OPEN_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  nodeRedisClient,
  type TcpClientLike,
  type TcpEndpoint,
  type TcpTarget,
  TcpTransport,
} from "./tcp.js";

function client(script: (args: string[]) => unknown): TcpClientLike & {
  sent: string[][];
  closed: number;
  destroyed: number;
} {
  return {
    sent: [],
    closed: 0,
    destroyed: 0,
    async connect() {},
    on() {},
    async sendCommand(args) {
      this.sent.push(args);
      return script(args);
    },
    async close() {
      this.closed++;
    },
    destroy() {
      this.destroyed++;
    },
  };
}
describe("TCP transport", () => {
  it("connects once, on first use, stringifying arguments", async () => {
    const fake = client(() => "v");
    const urls: string[] = [];
    const transport = new TcpTransport({
      url: async () => "redis://secret@host",
      connect: (target) => {
        urls.push(target.url as string);
        return fake;
      },
    });
    const kv = new RedisKV({ transport, keyPrefix: "p:" });
    expect(urls).toEqual([]);
    expect(await kv.get("a")).toBe("v");
    await kv.put("b", "x", { ttlSec: 2 });
    expect(urls).toEqual(["redis://secret@host"]);
    expect(fake.sent).toEqual([
      ["GET", "p:a"],
      ["SET", "p:b", "x", "PX", "2000"],
    ]);
    await transport.close();
    expect(fake.closed).toBe(1);
  });
  it("drops a broken connection so the next command reconnects", async () => {
    const clients = [
      client(() => {
        throw new Error("socket closed");
      }),
      client(() => "ok"),
    ];
    const transport = new TcpTransport({
      url: async () => "redis://host",
      connect: () => clients.shift() as TcpClientLike,
    });
    const kv = new RedisKV({ transport });
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await kv.get("a")).toBe("ok");
  });
});

describe("TCP transport with a credentials provider", () => {
  const endpoint = (credentials: () => Promise<string>) => async () => ({
    host: "cache.example.test",
    port: 6379,
    tls: true,
    credentials: {
      type: "async-credentials-provider" as const,
      credentials: async () => ({
        username: "app",
        password: await credentials(),
      }),
    },
  });
  /** A fake connect that, like node-redis, asks the provider on every new connection. */
  function connecting(clients: ReturnType<typeof client>[]) {
    const passwords: string[] = [];
    return {
      passwords,
      connect: (target: TcpTarget) => {
        const fake = clients.shift() as ReturnType<typeof client>;
        const original = fake.connect;
        fake.connect = async () => {
          const provider = target.endpoint?.credentials;
          if (provider?.type !== "async-credentials-provider")
            throw new Error("expected an async provider");
          passwords.push((await provider.credentials()).password);
          await original.call(fake);
        };
        return fake;
      },
    };
  }
  it("asks the provider on each reconnect after a broken connection", async () => {
    let n = 0;
    const clients = [
      client(() => {
        throw new Error("reset");
      }),
      client(() => "ok"),
    ];
    const { connect, passwords } = connecting(clients);
    const transport = new TcpTransport({
      endpoint: endpoint(async () => `token${++n}`),
      connect,
    });
    const kv = new RedisKV({ transport });
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await kv.get("a")).toBe("ok");
    expect(passwords).toEqual(["token1", "token2"]);
  });
  it("recycles a connection older than the limit and signs a fresh token", async () => {
    let clock = 0;
    let n = 0;
    const first = client(() => "one");
    const second = client(() => "two");
    const { connect, passwords } = connecting([first, second]);
    const transport = new TcpTransport({
      endpoint: endpoint(async () => `token${++n}`),
      connect,
      maxAgeMs: 11 * 3600_000,
      now: () => clock,
    });
    const kv = new RedisKV({ transport });
    expect(await kv.get("a")).toBe("one");
    clock = 11 * 3600_000 - 1;
    expect(await kv.get("a")).toBe("one");
    expect(first.closed).toBe(0);
    clock = 11 * 3600_000;
    expect(await kv.get("a")).toBe("two");
    expect(first.closed).toBe(1);
    expect(passwords).toEqual(["token1", "token2"]);
    // The age restarts with the new connection.
    clock += 11 * 3600_000 - 1;
    expect(await kv.get("a")).toBe("two");
    expect(second.closed).toBe(0);
  });
  it("never recycles without a limit", async () => {
    let clock = 0;
    const only = client(() => "v");
    const transport = new TcpTransport({
      url: async () => "redis://h",
      connect: () => only,
      now: () => clock,
    });
    const kv = new RedisKV({ transport });
    await kv.get("a");
    clock = 1e12;
    await kv.get("a");
    expect(only.closed).toBe(0);
  });
  it("hands the cluster flag to the client factory and needs exactly one source", async () => {
    const targets: TcpTarget[] = [];
    const transport = new TcpTransport({
      url: async () => "redis://h",
      cluster: true,
      connect: (target) => {
        targets.push(target);
        return client(() => "v");
      },
    });
    await new RedisKV({ transport }).get("a");
    expect(targets[0]?.cluster).toBe(true);
    expect(
      () =>
        new TcpTransport({
          url: async () => "u",
          endpoint: endpoint(async () => ""),
        }),
    ).toThrow();
    expect(() => new TcpTransport({})).toThrow();
  });
});

describe("TCP create with IAM auth", () => {
  const config = {
    transport: "tcp" as const,
    host: "cache.example.test",
    auth: {
      kind: "aws-iam" as const,
      service: "elasticache" as const,
      cacheName: "c",
      user: "u",
      region: "eu-west-1",
      serverless: true,
    },
  };
  const make = (
    over: Record<string, unknown> = {},
    bindings: Record<string, unknown> = {},
    options: Parameters<typeof create>[1] = {},
  ) =>
    create(
      {
        config: { ...config, ...over } as never,
        bindings,
        dependencies: {},
      },
      options,
    );
  it("uses a cluster client over TLS with an 11 hour recycle and refreshes the token", async () => {
    const seen: TcpTarget[] = [];
    let signs = 0;
    const kv = make(
      {},
      {},
      {
        signToken: async (input) => {
          expect(input).toEqual({
            service: "elasticache",
            cacheName: "c",
            user: "u",
            region: "eu-west-1",
            serverless: true,
          });
          return `tok${++signs}`;
        },
        connect: (target) => {
          seen.push(target);
          return client(() => "v");
        },
      },
    );
    await kv.get("a");
    const target = seen[0] as TcpTarget & { endpoint: TcpEndpoint };
    expect(target.cluster).toBe(true);
    expect(target.endpoint).toMatchObject({
      host: "cache.example.test",
      port: 6379,
      tls: true,
    });
    const provider = target.endpoint.credentials as {
      credentials(): Promise<{ username: string; password: string }>;
    };
    expect(await provider.credentials()).toEqual({
      username: "u",
      password: "tok1",
    });
    await kv.close();
  });
  it("rejects a connection URL secret next to IAM auth", () => {
    expect(() =>
      make(
        {},
        { [REDIS_SECRET_BINDING]: "rediss://u:pw@h" },
        {
          signToken: async () => "t",
        },
      ),
    ).toThrow(/excludes a connection URL secret/);
  });
  it("needs an access-token getter for GCP, while AWS signs by default", () => {
    expect(() => make()).not.toThrow();
    expect(() => make({ auth: { kind: "gcp-iam" } }, {}, {})).toThrow(
      /accessToken/,
    );
    expect(() =>
      make({ auth: { kind: "gcp-iam" } }, { accessToken: async () => "x" }),
    ).not.toThrow();
  });
  it("reads the CA file lazily and passes the server name", async () => {
    const seen: TcpTarget[] = [];
    const kv = make(
      { tls: { caPath: "/ca.pem", servername: "real.name" } },
      {},
      {
        signToken: async () => "t",
        readFile: async (path) => `PEM:${path}`,
        connect: (target) => {
          seen.push(target);
          return client(() => "v");
        },
      },
    );
    await kv.get("a");
    expect(seen[0]?.endpoint).toMatchObject({
      ca: "PEM:/ca.pem",
      servername: "real.name",
    });
  });
});

describe("TCP transport: Memorystore with a gcp-iam token and a delivered CA", () => {
  const PEM = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
  const bindings = {
    [REDIS_HOST_BINDING]: "10.0.0.5",
    [REDIS_PORT_BINDING]: "6379",
    [REDIS_CA_BINDING]: PEM,
    accessToken: async () => "oauth-token",
  };
  async function connect(
    config: Record<string, unknown>,
    over: Record<string, unknown> = bindings,
    options: Parameters<typeof create>[1] = {},
  ) {
    const seen: TcpTarget[] = [];
    const kv = create(
      {
        config: {
          transport: "tcp",
          auth: { kind: "gcp-iam" },
          ...config,
        } as never,
        bindings: over,
        dependencies: {},
      },
      {
        ...options,
        connect: (target) => {
          seen.push(target);
          return client(() => "v");
        },
      },
    );
    await kv.get("a");
    await kv.close();
    return seen[0] as TcpTarget & { endpoint: TcpEndpoint };
  }
  it("reads the endpoint and the CA of a stack-created instance from the bindings", async () => {
    const target = await connect({
      endpointFrom: "bindings",
      tls: { caFrom: "bindings", servername: "ms.example.test" },
    });
    expect(target.cluster).toBe(true);
    expect(target.endpoint).toMatchObject({
      host: "10.0.0.5",
      port: 6379,
      tls: true,
      ca: PEM,
      servername: "ms.example.test",
    });
    const provider = target.endpoint.credentials;
    expect(provider).toHaveProperty("type", "streaming-credentials-provider");
    if (provider?.type !== "streaming-credentials-provider")
      throw new Error("expected a streaming provider");
    const [credentials, subscription] = await provider.subscribe({
      onNext() {},
      onError() {},
    });
    subscription.dispose();
    expect(credentials).toEqual({
      username: "default",
      password: "oauth-token",
    });
  });
  it("takes the CA of an existing instance as PEM text, or from a file", async () => {
    const inline = await connect({ host: "10.0.0.5", tls: { caPem: PEM } });
    expect(inline.endpoint).toMatchObject({ host: "10.0.0.5", ca: PEM });
    const file = await connect(
      { host: "10.0.0.5", tls: { caPath: "/ca.pem" } },
      bindings,
      { readFile: async (path) => `PEM:${path}` },
    );
    expect(file.endpoint.ca).toBe("PEM:/ca.pem");
  });
  it("names a missing CA binding", () => {
    const { [REDIS_CA_BINDING]: _ca, ...without } = bindings;
    expect(() =>
      create({
        config: {
          transport: "tcp",
          auth: { kind: "gcp-iam" },
          endpointFrom: "bindings",
          tls: { caFrom: "bindings" },
        } as never,
        bindings: without,
        dependencies: {},
      }),
    ).toThrow(new RegExp(`Missing Redis binding ${REDIS_CA_BINDING}`));
  });
});

describe("TCP transport: ElastiCache from the function's environment", () => {
  const environment = {
    AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "secret-example",
    AWS_SESSION_TOKEN: "session-example",
  };
  const bindings = {
    [REDIS_HOST_BINDING]: "kv-abc.serverless.use1.cache.amazonaws.com",
    [REDIS_PORT_BINDING]: "6379",
    [REDIS_CACHE_NAME_BINDING]: "stack-kv",
    [REDIS_USER_BINDING]: "stack-kv-iam",
  };
  const config = {
    transport: "tcp",
    endpointFrom: "bindings",
    auth: {
      kind: "aws-iam",
      service: "elasticache",
      region: "us-east-1",
      serverless: true,
    },
  };
  async function connect(
    over: {
      bindings?: Record<string, unknown>;
      environment?: Record<string, string | undefined>;
      auth?: Record<string, unknown>;
    } = {},
  ) {
    const seen: TcpTarget[] = [];
    const kv = create(
      {
        config: (over.auth ? { ...config, auth: over.auth } : config) as never,
        bindings: over.bindings ?? bindings,
        dependencies: {},
        environment: over.environment ?? environment,
      },
      {
        connect: (target) => {
          seen.push(target);
          return client(() => "v");
        },
      },
    );
    await kv.get("a");
    await kv.close();
    return seen[0] as TcpTarget & { endpoint: TcpEndpoint };
  }
  it("connects to the endpoint of the bindings and signs the token with the environment credentials", async () => {
    const target = await connect();
    expect(target.cluster).toBe(true);
    expect(target.endpoint).toMatchObject({
      host: "kv-abc.serverless.use1.cache.amazonaws.com",
      port: 6379,
      tls: true,
    });
    const provider = target.endpoint.credentials as {
      credentials(): Promise<{ username: string; password: string }>;
    };
    const { username, password } = await provider.credentials();
    expect(username).toBe("stack-kv-iam");
    // The token names the cache (not the endpoint), the user and the serverless resource type.
    expect(password).toMatch(
      /^stack-kv\/\?Action=connect&User=stack-kv-iam&ResourceType=ServerlessCache&X-Amz-Expires=900&/,
    );
    expect(password).toContain("X-Amz-Credential=AKIDEXAMPLE%2F");
    expect(password).toContain("us-east-1%2Felasticache%2Faws4_request");
    expect(password).toContain("X-Amz-Security-Token=session-example");
    expect(password).not.toContain("secret-example");
    expect(password).not.toContain("https://");
  });
  it("signs a MemoryDB token under the memorydb scope with no ResourceType", async () => {
    const target = await connect({
      bindings: {
        ...bindings,
        [REDIS_HOST_BINDING]:
          "clustercfg.stack-kv.abc.memorydb.us-east-1.amazonaws.com",
        [REDIS_CACHE_NAME_BINDING]: "stack-kv",
      },
      auth: { kind: "aws-iam", service: "memorydb", region: "us-east-1" },
    });
    expect(target.cluster).toBe(true);
    expect(target.endpoint).toMatchObject({
      host: "clustercfg.stack-kv.abc.memorydb.us-east-1.amazonaws.com",
      tls: true,
    });
    const provider = target.endpoint.credentials as {
      credentials(): Promise<{ username: string; password: string }>;
    };
    const { username, password } = await provider.credentials();
    expect(username).toBe("stack-kv-iam");
    expect(password).toMatch(
      /^stack-kv\/\?Action=connect&User=stack-kv-iam&X-Amz-Expires=900&/,
    );
    expect(password).not.toContain("ResourceType");
    expect(password).toContain("us-east-1%2Fmemorydb%2Faws4_request");
    expect(password).not.toContain("secret-example");
    expect(password).not.toContain("https://");
  });
  it("reads the environment credentials when it signs, so a rotated key reaches the next connection", async () => {
    const live: Record<string, string | undefined> = { ...environment };
    const target = await connect({ environment: live });
    const provider = target.endpoint.credentials as {
      credentials(): Promise<{ password: string }>;
    };
    expect((await provider.credentials()).password).toContain("AKIDEXAMPLE");
    live.AWS_ACCESS_KEY_ID = "AKIDROTATED";
    // A token is cached for a few minutes; a new connection signs again with the rotated key.
    const again = await connect({ environment: live });
    expect(
      (
        await (
          again.endpoint.credentials as {
            credentials(): Promise<{ password: string }>;
          }
        ).credentials()
      ).password,
    ).toContain("AKIDROTATED");
  });
  it("fails the connection when the function has no AWS credentials", async () => {
    const target = await connect({ environment: {} });
    const provider = target.endpoint.credentials as {
      credentials(): Promise<unknown>;
    };
    await expect(provider.credentials()).rejects.toThrow(
      /Invalid elasticache IAM signing parameters/,
    );
  });
  it("keeps the injected signer ahead of the default one", async () => {
    const seen: TcpTarget[] = [];
    const kv = create(
      { config: config as never, bindings, dependencies: {} },
      {
        signToken: async (input) => `injected:${input.cacheName}:${input.user}`,
        connect: (target) => {
          seen.push(target);
          return client(() => "v");
        },
      },
    );
    await kv.get("a");
    const provider = (seen[0] as TcpTarget & { endpoint: TcpEndpoint }).endpoint
      .credentials as { credentials(): Promise<{ password: string }> };
    expect((await provider.credentials()).password).toBe(
      "injected:stack-kv:stack-kv-iam",
    );
  });
  it("names the missing or invalid binding", () => {
    for (const name of Object.keys(bindings))
      expect(() =>
        create({
          config: config as never,
          bindings: { ...bindings, [name]: undefined },
          dependencies: {},
        }),
      ).toThrow(new RegExp(`Missing Redis binding ${name}`));
    expect(() =>
      create({
        config: config as never,
        bindings: { ...bindings, [REDIS_PORT_BINDING]: "99999" },
        dependencies: {},
      }),
    ).toThrow(/Invalid Redis binding/);
  });
});

describe("TCP transport auth failures", () => {
  it("maps a refused AUTH hidden in a reconnect error to access denied", async () => {
    const transport = new TcpTransport({
      url: async () => "redis://h",
      connect: () => {
        const fake = client(() => "v");
        fake.connect = async () => {
          throw new ReconnectStrategyError(
            new Error("Redis reconnect gave up"),
            new ErrorReply("WRONGPASS invalid username-password pair"),
          );
        };
        return fake;
      },
    });
    await expect(new RedisKV({ transport }).get("a")).rejects.toBeInstanceOf(
      KVAccessDeniedError,
    );
  });
  it("recovers the reply from the last error event when connect only says unavailable", async () => {
    const transport = new TcpTransport({
      url: async () => "redis://h",
      connect: () => {
        const fake = client(() => "v");
        let listener: ((error: Error) => void) | undefined;
        fake.on = (_event, callback) => {
          listener = callback;
        };
        fake.connect = async () => {
          listener?.(new Error("NOPERM no permissions"));
          throw new Error("All the root nodes are unavailable");
        };
        return fake;
      },
    });
    await expect(new RedisKV({ transport }).get("a")).rejects.toBeInstanceOf(
      KVAccessDeniedError,
    );
  });
  it("treats WRONGPASS after a successful AUTH as unavailable, not access denied", async () => {
    let fail = false;
    const transport = new TcpTransport({
      url: async () => "redis://h",
      connect: () =>
        client(() => {
          if (fail)
            throw new ErrorReply("WRONGPASS invalid username-password pair");
          return "v";
        }),
    });
    const kv = new RedisKV({ transport });
    expect(await kv.get("a")).toBe("v");
    fail = true;
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
  });
  it("treats a refused re-AUTH on a rebuilt connection as unavailable once authenticated before", async () => {
    let connects = 0;
    let clock = 0;
    const transport = new TcpTransport({
      url: async () => "redis://h",
      maxAgeMs: 1,
      now: () => clock++ * 10,
      connect: () => {
        const fake = client(() => "v");
        const attempt = ++connects;
        fake.connect = async () => {
          if (attempt > 1)
            throw new ReconnectStrategyError(
              new Error("Redis reconnect gave up"),
              new ErrorReply("WRONGPASS invalid username-password pair"),
            );
        };
        return fake;
      },
    });
    const kv = new RedisKV({ transport });
    expect(await kv.get("a")).toBe("v");
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
  });
  it("keeps NOPERM access denied even after a successful AUTH", async () => {
    let fail = false;
    const transport = new TcpTransport({
      url: async () => "redis://h",
      connect: () =>
        client(() => {
          if (fail) throw new ErrorReply("NOPERM no permissions");
          return "v";
        }),
    });
    const kv = new RedisKV({ transport });
    await kv.get("a");
    fail = true;
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVAccessDeniedError);
  });
});

describe("TCP transport: per-command timeout", () => {
  // The fake client rejects like node-redis does with `rejectInFlight`, once the limit it was given passes.
  const stalled = () =>
    client(() => {
      throw new TimeoutReadError(1);
    });
  it("hands every command a time limit that also covers a command already sent, 5000 ms by default", async () => {
    const options: unknown[] = [];
    const fake = client(() => "v");
    const sendCommand = fake.sendCommand.bind(fake);
    fake.sendCommand = (args, opts) => {
      options.push(opts);
      return sendCommand(args, opts);
    };
    const transport = new TcpTransport({
      url: async () => "redis://host",
      connect: () => fake,
    });
    await new RedisKV({ transport }).get("a");
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(5000);
    expect(options).toEqual([{ timeout: 5000, rejectInFlight: true }]);
  });
  it("takes the limit from requestTimeoutMs, through create() too", async () => {
    const options: unknown[] = [];
    const fake = client(() => "v");
    const sendCommand = fake.sendCommand.bind(fake);
    fake.sendCommand = (args, opts) => {
      options.push(opts);
      return sendCommand(args, opts);
    };
    const kv = create(
      {
        config: {
          transport: "tcp",
          secretDelivery: "value",
          requestTimeoutMs: 250,
        } as never,
        bindings: { [REDIS_SECRET_BINDING]: "redis://host" },
        dependencies: {},
      },
      { connect: () => fake },
    );
    await kv.get("a");
    expect(options).toEqual([{ timeout: 250, rejectInFlight: true }]);
  });
  it("reports a timed-out command as unavailable, drops the connection and never retries a write", async () => {
    const first = stalled();
    const second = client(() => "v");
    const clients = [first, second];
    const transport = new TcpTransport({
      url: async () => "redis://host",
      connect: () => clients.shift() as TcpClientLike,
    });
    const kv = new RedisKV({ transport });
    const error = await kv.increment("n", 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KVUnavailableError);
    // One INCR was sent, and the stalled connection is destroyed rather than reused.
    expect(first.sent).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(first.destroyed).toBe(1);
    expect(second.sent).toEqual([]);
    expect(await kv.get("a")).toBe("v");
    expect(second.sent).toEqual([["GET", "a"]]);
  });
  describe("against a server that stops answering", () => {
    let server: Server | undefined;
    afterEach(async () => {
      await new Promise((resolve) =>
        server ? server.close(resolve) : resolve(0),
      );
    });
    // Answers the node-redis handshake, then reads GET and EVAL (increment) without ever replying.
    const listen = async () => {
      const seen: string[] = [];
      server = createServer((socket) => {
        socket.on("error", () => {});
        socket.on("data", (data) => {
          for (const match of String(data).matchAll(
            /HELLO|CLIENT\r\n\$\d+\r\n(\w+)|\$4\r\nEVAL|\$3\r\nGET/g,
          )) {
            if (match[0] === "HELLO")
              socket.write("%1\r\n+server\r\n+redis\r\n");
            else if (match[0].startsWith("CLIENT"))
              socket.write(
                match[1] === "MAINT_NOTIFICATIONS" ? "-ERR no\r\n" : "+OK\r\n",
              );
            else seen.push(match[0].slice(-4).trim());
          }
        });
      });
      await new Promise<void>((resolve) =>
        (server as Server).listen(0, "127.0.0.1", resolve),
      );
      return {
        seen,
        url: `redis://127.0.0.1:${((server as Server).address() as { port: number }).port}`,
      };
    };
    it("rejects with the unavailable error after the limit, without retrying the write", async () => {
      const { url, seen } = await listen();
      const transport = new TcpTransport({
        url: async () => url,
        requestTimeoutMs: 100,
        connect: nodeRedisClient,
      });
      const kv = new RedisKV({ transport });
      const started = Date.now();
      await expect(kv.increment("n", 1)).rejects.toBeInstanceOf(
        KVUnavailableError,
      );
      expect(Date.now() - started).toBeLessThan(2000);
      expect(seen).toEqual(["EVAL"]);
      // The stalled connection was dropped: the next command reconnects, sends once, and times out alone.
      await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
      expect(seen).toEqual(["EVAL", "GET"]);
      await transport.close();
    }, 10000);
    it("bounds a handshake the server never answers, and reconnects on the next command", async () => {
      let accepted = 0;
      let closed = 0;
      // Reads (and drops) the handshake so the client's FIN arrives, but never answers it.
      server = createServer((socket) => {
        accepted++;
        socket.on("error", () => {});
        socket.on("close", () => closed++);
        socket.resume();
      });
      await new Promise<void>((resolve) =>
        (server as Server).listen(0, "127.0.0.1", resolve),
      );
      const url = `redis://127.0.0.1:${((server as Server).address() as { port: number }).port}`;
      const transport = new TcpTransport({
        url: async () => url,
        openTimeoutMs: 200,
        connect: nodeRedisClient,
      });
      const kv = new RedisKV({ transport });
      const started = Date.now();
      const error = await kv.get("a").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(KVUnavailableError);
      expect(String((error as Error).cause)).toMatch(/connect timed out/);
      expect(Date.now() - started).toBeLessThan(2000);
      await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
      expect(accepted).toBe(2);
      // Each timed-out connection was torn down, not left open on the server.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(closed).toBe(2);
      await transport.close();
    }, 10000);
  });
});

describe("TCP transport: open timeout", () => {
  it("is the socket's limit plus one command's by default", () => {
    expect(DEFAULT_OPEN_TIMEOUT_MS).toBe(5000 + DEFAULT_REQUEST_TIMEOUT_MS);
  });
  it("destroys a connection whose connect never settles, and every waiting command fails", async () => {
    const stuck = client(() => "v");
    stuck.connect = () => new Promise(() => {});
    const fresh = client(() => "v");
    const clients = [stuck, fresh];
    const transport = new TcpTransport({
      url: async () => "redis://host",
      openTimeoutMs: 20,
      connect: () => clients.shift() as TcpClientLike,
    });
    const kv = new RedisKV({ transport });
    const results = await Promise.allSettled([kv.get("a"), kv.get("b")]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(
        KVUnavailableError,
      );
    }
    expect(stuck.destroyed).toBe(1);
    expect(stuck.sent).toEqual([]);
    expect(await kv.get("a")).toBe("v");
    expect(fresh.sent).toEqual([["GET", "a"]]);
  });
  it("takes the limit from openTimeoutMs through create()", async () => {
    const stuck = client(() => "v");
    stuck.connect = () => new Promise(() => {});
    const kv = create(
      {
        config: {
          transport: "tcp",
          secretDelivery: "value",
          openTimeoutMs: 20,
        } as never,
        bindings: { [REDIS_SECRET_BINDING]: "redis://host" },
        dependencies: {},
      },
      { connect: () => stuck },
    );
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
    expect(stuck.destroyed).toBe(1);
  });
  it("keeps a refused AUTH access denied rather than a timeout", async () => {
    const transport = new TcpTransport({
      url: async () => "redis://host",
      openTimeoutMs: 1000,
      connect: () => {
        const fake = client(() => "v");
        fake.connect = async () => {
          throw new ErrorReply("WRONGPASS invalid username-password pair");
        };
        return fake;
      },
    });
    await expect(new RedisKV({ transport }).get("a")).rejects.toBeInstanceOf(
      KVAccessDeniedError,
    );
  });
});
