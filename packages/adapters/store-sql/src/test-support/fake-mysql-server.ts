import { createServer, type Server, type Socket } from "node:net";

/**
 * A minimal MySQL server for tests: the handshake (any credentials are accepted), `COM_QUERY`
 * (text protocol, one result set or an OK/ERR packet), ping, reset and quit. It answers what a
 * handler returns and records every statement, so a test can see exactly what a client sent and
 * how many connections it opened. It implements no SQL.
 */
export type FakeReply =
  | {
      kind: "ok";
      affectedRows?: number;
      insertId?: number;
      /** The OK packet's info text, such as `Rows matched: 1  Changed: 1  Warnings: 0`. */
      info?: string;
    }
  | { kind: "rows"; columns: string[]; rows: (string | null)[][] }
  | { kind: "error"; code: number; message: string };

export interface FakeMysql {
  readonly port: number;
  /** Every statement, in arrival order. */
  readonly statements: string[];
  /** Connections accepted so far, and connections currently open. */
  readonly accepted: () => number;
  readonly open: () => number;
  /** The user and database each client logged in with. */
  readonly logins: { user: string; database: string }[];
  close(): Promise<void>;
}

const lenenc = (value: number): Buffer =>
  value < 251
    ? Buffer.from([value])
    : Buffer.from([0xfc, value & 255, value >> 8]);
const lenencString = (value: string | null): Buffer =>
  value === null
    ? Buffer.from([0xfb])
    : Buffer.concat([lenenc(Buffer.byteLength(value)), Buffer.from(value)]);
const frame = (sequence: number, payload: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from([
      payload.length & 255,
      (payload.length >> 8) & 255,
      (payload.length >> 16) & 255,
      sequence & 255,
    ]),
    payload,
  ]);
const SERVER_STATUS = 2; // SERVER_STATUS_AUTOCOMMIT

function handshake(connectionId: number): Buffer {
  const id = Buffer.alloc(4);
  id.writeUInt32LE(connectionId);
  const capabilities = Buffer.alloc(4);
  // LONG_PASSWORD, FOUND_ROWS, LONG_FLAG, CONNECT_WITH_DB, PROTOCOL_41, TRANSACTIONS,
  // SECURE_CONNECTION, MULTI_STATEMENTS, MULTI_RESULTS, PLUGIN_AUTH, CONNECT_ATTRS,
  // PLUGIN_AUTH_LENENC_CLIENT_DATA
  capabilities.writeUInt32LE(
    0x1 |
      0x2 |
      0x4 |
      0x8 |
      0x200 |
      0x2000 |
      0x8000 |
      0x30000 |
      0x80000 |
      0x100000 |
      0x200000,
  );
  return Buffer.concat([
    Buffer.from([10]),
    Buffer.from("8.4.0-fake\0"),
    id,
    Buffer.from("abcdefgh\0"),
    capabilities.subarray(0, 2),
    Buffer.from([45, SERVER_STATUS, 0]),
    capabilities.subarray(2, 4),
    Buffer.from([21]),
    Buffer.alloc(10),
    Buffer.from("ijklmnopqrst\0"),
    Buffer.from("mysql_native_password\0"),
  ]);
}

function ok(reply: Extract<FakeReply, { kind: "ok" }>): Buffer {
  return Buffer.concat([
    Buffer.from([0]),
    lenenc(reply.affectedRows ?? 0),
    lenenc(reply.insertId ?? 0),
    Buffer.from([SERVER_STATUS, 0, 0, 0]),
    Buffer.from(reply.info ?? ""),
  ]);
}

const eof = (): Buffer => Buffer.from([0xfe, 0, 0, SERVER_STATUS, 0]);

function column(name: string): Buffer {
  return Buffer.concat([
    lenencString("def"),
    lenencString(""),
    lenencString(""),
    lenencString(""),
    lenencString(name),
    lenencString(name),
    Buffer.from([0x0c, 45, 0, 255, 255, 0, 0, 0xfd, 0, 0, 0, 0, 0]),
  ]);
}

/** Parse the login: `HandshakeResponse41` carries the user and, with CONNECT_WITH_DB, the schema. */
function login(payload: Buffer): { user: string; database: string } {
  const flags = payload.readUInt32LE(0);
  let at = 32;
  const user = payload.subarray(at, payload.indexOf(0, at)).toString();
  at += Buffer.byteLength(user) + 1;
  // PLUGIN_AUTH_LENENC_CLIENT_DATA: a length-encoded token, else a one-byte length.
  const tokenLength = payload[at] ?? 0;
  at += 1 + tokenLength;
  const database =
    flags & 0x8 ? payload.subarray(at, payload.indexOf(0, at)).toString() : "";
  return { user, database };
}

export async function startFakeMysql(
  handler: (statement: string) => FakeReply,
): Promise<FakeMysql> {
  const statements: string[] = [];
  const logins: { user: string; database: string }[] = [];
  const sockets = new Set<Socket>();
  let accepted = 0;
  const server: Server = createServer((socket) => {
    accepted++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    let authenticated = false;
    socket.write(frame(0, handshake(accepted)));
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk as Buffer]);
      while (buffered.length >= 4) {
        const length = buffered.readUIntLE(0, 3);
        if (buffered.length < 4 + length) return;
        const sequence = buffered[3] ?? 0;
        const payload = buffered.subarray(4, 4 + length);
        buffered = buffered.subarray(4 + length);
        if (!authenticated) {
          authenticated = true;
          logins.push(login(payload));
          socket.write(frame(sequence + 1, ok({ kind: "ok" })));
          continue;
        }
        const command = payload[0];
        if (command === 0x01) {
          socket.end();
          return;
        }
        if (command !== 0x03) {
          socket.write(frame(1, ok({ kind: "ok" })));
          continue;
        }
        const statement = payload.subarray(1).toString("utf8");
        statements.push(statement);
        const reply = handler(statement);
        let seq = 1;
        const send = (data: Buffer) => socket.write(frame(seq++, data));
        if (reply.kind === "ok") send(ok(reply));
        else if (reply.kind === "error") {
          const code = Buffer.alloc(2);
          code.writeUInt16LE(reply.code);
          send(
            Buffer.concat([
              Buffer.from([0xff]),
              code,
              Buffer.from("#HY000"),
              Buffer.from(reply.message),
            ]),
          );
        } else {
          send(lenenc(reply.columns.length));
          for (const name of reply.columns) send(column(name));
          send(eof());
          for (const row of reply.rows)
            send(Buffer.concat(row.map((value) => lenencString(value))));
          send(eof());
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return {
    port: address.port,
    statements,
    logins,
    accepted: () => accepted,
    open: () => sockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
