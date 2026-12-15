import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const created = vi.hoisted(() => ({
  clients: [] as unknown[],
  clusters: [] as unknown[],
}));
vi.mock("redis", async (importOriginal) => {
  const original = await importOriginal<typeof import("redis")>();
  return {
    ...original,
    createClient: (options: unknown) => {
      created.clients.push(options);
      return {};
    },
    createCluster: (options: unknown) => {
      created.clusters.push(options);
      return {};
    },
  };
});

import { REDIS_SECRET_BINDING } from "./stack.js";
import { create } from "./tcp.js";

const root = join(import.meta.dirname, "../../../../.agents-workspace/tmp");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "kv-redis-tls-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

// Opening is deferred to the first command; a stub client fails it, which is all this needs.
const open = async (
  config: Record<string, unknown>,
  url = "rediss://host:6380",
) => {
  const kv = create({
    config: {
      transport: "tcp",
      secretDelivery: "value",
      ...config,
    } as never,
    bindings: { [REDIS_SECRET_BINDING]: url },
    dependencies: {},
  });
  await kv.get("a").catch((error) => error);
  return kv;
};
const socketOf = (options: unknown) =>
  (options as { socket: Record<string, unknown> }).socket;

describe("kv-redis TLS files on the URL form", () => {
  beforeEach(() => {
    created.clients.length = 0;
    created.clusters.length = 0;
  });
  it("passes the CA, certificate and key contents to the socket, read at connect time", async () => {
    const caPath = file("ca.pem", "CA1");
    const certPath = file("cert.pem", "CERT1");
    const keyPath = file("key.pem", "KEY1");
    const kv = await open({ tls: { caPath, certPath, keyPath } });
    expect(socketOf(created.clients[0])).toMatchObject({
      ca: "CA1",
      cert: "CERT1",
      key: "KEY1",
    });
    expect(socketOf(created.clients[0])).not.toHaveProperty(
      "rejectUnauthorized",
    );
    // A rotated Secret is picked up on the next connection.
    writeFileSync(certPath, "CERT2");
    await kv.close();
    await kv.get("a").catch(() => {});
    expect(socketOf(created.clients[1])).toMatchObject({ cert: "CERT2" });
    await kv.close();
  });
  it("takes the CA as PEM text and puts the material on a cluster's nodes", async () => {
    await open({
      cluster: true,
      tls: {
        caPem: "CAPEM",
        certPath: file("c.pem", "C"),
        keyPath: file("k.pem", "K"),
      },
    });
    const cluster = created.clusters[0] as {
      rootNodes: { socket: Record<string, unknown> }[];
      defaults: { socket: Record<string, unknown> };
    };
    for (const socket of [
      cluster.rootNodes[0]?.socket,
      cluster.defaults.socket,
    ])
      expect(socket).toMatchObject({
        tls: true,
        ca: "CAPEM",
        cert: "C",
        key: "K",
      });
  });
  it("adds nothing without tls", async () => {
    await open({});
    const socket = socketOf(created.clients[0]);
    for (const key of ["ca", "cert", "key"])
      expect(socket).not.toHaveProperty(key);
  });
  it("refuses tls files with a plaintext redis:// URL", async () => {
    const kv = create({
      config: {
        transport: "tcp",
        secretDelivery: "value",
        tls: { caPem: "CA" },
      } as never,
      bindings: { [REDIS_SECRET_BINDING]: "redis://host" },
      dependencies: {},
    });
    const error = await kv.get("a").catch((reason) => reason);
    expect(((error as Error).cause as Error).cause).toEqual(
      expect.objectContaining({ message: expect.stringMatching(/rediss/) }),
    );
    expect(created.clients).toHaveLength(0);
  });
});
