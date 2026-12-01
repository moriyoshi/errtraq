import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowedCommands, runProbe } from "./probe.mjs";

// Opt-in: `pnpm test:redis` starts Valkey and sets ERRTRAQ_TEST_REDIS_ACL (standalone) and
// ERRTRAQ_TEST_REDIS_CLUSTER (cluster mode) to `host:port:user:password` of an admin ACL user.
// The probe then runs against users whose access strings are exactly the modules' (the shared
// user and per-role users), which checks the ACL syntax and the node-redis handshake on Valkey.
const servers = [
  ["standalone", process.env.ERRTRAQ_TEST_REDIS_ACL, false],
  ["cluster", process.env.ERRTRAQ_TEST_REDIS_CLUSTER, true],
].filter(([, value]) => value);
const PREFIX = "kvp:";
const PASSWORD = "probe-secret";
const USERS = {
  "kvp-shared": ["read", "write", "delete"],
  "kvp-api": ["read"],
  "kvp-ingest": ["read", "write"],
};
/** The module's access string for a capability set, with a password instead of IAM. */
const accessString = (capabilities) => [
  "on",
  `>${PASSWORD}`,
  `~${PREFIX}*`,
  "-@all",
  ...[...allowedCommands(capabilities)].map((command) => `+${command}`),
];

describe.skipIf(servers.length === 0)("kv probe on Valkey", () => {
  const admins = [];
  beforeAll(async () => {
    for (const [, value] of servers) {
      const [host, port, user, password] = value.split(":");
      const admin = createClient({
        socket: { host, port: Number(port) },
        username: user,
        password,
      });
      await admin.connect();
      for (const [name, capabilities] of Object.entries(USERS))
        await admin.sendCommand([
          "ACL",
          "SETUSER",
          name,
          "reset",
          ...accessString(capabilities),
        ]);
      admins.push(admin);
    }
  });
  afterAll(async () => {
    for (const admin of admins) await admin.close();
  });

  for (const [mode, value, cluster] of servers) {
    const [host, port] = (value ?? "").split(":");
    const env = (user) => ({
      ERRTRAQ_KV_REDIS_SECRET: `redis://${user}:${PASSWORD}@${host}:${port}`,
    });
    const statuses = (report) =>
      Object.fromEntries(report.steps.map((s) => [s.step, s.status]));

    it(`passes every step for the shared user (${mode})`, async () => {
      const report = await runProbe(
        {
          target: "url",
          keyPrefix: PREFIX,
          cluster,
          ttlWaitMs: 1200,
          wrongUser: "kvp-api",
          steps: [
            "connect",
            "handshake",
            "acl",
            "pexpire-nx",
            "counter",
            "semantics",
          ],
        },
        { environment: env("kvp-shared") },
      );
      expect(report.steps.filter((s) => s.status !== "PASS")).toEqual([]);
    }, 30000);

    it(`limits a read-only role user to GET and the handshake (${mode})`, async () => {
      const report = await runProbe(
        {
          target: "url",
          keyPrefix: PREFIX,
          cluster,
          capabilities: ["read"],
          steps: ["connect", "handshake", "acl", "counter"],
        },
        { environment: env("kvp-api") },
      );
      expect(statuses(report)).toEqual({
        connect: "PASS",
        handshake: "PASS",
        acl: "PASS",
        counter: "SKIP",
      });
    }, 30000);

    it(`runs the counter script with a write user that cannot delete (${mode})`, async () => {
      const report = await runProbe(
        {
          target: "url",
          keyPrefix: PREFIX,
          cluster,
          capabilities: ["read", "write"],
          ttlWaitMs: 1200,
          steps: ["connect", "acl", "pexpire-nx", "counter", "semantics"],
        },
        { environment: env("kvp-ingest") },
      );
      expect(report.steps.filter((s) => s.status !== "PASS")).toEqual([]);
    }, 30000);

    it(`reports a wrong expectation as FAIL (${mode})`, async () => {
      // The read-only user probed as if it could write: SET is refused, so the ACL step fails.
      const report = await runProbe(
        {
          target: "url",
          keyPrefix: PREFIX,
          cluster,
          capabilities: ["read", "write"],
          steps: ["connect", "acl"],
        },
        { environment: env("kvp-api") },
      );
      const acl = report.steps.find((s) => s.step === "acl");
      expect(acl.status).toBe("FAIL");
      expect(acl.detail).toMatch(/set: denied \(expected allowed\)/);
    }, 30000);
  }
});
