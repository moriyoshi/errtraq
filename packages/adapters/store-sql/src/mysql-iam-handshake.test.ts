import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mysqlPromise from "mysql2/promise";
import { afterEach, describe, expect, it } from "vitest";
import { cloudSqlMysqlIamPoolConfig } from "./mysql-cloudsql.js";
import { mysqlPoolConfig } from "./mysql-dialect.js";

/**
 * A minimal MySQL server that offers a default plugin, switches the client to
 * `mysql_clear_password` and records what the client sent. It proves what the driver does with
 * the IAM plugin options: the token and a NUL go out as the clear-password answer, and when no
 * token can be minted nothing is sent.
 */
function packet(sequence: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequence;
  return Buffer.concat([header, payload]);
}
function greeting(defaultPlugin: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from("8.4.0-fake\0"),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from("abcdefgh"),
    Buffer.from([0]),
    // lower capability flags: LONG_PASSWORD, LONG_FLAG, CONNECT_WITH_DB, PROTOCOL_41,
    // TRANSACTIONS, SECURE_CONNECTION
    Buffer.from([0x0d, 0xa2]),
    Buffer.from([0xff]),
    Buffer.from([0x02, 0x00]),
    // upper capability flags: PLUGIN_AUTH
    Buffer.from([0x08, 0x00]),
    Buffer.from([21]),
    Buffer.alloc(10),
    Buffer.from("ijklmnopqrst\0"),
    Buffer.from(`${defaultPlugin}\0`),
  ]);
}
const OK = Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);

async function fakeServer(path: string, defaultPlugin: string) {
  const seen = { switched: false, answers: [] as Buffer[], responses: 0 };
  const server = net.createServer((socket) => {
    let step = 0;
    socket.on("data", (chunk: Buffer) => {
      const payload = chunk.subarray(4);
      if (step === 0) {
        // The handshake response. Anything that is not the clear-password answer is recorded.
        seen.responses++;
        step = 1;
        seen.switched = true;
        socket.write(
          packet(
            2,
            Buffer.concat([
              Buffer.from([0xfe]),
              Buffer.from("mysql_clear_password\0"),
            ]),
          ),
        );
      } else if (step === 1) {
        seen.answers.push(Buffer.from(payload));
        step = 2;
        socket.write(packet(4, OK));
      }
    });
    socket.on("error", () => undefined);
    socket.write(packet(0, greeting(defaultPlugin)));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { seen, close: () => server.close() };
}

describe("IAM login through the mysql2 driver", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });
  async function setup(defaultPlugin: string) {
    const dir = await mkdtemp(join(tmpdir(), "errtraq-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const config = (accessToken: () => Promise<string>) =>
      cloudSqlMysqlIamPoolConfig({
        instanceConnectionName: "p:r:i",
        database: "db",
        user: "errtraq-api",
        accessToken,
        connection: { kind: "unix-socket", socketDir: dir },
      });
    const server = await fakeServer(`${dir}/p:r:i`, defaultPlugin);
    cleanup.push(() => server.close());
    return { config, server };
  }

  for (const plugin of ["caching_sha2_password", "mysql_clear_password"])
    it(`sends the access token and a NUL when the server offers ${plugin}`, async () => {
      const { config, server } = await setup(plugin);
      const connection = await mysqlPromise.createConnection(
        config(async () => "ya29.token"),
      );
      cleanup.push(() => connection.destroy());
      expect(server.seen.answers).toEqual([Buffer.from("ya29.token\0")]);
    });

  it("does the same through the pool settings the store uses", async () => {
    const { config, server } = await setup("caching_sha2_password");
    const pool = mysqlPromise.createPool(
      mysqlPoolConfig(config(async () => "ya29.pooled")),
    );
    cleanup.push(() => pool.end());
    const connection = await pool.getConnection();
    connection.release();
    expect(server.seen.answers).toEqual([Buffer.from("ya29.pooled\0")]);
  });

  it("never reaches the server when no token can be minted", async () => {
    const { config, server } = await setup("caching_sha2_password");
    const error = await mysqlPromise
      .createConnection(
        config(async () => {
          throw new Error("metadata server unreachable");
        }),
      )
      .then(
        (c) => {
          c.destroy();
          return undefined;
        },
        (e: unknown) => e,
      );
    expect((error as Error | undefined)?.message).toBe(
      "Unable to obtain a Cloud SQL login token",
    );
    expect(server.seen.answers).toEqual([]);
  });
});
