import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { MetadataTokenSource } from "@moriyoshi/errtraq-gcp-auth";
import { create, nodeRedisClient } from "@moriyoshi/errtraq-kv-redis/tcp";
import { createClient, createCluster } from "redis";

/**
 * The managed-KV probe of `.agents-docs/KV_MANAGED_RUN_PLAN.md`: run inside the network of a
 * stack-created ElastiCache, MemoryDB or Memorystore KV (a Lambda function, or a Cloud Run job),
 * with the same env bindings a role gets (`ERRTRAQ_KV_REDIS_HOST`, `_PORT`, `_CACHE_NAME`, `_USER`,
 * `_CA`) and the role's credentials. It goes through the real `kv-redis` adapter for the KV
 * semantics and through a raw node-redis connection (authenticated the same way) for the
 * per-command ACL checks. Every step prints PASS / FAIL / SKIP / INFO with a measured value;
 * tokens and private addresses never reach the output.
 */

/** The commands of the modules' access strings (`infra/modules/aws/{elasticache,memorydb}/main.tf`). */
export const ROLE_COMMANDS = {
  read: ["get"],
  write: ["get", "set", "eval", "incrby", "pexpire"],
  delete: ["del"],
};
export const HOUSEKEEPING = [
  "ping",
  "hello",
  "cluster|slots",
  "cluster|shards",
  "client|setinfo",
];
const CAPABILITIES = ["read", "write", "delete"];
const TARGETS = ["elasticache", "memorydb", "memorystore", "url"];
export const STEPS = [
  "connect",
  "handshake",
  "acl",
  "pexpire-nx",
  "counter",
  "semantics",
  "tls-by-ip",
  "wrong-user",
  "other-client-mode",
  "hold",
  "marker",
];
const BINDING_NAMES = [
  "ERRTRAQ_KV_REDIS_HOST",
  "ERRTRAQ_KV_REDIS_PORT",
  "ERRTRAQ_KV_REDIS_CACHE_NAME",
  "ERRTRAQ_KV_REDIS_USER",
  "ERRTRAQ_KV_REDIS_CA",
  "ERRTRAQ_KV_REDIS_SECRET",
];
const CLOUD_PLATFORM = "https://www.googleapis.com/auth/cloud-platform";

/**
 * The probe input (a Lambda event, or `KV_PROBE_CONFIG` of the job). `target` picks the auth:
 * `elasticache` and `memorydb` sign an IAM token with the function's credentials, `memorystore`
 * uses the metadata server's access token, `url` takes a `redis(s)://` URL from
 * `ERRTRAQ_KV_REDIS_SECRET` (the local lane). `capabilities` are the ones the user under test was
 * given (`roleUsers`; the shared user has all three); `user` overrides `ERRTRAQ_KV_REDIS_USER` to
 * probe a role user.
 */
export function parseConfig(input = {}) {
  const config = { ...input };
  if (!TARGETS.includes(config.target))
    throw new Error(`target must be one of ${TARGETS.join(", ")}`);
  const iam = config.target !== "url";
  if (
    (config.target === "elasticache" || config.target === "memorydb") &&
    !/^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$/.test(config.region ?? "")
  )
    throw new Error("region is required for an AWS target");
  const capabilities = config.capabilities ?? CAPABILITIES;
  if (
    !Array.isArray(capabilities) ||
    capabilities.some((c) => !CAPABILITIES.includes(c))
  )
    throw new Error(`capabilities must be a subset of ${CAPABILITIES}`);
  const steps = config.steps ?? STEPS;
  if (!Array.isArray(steps) || steps.some((s) => !STEPS.includes(s)))
    throw new Error(`steps must be a subset of ${STEPS.join(", ")}`);
  for (const name of ["holdMs", "holdIntervalMs"])
    if (
      config[name] !== undefined &&
      !(Number.isSafeInteger(config[name]) && config[name] > 0)
    )
      throw new Error(`${name} must be a positive integer`);
  for (const name of [
    "keyPrefix",
    "user",
    "cacheName",
    "wrongUser",
    "markerKey",
  ])
    if (config[name] !== undefined && typeof config[name] !== "string")
      throw new Error(`${name} must be a string`);
  return {
    target: config.target,
    region: config.region,
    keyPrefix: config.keyPrefix ?? "",
    capabilities: [...new Set(capabilities)],
    // Memorystore has no per-user ACL: every command is expected to pass.
    acl: config.acl ?? config.target !== "memorystore",
    cluster: config.cluster ?? iam,
    steps,
    ...(config.user ? { user: config.user } : {}),
    ...(config.cacheName ? { cacheName: config.cacheName } : {}),
    ...(config.wrongUser ? { wrongUser: config.wrongUser } : {}),
    ...(config.servername ? { servername: config.servername } : {}),
    ttlWaitMs: config.ttlWaitMs ?? 2500,
    ...(config.holdMs ? { holdMs: config.holdMs } : {}),
    holdIntervalMs: config.holdIntervalMs ?? 60000,
    ...(config.markerKey ? { markerKey: config.markerKey } : {}),
    markerDelete: config.markerDelete === true,
  };
}

/** The `kv-redis` runtime config a stack-created selection of this target delivers. */
export function kvConfig(config, overrides = {}) {
  const cluster = overrides.cluster ?? config.cluster;
  const base = {
    transport: "tcp",
    keyPrefix: config.keyPrefix,
    cluster,
  };
  switch (config.target) {
    case "elasticache":
    case "memorydb":
      return {
        ...base,
        endpointFrom: "bindings",
        auth: {
          kind: "aws-iam",
          service: config.target,
          region: config.region,
          ...(config.target === "elasticache" ? { serverless: true } : {}),
        },
      };
    case "memorystore":
      return {
        ...base,
        endpointFrom: "bindings",
        tls: {
          caFrom: "bindings",
          ...(config.servername ? { servername: config.servername } : {}),
        },
        auth: { kind: "gcp-iam" },
      };
    default:
      return { ...base, secretDelivery: "value" };
  }
}

/** The role's env bindings, with the probe's user and cache-name overrides applied. */
export function bindingsFrom(environment, config, overrides = {}) {
  const bindings = {};
  for (const name of BINDING_NAMES)
    if (environment[name] !== undefined) bindings[name] = environment[name];
  if (config.user) bindings.ERRTRAQ_KV_REDIS_USER = config.user;
  if (config.cacheName) bindings.ERRTRAQ_KV_REDIS_CACHE_NAME = config.cacheName;
  return { ...bindings, ...overrides };
}

/** The commands a user with these capabilities may run, as the module's access string allows. */
export function allowedCommands(capabilities) {
  return new Set([
    ...HOUSEKEEPING,
    ...capabilities.flatMap((capability) => ROLE_COMMANDS[capability]),
  ]);
}

/** Error text without tokens, signed URLs or IPv4 addresses. */
export function scrub(text) {
  return String(text)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>")
    .replace(/X-Amz-[A-Za-z-]+=[^&\s]+/g, "X-Amz-<redacted>")
    .replace(/\bya29\.[\w.-]+/g, "<token>")
    .replace(
      /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
      "<jwt>",
    )
    .slice(0, 300);
}
function describe(error) {
  if (!(error instanceof Error)) return scrub(error);
  const code = error.code ? `${error.code} ` : "";
  const cause =
    error.cause instanceof Error ? ` (cause: ${error.cause.message})` : "";
  return scrub(`${error.name}: ${code}${error.message}${cause}`);
}
const replyCode = (error) =>
  /^[A-Z]+/.exec(error instanceof Error ? error.message : String(error))?.[0];

/**
 * A raw node-redis connection for a target the adapter resolved (endpoint and credentials
 * provider, or URL): standalone, or a cluster client whose `send` takes an explicit routing key
 * (undefined sends to any node). Mirrors `nodeRedisClient` of `kv-redis/tcp`, without its
 * one-key-per-command rule, so keyless housekeeping commands can be sent.
 */
export function rawClient(target) {
  const socketBase = {
    connectTimeout: 5000,
    reconnectStrategy: (retries) =>
      retries >= 1 ? new Error("probe reconnect gave up") : 100,
  };
  const endpointSocket = (endpoint, root) => ({
    ...(root ? { host: endpoint.host, port: endpoint.port } : {}),
    tls: endpoint.tls,
    ...(endpoint.tls && root && endpoint.servername
      ? { servername: endpoint.servername }
      : {}),
    ...(endpoint.tls && endpoint.ca ? { ca: endpoint.ca } : {}),
  });
  const credentials = (endpoint) =>
    endpoint.credentials ? { credentialsProvider: endpoint.credentials } : {};
  if (!target.cluster) {
    const client =
      target.url !== undefined
        ? createClient({ url: target.url, socket: socketBase })
        : createClient({
            socket: { ...socketBase, ...endpointSocket(target.endpoint, true) },
            ...credentials(target.endpoint),
          });
    return {
      connect: () => client.connect(),
      send: (_key, args) => client.sendCommand(args),
      on: (event, listener) => client.on(event, listener),
      close: () => client.close(),
      destroy: () => client.destroy(),
    };
  }
  let cluster;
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
          },
        },
      ],
      defaults: {
        socket: { ...socketBase, tls },
        ...(parsed.username
          ? { username: decodeURIComponent(parsed.username) }
          : {}),
        ...(parsed.password
          ? { password: decodeURIComponent(parsed.password) }
          : {}),
      },
    });
  } else {
    cluster = createCluster({
      rootNodes: [
        { socket: { ...socketBase, ...endpointSocket(target.endpoint, true) } },
      ],
      defaults: {
        socket: { ...socketBase, ...endpointSocket(target.endpoint, false) },
        ...credentials(target.endpoint),
      },
    });
  }
  return {
    connect: () => cluster.connect(),
    send: (key, args) => cluster.sendCommand(key, false, args),
    on: (event, listener) => cluster.on(event, listener),
    close: () => cluster.close(),
    destroy: () => cluster.destroy(),
  };
}

/**
 * Runs the selected steps and returns `{ target, steps: [{ step, status, ms, detail }], failed }`.
 * `dependencies` replace the environment (`environment`), the AWS signer (`signToken`), the GCP
 * token (`accessToken`), node-redis (`connect`, `raw`), DNS (`resolve`) and time (`sleep`, `now`)
 * in tests.
 */
export async function runProbe(input, dependencies = {}) {
  const config = parseConfig(input);
  const environment = dependencies.environment ?? process.env;
  const sleep =
    dependencies.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = dependencies.now ?? (() => performance.now());
  const raw = dependencies.raw ?? rawClient;
  const resolveHost =
    dependencies.resolve ?? (async (host) => (await lookup(host)).address);
  let accessToken = dependencies.accessToken;
  if (!accessToken && config.target === "memorystore") {
    const tokens = new MetadataTokenSource({
      host: environment.GCE_METADATA_HOST,
    });
    accessToken = () => tokens.getAccessToken([CLOUD_PLATFORM]);
  }
  // Counted for the hold step: a fresh token on a live connection shows the runtime's refresh.
  let tokenFetches = 0;
  if (accessToken) {
    const fetchToken = accessToken;
    accessToken = () => {
      tokenFetches += 1;
      return fetchToken();
    };
  }
  const results = [];
  const record = (step, status, detail, ms) =>
    results.push({
      step,
      status,
      ...(ms === undefined ? {} : { ms: Math.round(ms) }),
      detail: scrub(detail),
    });
  const opened = [];
  /** An adapter instance; `target` is the TcpTarget it resolved, for the raw connection. */
  function adapter(overrides = {}, bindingOverrides = {}) {
    const handle = { target: undefined, kv: undefined };
    const connect = dependencies.connect;
    handle.kv = create(
      {
        config: kvConfig(config, overrides),
        bindings: bindingsFrom(environment, config, bindingOverrides),
        dependencies: {},
        environment,
      },
      {
        ...(dependencies.signToken
          ? { signToken: dependencies.signToken }
          : {}),
        ...(accessToken ? { accessToken } : {}),
        connect: (target) => {
          handle.target = target;
          return (connect ?? nodeRedisClient)(target);
        },
      },
    );
    opened.push(handle.kv);
    return handle;
  }
  const run = `kv-probe:${randomUUID()}:`;
  const enabled = (step) => config.steps.includes(step);
  const can = (capability) => config.capabilities.includes(capability);

  try {
    // connect: the adapter opens, authenticates and reads once (a missing binding fails here too).
    let main;
    let started = now();
    try {
      main = adapter();
      await main.kv.get(`${run}connect`);
      record(
        "connect",
        "PASS",
        `${config.target} via kv-redis, read ok`,
        now() - started,
      );
    } catch (error) {
      record("connect", "FAIL", describe(error), now() - started);
      return finish();
    }
    const target = main.target;

    // handshake: a raw connection of the configured client mode (the cluster client asks for the
    // topology on connect), which the per-command checks then use.
    let client;
    if (
      ["handshake", "acl", "pexpire-nx", "hold"].some((step) => enabled(step))
    ) {
      started = now();
      client = raw(target);
      let lastError;
      client.on("error", (error) => {
        lastError = error;
      });
      try {
        await client.connect();
        record(
          "handshake",
          "PASS",
          `${target.cluster ? "cluster" : "standalone"} client connected`,
          now() - started,
        );
      } catch (error) {
        record(
          "handshake",
          "FAIL",
          describe(lastError ?? error),
          now() - started,
        );
        client.destroy();
        client = undefined;
      }
    }
    const send = (key, args) => client.send(key, args);
    const prefixed = (name) => `${config.keyPrefix}${run}${name}`;

    if (enabled("acl")) {
      if (!client) record("acl", "SKIP", "no raw connection");
      else await aclStep(send, prefixed, config, record);
    }

    if (enabled("pexpire-nx")) {
      if (!client) record("pexpire-nx", "SKIP", "no raw connection");
      else if (!can("write")) record("pexpire-nx", "SKIP", "user has no write");
      else {
        const key = prefixed("nx");
        started = now();
        try {
          await send(key, ["SET", key, "v"]);
          const first = await send(key, ["PEXPIRE", key, "60000", "NX"]);
          const second = await send(key, ["PEXPIRE", key, "1000", "NX"]);
          const ok = Number(first) === 1 && Number(second) === 0;
          record(
            "pexpire-nx",
            ok ? "PASS" : "FAIL",
            `first ${first}, second ${second} (expected 1, 0)`,
            now() - started,
          );
        } catch (error) {
          record("pexpire-nx", "FAIL", describe(error), now() - started);
        }
      }
    }

    if (enabled("counter")) {
      if (!can("write")) record("counter", "SKIP", "user has no write");
      else {
        started = now();
        try {
          const ttlSec = config.ttlWaitMs / 1000 - 0.5;
          const a = await main.kv.increment(`${run}counter`, 2, { ttlSec });
          const b = await main.kv.increment(`${run}counter`, 3, { ttlSec: 60 });
          await sleep(config.ttlWaitMs);
          const after = await main.kv.get(`${run}counter`);
          const ok = a === 2 && b === 5 && after === null;
          record(
            "counter",
            ok ? "PASS" : "FAIL",
            `2 -> ${a}, 5 -> ${b}, after the first TTL ${after} (expected null: the TTL is set on creation only)`,
            now() - started,
          );
        } catch (error) {
          record("counter", "FAIL", describe(error), now() - started);
        }
      }
    }

    if (enabled("semantics")) {
      if (!can("write")) record("semantics", "SKIP", "user has no write");
      else await semanticsStep(main.kv, run, config, can, sleep, now, record);
    }

    if (enabled("tls-by-ip")) {
      const host = environment.ERRTRAQ_KV_REDIS_HOST;
      if (config.target === "url" || !host)
        record("tls-by-ip", "SKIP", "no managed host");
      else if (isIP(host))
        record(
          "tls-by-ip",
          "INFO",
          `the endpoint is an IP address; connect verified TLS ${config.servername ? "with servername" : "against the IP"}`,
        );
      else {
        started = now();
        try {
          const address = await resolveHost(host);
          const other = adapter({}, { ERRTRAQ_KV_REDIS_HOST: address });
          await other.kv.get(`${run}tls`);
          record(
            "tls-by-ip",
            "FAIL",
            "connected by IP without a name check",
            now() - started,
          );
        } catch (error) {
          const text = describe(error);
          const tlsRefusal =
            /ERR_TLS_CERT_ALTNAME_INVALID|altnames|Hostname\/IP does not match|certificate/i.test(
              `${text} ${error?.cause?.cause?.message ?? ""} ${error?.cause?.message ?? ""}`,
            );
          record(
            "tls-by-ip",
            tlsRefusal ? "PASS" : "INFO",
            tlsRefusal
              ? "refused by the certificate check"
              : `refused, but not clearly by TLS: ${text}`,
            now() - started,
          );
        }
      }
    }

    if (enabled("wrong-user")) {
      if (!config.wrongUser) record("wrong-user", "SKIP", "no wrongUser given");
      else {
        started = now();
        try {
          const other = adapter(
            {},
            { ERRTRAQ_KV_REDIS_USER: config.wrongUser },
          );
          await other.kv.get(`${run}wrong`);
          record(
            "wrong-user",
            "FAIL",
            "connected as a user the policy does not name",
            now() - started,
          );
        } catch (error) {
          const denied =
            error?.name === "KVAccessDeniedError" ||
            /WRONGPASS|NOAUTH|NOPERM/.test(String(error?.message));
          record(
            "wrong-user",
            denied ? "PASS" : "INFO",
            describe(error),
            now() - started,
          );
        }
      }
    }

    if (enabled("other-client-mode")) {
      started = now();
      const mode = config.cluster ? "standalone" : "cluster";
      try {
        const other = adapter({ cluster: !config.cluster });
        await other.kv.get(`${run}mode`);
        record(
          "other-client-mode",
          "INFO",
          `${mode} client works too`,
          now() - started,
        );
      } catch (error) {
        record(
          "other-client-mode",
          "INFO",
          `${mode} client fails: ${describe(error)}`,
          now() - started,
        );
      }
    }

    // hold: the raw connection stays open for `holdMs` (past the token lifetime) and reads every
    // `holdIntervalMs`. Its reconnect strategy gives up after one retry, so a server that drops the
    // connection at token expiry shows as a reconnect or a failed read.
    if (enabled("hold")) {
      if (!client) record("hold", "SKIP", "no raw connection");
      else if (!config.holdMs) record("hold", "SKIP", "no holdMs given");
      else {
        started = now();
        let reconnects = 0;
        for (const event of ["reconnecting", "node-reconnecting"])
          client.on(event, () => {
            reconnects += 1;
          });
        const fetchesBefore = tokenFetches;
        const key = prefixed("hold");
        let reads = 0;
        try {
          while (now() - started < config.holdMs) {
            await send(key, ["GET", key]);
            reads += 1;
            await sleep(config.holdIntervalMs);
          }
          await send(key, ["GET", key]);
          reads += 1;
          record(
            "hold",
            reconnects === 0 ? "PASS" : "INFO",
            `${reads} reads over ${Math.round((now() - started) / 60000)} min, ${reconnects} reconnects, ${tokenFetches - fetchesBefore} token fetches`,
            now() - started,
          );
        } catch (error) {
          record(
            "hold",
            "FAIL",
            `after ${reads} reads and ${Math.round((now() - started) / 60000)} min (${reconnects} reconnects): ${describe(error)}`,
            now() - started,
          );
        }
      }
    }

    // marker: a key without TTL that outlives the run, for a check across invocations (a failover
    // between them): the first run writes it, a later run finds it, `markerDelete` removes it.
    if (enabled("marker")) {
      if (!config.markerKey) record("marker", "SKIP", "no markerKey given");
      else if (!can("write")) record("marker", "SKIP", "user has no write");
      else {
        started = now();
        const key = `kv-probe-marker:${config.markerKey}`;
        try {
          const found = await main.kv.get(key);
          if (found === null) {
            if (config.markerDelete)
              record("marker", "FAIL", "absent", now() - started);
            else {
              await main.kv.put(key, new Date().toISOString());
              record("marker", "INFO", "absent; written now", now() - started);
            }
          } else {
            let removed = "";
            if (config.markerDelete) {
              if (!can("delete"))
                removed = "; not deleted (user has no delete)";
              else {
                await main.kv.delete(key);
                removed = "; deleted";
              }
            }
            record(
              "marker",
              "PASS",
              `found, written ${found}${removed}`,
              now() - started,
            );
          }
        } catch (error) {
          record("marker", "FAIL", describe(error), now() - started);
        }
      }
    }

    if (client && can("delete")) {
      for (const name of ["acl-set", "acl-incr", "nx"])
        await send(prefixed(name), ["DEL", prefixed(name)]).catch(() => {});
    }
    await client?.close().catch(() => client.destroy());
    return finish();
  } finally {
    for (const kv of opened) await kv.close().catch(() => {});
  }

  function finish() {
    const missing = STEPS.filter(
      (step) => enabled(step) && !results.some((r) => r.step === step),
    );
    for (const step of missing) record(step, "SKIP", "not reached");
    return {
      target: config.target,
      capabilities: config.capabilities,
      steps: results,
      failed: results.some((r) => r.status === "FAIL"),
    };
  }
}

/**
 * Each listed command once, then the commands no access string lists. A `NOPERM` reply means the
 * ACL refused it; any other reply (success, `MOVED`, a syntax or cluster-mode error) means the ACL
 * let it through, because the ACL is checked before the command runs or is redirected. An unknown
 * command (ElastiCache Serverless has no `KEYS`, KV run A) says nothing about the ACL: it is shown
 * as `unsupported` and never fails, and `EXISTS`, which every engine has, keeps one refusal certain.
 */
/** Commands no access string lists: refused wherever there is an ACL, allowed where there is none. */
const NEVER_LISTED = new Set([
  "exists",
  "keys",
  "config|get",
  "get-outside-prefix",
]);
async function aclStep(send, prefixed, config, record) {
  const allowed = allowedCommands(config.capabilities);
  const key = prefixed("acl-set");
  const counter = prefixed("acl-incr");
  const outside = `kv-probe-outside:${randomUUID()}`;
  const checks = [
    ["set", key, ["SET", key, "v", "PX", "60000"]],
    ["get", key, ["GET", key]],
    ["incrby", counter, ["INCRBY", counter, "1"]],
    ["pexpire", counter, ["PEXPIRE", counter, "60000"]],
    ["eval", key, ["EVAL", "return 1", "1", key]],
    ["del", key, ["DEL", key]],
    ["ping", undefined, ["PING"]],
    ["hello", undefined, ["HELLO", "2"]],
    ["cluster|slots", undefined, ["CLUSTER", "SLOTS"]],
    ["cluster|shards", undefined, ["CLUSTER", "SHARDS"]],
    [
      "client|setinfo",
      undefined,
      ["CLIENT", "SETINFO", "LIB-NAME", "errtraq-kv-probe"],
    ],
    // Never in an access string: expected NOPERM wherever there is an ACL.
    ["exists", key, ["EXISTS", key]],
    ["keys", undefined, ["KEYS", `${config.keyPrefix}${"kv-probe-none:"}*`]],
    ["config|get", undefined, ["CONFIG", "GET", "maxmemory-policy"]],
    ...(config.keyPrefix
      ? [["get-outside-prefix", outside, ["GET", outside]]]
      : []),
  ];
  const lines = [];
  let failed = false;
  let refusals = 0;
  for (const [name, routing, args] of checks) {
    let outcome;
    let detail = "ok";
    try {
      const reply = await send(routing, args);
      if (name === "config|get")
        detail = `reply ${scrub(JSON.stringify(reply))}`;
    } catch (error) {
      outcome =
        replyCode(error) === "NOPERM"
          ? "denied"
          : /unknown command/i.test(String(error?.message))
            ? "unsupported"
            : undefined;
      if (outcome !== "denied") detail = describe(error);
    }
    outcome ??= "allowed";
    const expected = NEVER_LISTED.has(name)
      ? config.acl
        ? "denied"
        : "allowed"
      : !config.acl || allowed.has(name)
        ? "allowed"
        : "denied";
    if (outcome === "unsupported") {
      lines.push(`${name}: unsupported by the engine (no ACL evidence)`);
      continue;
    }
    // Memorystore has no per-user ACL but refuses CONFIG itself with NOPERM (KV run C).
    if (!config.acl && name === "config|get" && outcome === "denied") {
      lines.push(`${name}: refused by the managed service (not a user ACL)`);
      continue;
    }
    if (outcome === "denied" && expected === "denied") refusals += 1;
    const pass = outcome === expected;
    if (!pass) failed = true;
    lines.push(
      `${name}: ${outcome}${pass ? "" : ` (expected ${expected})`}${detail === "ok" ? "" : ` [${detail}]`}`,
    );
  }
  if (config.acl && refusals === 0) {
    failed = true;
    lines.push("no command was refused (expected at least one NOPERM)");
  }
  record("acl", failed ? "FAIL" : "PASS", lines.join("; "));
}

/** The KV port's semantics on the real engine (a subset of `kvContract` that runs outside vitest). */
async function semanticsStep(kv, run, config, can, sleep, now, record) {
  const started = now();
  const problems = [];
  const expect = (label, actual, wanted) => {
    if (actual !== wanted)
      problems.push(
        `${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(wanted)})`,
      );
  };
  try {
    const ttl = config.ttlWaitMs / 1000 - 0.5;
    await kv.put(`${run}s1`, "v1", { ttlSec: 60 });
    expect("put/get", await kv.get(`${run}s1`), "v1");
    expect("missing", await kv.get(`${run}absent`), null);
    await kv.put(`${run}s2`, "v", { ttlSec: ttl });
    await kv.put(`${run}s3`, "v", { ttlSec: ttl });
    // A put without ttlSec clears the TTL; only test it when the key can be deleted afterwards.
    if (can("delete")) await kv.put(`${run}s3`, "kept");
    await kv.put(`${run}s4`, "not a number", { ttlSec: 60 });
    let invalid = "no error";
    try {
      await kv.increment(`${run}s4`, 1);
    } catch (error) {
      invalid = error?.name;
    }
    expect("increment on text", invalid, "InvalidCounterError");
    await sleep(config.ttlWaitMs);
    expect("expired", await kv.get(`${run}s2`), null);
    if (can("delete")) {
      expect("put without ttl keeps", await kv.get(`${run}s3`), "kept");
      await kv.delete(`${run}s1`);
      expect("delete", await kv.get(`${run}s1`), null);
      await kv.delete(`${run}absent`);
      for (const name of ["s3", "s4"]) await kv.delete(`${run}${name}`);
    }
    record(
      "semantics",
      problems.length ? "FAIL" : "PASS",
      problems.length
        ? problems.join("; ")
        : `put, get, expiry, ${can("delete") ? "ttl clearing, delete, " : ""}invalid counter`,
      now() - started,
    );
  } catch (error) {
    record("semantics", "FAIL", describe(error), now() - started);
  }
}

/** One line per step, for the logs. */
export function formatReport(report) {
  return report.steps.map(
    (s) =>
      `${s.status.padEnd(4)} ${s.step}${s.ms === undefined ? "" : ` ${s.ms}ms`}: ${s.detail}`,
  );
}
