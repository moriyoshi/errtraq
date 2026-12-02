import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  allowedCommands,
  bindingsFrom,
  formatReport,
  HOUSEKEEPING,
  kvConfig,
  parseConfig,
  ROLE_COMMANDS,
  runProbe,
  scrub,
} from "./probe.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** The command lists of a module's `main.tf`, as the probe must expect them. */
function moduleCommands(component) {
  const source = readFileSync(
    join(repo, "infra/modules/aws", component, "main.tf"),
    "utf8",
  );
  const block = /role_commands = \{([\s\S]*?)\n\s*\}/.exec(source)?.[1] ?? "";
  const roles = {};
  for (const [, name, list] of block.matchAll(/(\w+)\s*=\s*\[([^\]]*)\]/g))
    roles[name] = [...list.matchAll(/"\+([^"]+)"/g)].map((m) => m[1]);
  const housekeeping = /role_housekeeping\s*=\s*"([^"]*)"/
    .exec(source)?.[1]
    .split(" ")
    .map((c) => c.replace(/^\+/, ""));
  const shared =
    /\n\s*access_string\s*=\s*"on \$\{local\.key_pattern\} (?:resetchannels )?-@all ([^"]*)"/
      .exec(source)?.[1]
      .split(" ")
      .map((c) => c.replace(/^\+/, ""));
  return { roles, housekeeping, shared };
}

describe("kv probe expectations", () => {
  for (const component of ["elasticache", "memorydb"])
    it(`match the ${component} module's access strings`, () => {
      const { roles, housekeeping, shared } = moduleCommands(component);
      expect(roles).toEqual(ROLE_COMMANDS);
      expect(housekeeping).toEqual(HOUSEKEEPING);
      // The shared user holds every capability.
      expect(new Set(shared)).toEqual(
        allowedCommands(["read", "write", "delete"]),
      );
    });

  it("derives a role user's commands from its capabilities", () => {
    expect([...allowedCommands(["read"])].sort()).toEqual(
      [...HOUSEKEEPING, "get"].sort(),
    );
    expect(allowedCommands(["write"]).has("del")).toBe(false);
  });
});

describe("parseConfig", () => {
  it("defaults per target", () => {
    expect(parseConfig({ target: "memorystore" })).toMatchObject({
      acl: false,
      cluster: true,
      capabilities: ["read", "write", "delete"],
      keyPrefix: "",
    });
    expect(parseConfig({ target: "url" })).toMatchObject({
      acl: true,
      cluster: false,
    });
  });
  it("rejects a bad target, a missing AWS region and unknown capabilities", () => {
    expect(() => parseConfig({ target: "upstash" })).toThrow(/target/);
    expect(() => parseConfig({ target: "memorydb" })).toThrow(/region/);
    expect(() =>
      parseConfig({ target: "url", capabilities: ["admin"] }),
    ).toThrow(/capabilities/);
    expect(() => parseConfig({ target: "url", steps: ["flushall"] })).toThrow(
      /steps/,
    );
    expect(() => parseConfig({ target: "url", holdMs: -1 })).toThrow(/holdMs/);
  });
});

describe("kvConfig and bindings", () => {
  it("builds the config each stack selection delivers", () => {
    const aws = parseConfig({ target: "elasticache", region: "us-east-1" });
    expect(kvConfig(aws)).toMatchObject({
      endpointFrom: "bindings",
      cluster: true,
      auth: { kind: "aws-iam", service: "elasticache", serverless: true },
    });
    expect(
      kvConfig(parseConfig({ target: "memorydb", region: "us-east-1" })).auth,
    ).toEqual({ kind: "aws-iam", service: "memorydb", region: "us-east-1" });
    expect(
      kvConfig(parseConfig({ target: "memorystore", servername: "x" })),
    ).toMatchObject({
      tls: { caFrom: "bindings", servername: "x" },
      auth: { kind: "gcp-iam" },
    });
    expect(kvConfig(aws, { cluster: false }).cluster).toBe(false);
  });
  it("takes only the KV bindings and applies the user override", () => {
    const config = parseConfig({ target: "url", user: "s-kv-api" });
    expect(
      bindingsFrom(
        {
          ERRTRAQ_KV_REDIS_HOST: "h",
          ERRTRAQ_KV_REDIS_USER: "s-kv-iam",
          AWS_SECRET_ACCESS_KEY: "never",
        },
        config,
      ),
    ).toEqual({
      ERRTRAQ_KV_REDIS_HOST: "h",
      ERRTRAQ_KV_REDIS_USER: "s-kv-api",
    });
  });
});

describe("scrub", () => {
  it("removes addresses, signed parameters and tokens", () => {
    const text = scrub(
      "connect 10.0.1.23:6379 failed X-Amz-Signature=abc123&X-Amz-Credential=AKIA ya29.secret-token",
    );
    expect(text).not.toMatch(/10\.0\.1\.23|abc123|AKIA|secret-token/);
  });
});

/** A minimal in-memory server for GET / SET / DEL / PEXPIRE with an ACL, enough for the steps that do not run EVAL. */
function fakeServer({
  allowed,
  prefix = "",
  refuseAuth = () => false,
  unknown = new Set(),
}) {
  const data = new Map();
  const ttl = new Map();
  const reply = (message) => Object.assign(new Error(message));
  const execute = (args) => {
    const [rawName, ...rest] = args;
    let name = rawName.toLowerCase();
    if (name === "cluster" || name === "client" || name === "config")
      name = `${name}|${rest[0].toLowerCase()}`;
    if (unknown.has(name))
      throw reply(
        `ERR unknown command '${rawName.toLowerCase()}', with args beginning with: `,
      );
    if (!allowed.has(name))
      throw reply(
        `NOPERM User has no permissions to run the '${name}' command`,
      );
    const keyed = ["get", "set", "del", "pexpire", "incrby"].includes(name);
    if (keyed && !rest[0].startsWith(prefix))
      throw reply("NOPERM No permissions to access a key");
    switch (name) {
      case "get":
        return data.get(rest[0]) ?? null;
      case "set":
        data.set(rest[0], rest[1]);
        ttl.delete(rest[0]);
        return "OK";
      case "del":
        return data.delete(rest[0]) ? 1 : 0;
      case "pexpire": {
        if (!data.has(rest[0])) return 0;
        if (rest[2] === "NX" && ttl.has(rest[0])) return 0;
        ttl.set(rest[0], Number(rest[1]));
        return 1;
      }
      default:
        return "OK";
    }
  };
  const client = (target) => ({
    connect: async () => {
      if (refuseAuth(target))
        throw reply("WRONGPASS invalid username-password pair");
    },
    sendCommand: async (args) => execute(args),
    send: async (_key, args) => execute(args),
    on: () => {},
    close: async () => {},
    destroy: () => {},
  });
  return { client, data };
}

describe("runProbe (fake server)", () => {
  const env = { ERRTRAQ_KV_REDIS_SECRET: "redis://u:p@127.0.0.1:6379" };
  const steps = ["connect", "handshake", "acl", "pexpire-nx"];

  it("passes a shared user whose ACL is the module's", async () => {
    const allowed = allowedCommands(["read", "write", "delete"]);
    const server = fakeServer({ allowed, prefix: "p:" });
    const report = await runProbe(
      { target: "url", keyPrefix: "p:", steps },
      { environment: env, connect: server.client, raw: server.client },
    );
    expect(report.failed).toBe(false);
    expect(report.steps.map((s) => [s.step, s.status])).toEqual([
      ["connect", "PASS"],
      ["handshake", "PASS"],
      ["acl", "PASS"],
      ["pexpire-nx", "PASS"],
    ]);
    // Cleanup: no probe key is left behind.
    expect(server.data.size).toBe(0);
  });

  it("fails the ACL step when a read-only user may write", async () => {
    const server = fakeServer({
      allowed: allowedCommands(["read", "write"]),
    });
    const report = await runProbe(
      { target: "url", keyPrefix: "p:", capabilities: ["read"], steps },
      { environment: env, connect: server.client, raw: server.client },
    );
    const acl = report.steps.find((s) => s.step === "acl");
    expect(acl.status).toBe("FAIL");
    expect(acl.detail).toMatch(/set: allowed \(expected denied\)/);
    expect(report.steps.find((s) => s.step === "pexpire-nx").status).toBe(
      "SKIP",
    );
  });

  it("shows a command the engine lacks as unsupported, without failing", async () => {
    // ElastiCache Serverless answers KEYS with "ERR unknown command" (KV run A); EXISTS is refused.
    const server = fakeServer({
      allowed: allowedCommands(["read", "write", "delete"]),
      unknown: new Set(["keys"]),
    });
    const report = await runProbe(
      { target: "url", steps: ["connect", "acl"] },
      { environment: env, connect: server.client, raw: server.client },
    );
    const acl = report.steps.find((s) => s.step === "acl");
    expect(acl.status).toBe("PASS");
    expect(acl.detail).toMatch(/exists: denied/);
    expect(acl.detail).toMatch(/keys: unsupported by the engine/);

    // With every never-listed command unknown or let through, nothing proves the ACL works.
    const open = fakeServer({
      allowed: new Set([
        ...allowedCommands(["read", "write", "delete"]),
        "exists",
        "config|get",
      ]),
      unknown: new Set(["keys"]),
    });
    const failed = await runProbe(
      { target: "url", steps: ["connect", "acl"] },
      { environment: env, connect: open.client, raw: open.client },
    );
    const openAcl = failed.steps.find((s) => s.step === "acl");
    expect(openAcl.status).toBe("FAIL");
    expect(openAcl.detail).toMatch(/exists: allowed \(expected denied\)/);
  });

  it("expects no refusal without an ACL (Memorystore)", async () => {
    const server = fakeServer({
      allowed: new Set([
        ...allowedCommands(["read", "write", "delete"]),
        "exists",
        "keys",
        "config|get",
      ]),
    });
    const report = await runProbe(
      { target: "url", acl: false, steps: ["connect", "acl"] },
      { environment: env, connect: server.client, raw: server.client },
    );
    expect(report.steps.find((s) => s.step === "acl").status).toBe("PASS");
  });

  it("accepts Memorystore refusing CONFIG GET as a service restriction", async () => {
    // KV run C: IAM_AUTH instances answer CONFIG GET with NOPERM although there is no user ACL.
    const server = fakeServer({
      allowed: new Set([
        ...allowedCommands(["read", "write", "delete"]),
        "exists",
        "keys",
      ]),
    });
    const report = await runProbe(
      { target: "url", acl: false, steps: ["connect", "acl"] },
      { environment: env, connect: server.client, raw: server.client },
    );
    const acl = report.steps.find((s) => s.step === "acl");
    expect(acl.status).toBe("PASS");
    expect(acl.detail).toMatch(/config\|get: refused by the managed service/);

    // Any other refusal without an ACL is still a failure.
    const strict = fakeServer({
      allowed: new Set([
        ...allowedCommands(["read", "write", "delete"]),
        "keys",
        "config|get",
      ]),
    });
    const failed = await runProbe(
      { target: "url", acl: false, steps: ["connect", "acl"] },
      { environment: env, connect: strict.client, raw: strict.client },
    );
    expect(failed.steps.find((s) => s.step === "acl").status).toBe("FAIL");
  });

  it("stops after a failed connect and marks the rest not reached", async () => {
    const server = fakeServer({
      allowed: allowedCommands(["read"]),
      refuseAuth: () => true,
    });
    const report = await runProbe(
      { target: "url", steps },
      { environment: env, connect: server.client, raw: server.client },
    );
    expect(report.failed).toBe(true);
    expect(report.steps[0]).toMatchObject({ step: "connect", status: "FAIL" });
    expect(report.steps.slice(1).every((s) => s.status === "SKIP")).toBe(true);
    expect(formatReport(report)[0]).toMatch(/^FAIL connect/);
  });

  it("holds the raw connection and reads until holdMs has passed", async () => {
    const server = fakeServer({
      allowed: allowedCommands(["read", "write", "delete"]),
    });
    let clock = 0;
    const timing = {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    };
    const report = await runProbe(
      { target: "url", holdMs: 180000, steps: ["connect", "hold"] },
      {
        environment: env,
        connect: server.client,
        raw: server.client,
        ...timing,
      },
    );
    const hold = report.steps.find((s) => s.step === "hold");
    expect(hold.status).toBe("PASS");
    expect(hold.detail).toMatch(/^4 reads over 3 min, 0 reconnects/);

    // A read that fails mid-hold (the server dropped the connection) fails the step.
    let reads = 0;
    const dropping = (target) => {
      const client = server.client(target);
      return {
        ...client,
        send: async (key, args) => {
          if (args[0] === "GET" && ++reads === 3)
            throw new Error("Socket closed unexpectedly");
          return client.send(key, args);
        },
      };
    };
    clock = 0;
    const failed = await runProbe(
      { target: "url", holdMs: 180000, steps: ["connect", "hold"] },
      { environment: env, connect: server.client, raw: dropping, ...timing },
    );
    expect(failed.steps.find((s) => s.step === "hold")).toMatchObject({
      status: "FAIL",
      detail: expect.stringMatching(/^after 2 reads/),
    });
  });

  it("fails connect, not the run, when a binding is missing", async () => {
    const report = await runProbe(
      { target: "memorystore", steps: ["connect", "acl"] },
      { environment: {}, accessToken: async () => "t" },
    );
    expect(report.steps[0]).toMatchObject({
      step: "connect",
      status: "FAIL",
      detail: expect.stringMatching(/ERRTRAQ_KV_REDIS_/),
    });
  });

  it("writes a marker, finds it in a later run and deletes it", async () => {
    const server = fakeServer({
      allowed: allowedCommands(["read", "write", "delete"]),
    });
    // The adapter's put / get / delete through the fake server's GET, SET and DEL.
    const marker = (extra) =>
      runProbe(
        {
          target: "url",
          markerKey: "b9",
          steps: ["connect", "marker"],
          ...extra,
        },
        { environment: env, connect: server.client, raw: server.client },
      ).then((report) => report.steps.find((s) => s.step === "marker"));
    expect(await marker()).toMatchObject({
      status: "INFO",
      detail: "absent; written now",
    });
    expect(await marker()).toMatchObject({
      status: "PASS",
      detail: expect.stringMatching(/^found, written \d{4}-/),
    });
    expect(await marker({ markerDelete: true })).toMatchObject({
      status: "PASS",
      detail: expect.stringMatching(/; deleted$/),
    });
    expect((await marker({ markerDelete: true })).status).toBe("FAIL");
    expect(server.data.size).toBe(0);
  });

  it("skips hold without holdMs", async () => {
    const server = fakeServer({ allowed: allowedCommands(["read"]) });
    const report = await runProbe(
      { target: "url", capabilities: ["read"], steps: ["connect", "hold"] },
      { environment: env, connect: server.client, raw: server.client },
    );
    expect(report.steps.find((s) => s.step === "hold").status).toBe("SKIP");
  });

  it("passes wrong-user when the other user is refused", async () => {
    const server = fakeServer({
      allowed: allowedCommands(["read", "write", "delete"]),
    });
    let calls = 0;
    const connect = (target) => {
      calls += 1;
      return calls === 1
        ? server.client(target)
        : fakeServer({ allowed: new Set(), refuseAuth: () => true }).client(
            target,
          );
    };
    const report = await runProbe(
      { target: "url", wrongUser: "other", steps: ["connect", "wrong-user"] },
      { environment: env, connect, raw: server.client },
    );
    expect(report.steps.find((s) => s.step === "wrong-user").status).toBe(
      "PASS",
    );
  });
});
