import type { CreateContext } from "@moriyoshi/errtraq-core";
import {
  Kysely,
  MysqlDialect,
  type MysqlPool,
  type MysqlPoolConnection,
} from "kysely";
import mysql from "mysql2";
import { mysqlStoreDialect, mysqlWireOptions } from "./mysql-dialect.js";
import { MYSQL_HYPERDRIVE_BINDING } from "./mysql-stack.js";
import { assertSchemaCurrent, type SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

export { infra, manifest } from "./mysql-stack.js";

/**
 * MySQL through a Cloudflare Hyperdrive binding, from a Worker (`nodejs_compat`, `mysql2` 3.13 or
 * later with `disableEval`; https://developers.cloudflare.com/hyperdrive/examples/connect-to-mysql/mysql-drivers-and-libraries/mysql2/).
 *
 * Hyperdrive pools in transaction mode, which fixes three things in this runtime:
 *
 * - A Worker may not reuse a socket opened for another request, and the binding's address is
 *   per request, so there is no pool: a connection is opened from the binding's fields when a
 *   statement or transaction starts and closed when it ends (cheap: Hyperdrive keeps the origin
 *   connections).
 * - Session state does not survive from one statement to the next, so none is relied on. The
 *   server-wide settings the other MySQL modes set per session (isolation level, strict
 *   `sql_mode`, lock wait and statement bounds) are not set. Correctness never needed them: every
 *   record or update transaction takes its row lock first (`dialect.lock`) and conditional
 *   writes carry the compare-and-set, keys are bounded by the shared identifier limits before
 *   they reach the database, and a deadlock victim is already retried. The cost is only that
 *   MySQL's default REPEATABLE READ takes gap locks, so two writers may deadlock where READ
 *   COMMITTED would not (the retry resolves it).
 * - The matched-row count of an UPDATE comes from the server's `Rows matched: n` message, not
 *   from `CLIENT_FOUND_ROWS`, a handshake flag that a proxy may not forward. An UPDATE without
 *   that message fails loudly rather than reporting changed rows as matched rows.
 *
 * It also cannot migrate (the migration lock is a session-scoped `GET_LOCK`, unsafe here):
 * `migrate()` only checks the schema is current.
 */

/** The fields of a Hyperdrive binding that the connection needs (read at connect time). */
export interface HyperdriveBinding {
  readonly host: string;
  readonly port: number | string;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

export function isHyperdriveBinding(
  value: unknown,
): value is HyperdriveBinding {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    ["host", "user", "password", "database"].every(
      (name) => typeof candidate[name] === "string" && candidate[name] !== "",
    ) &&
    (typeof candidate.port === "number" || typeof candidate.port === "string")
  );
}

/** The connection options for one request, read from the binding now (never cached). */
export function hyperdriveConnectionOptions(
  binding: HyperdriveBinding,
): mysql.ConnectionOptions {
  const port = Number(binding.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid Hyperdrive port");
  return {
    host: binding.host,
    port,
    user: binding.user,
    password: binding.password,
    database: binding.database,
    // Without it mysql2 generates its row parsers with `new Function`, which Workers forbid.
    disableEval: true,
    connectTimeout: 5000,
    ...mysqlWireOptions(),
  } as mysql.ConnectionOptions;
}

const MATCHED = /Rows matched:\s*(\d+)/i;

/**
 * A pool that is not one: every `getConnection` opens a connection and `release` closes it.
 * Results of UPDATE statements report the matched rows read from the server's message.
 */
export function requestScopedPool(
  options: () => mysql.ConnectionOptions,
  connect: (options: mysql.ConnectionOptions) => mysql.Connection = (item) =>
    mysql.createConnection(item),
): MysqlPool {
  const open = new Set<mysql.Connection>();
  return {
    getConnection(callback) {
      let raw: mysql.Connection;
      try {
        raw = connect(options());
      } catch (error) {
        callback(error, undefined as never);
        return;
      }
      open.add(raw);
      // A lost connection surfaces on the statement that was using it, not as an unhandled event.
      raw.on("error", () => {});
      raw.connect((error) => {
        if (error) {
          open.delete(raw);
          raw.destroy();
          callback(error, undefined as never);
          return;
        }
        const connection = {
          threadId: raw.threadId,
          query(
            statement: string,
            parameters: unknown,
            done?: (error: unknown, result: unknown) => void,
          ) {
            return raw.query(
              statement,
              parameters as never,
              (queryError: unknown, result: unknown) => {
                if (queryError || !done) return done?.(queryError, result);
                if (/^\s*update\b/i.test(statement)) {
                  const header = result as {
                    affectedRows?: number;
                    info?: string;
                  };
                  const matched = MATCHED.exec(header.info ?? "")?.[1];
                  if (matched === undefined)
                    return done(
                      new Error(
                        "Hyperdrive did not report the matched rows of an UPDATE; the MySQL store cannot run through it",
                      ),
                      result,
                    );
                  header.affectedRows = Number(matched);
                }
                done(null, result);
              },
            );
          },
          release() {
            open.delete(raw);
            raw.end(() => {});
          },
        };
        callback(null, connection as unknown as MysqlPoolConnection);
      });
    },
    end(callback) {
      for (const raw of open) raw.destroy();
      open.clear();
      callback(null);
    },
  };
}

/** A Kysely MySQL dialect over a Hyperdrive binding, with no session statement. */
export function mysqlHyperdriveDialect(
  binding: HyperdriveBinding,
): MysqlDialect {
  return new MysqlDialect({
    pool: requestScopedPool(() => hyperdriveConnectionOptions(binding)),
  });
}

export function create({ bindings }: CreateContext) {
  const binding = bindings[MYSQL_HYPERDRIVE_BINDING];
  if (!isHyperdriveBinding(binding))
    throw new Error(`Missing Hyperdrive binding ${MYSQL_HYPERDRIVE_BINDING}`);
  const db: SqlDatabase = new Kysely({
    dialect: mysqlHyperdriveDialect(binding),
  });
  const store = createSqlStore({ db, dialect: mysqlStoreDialect });
  return Object.assign(store, {
    // The migration lock is a session-scoped GET_LOCK, which a transaction-mode pooler cannot
    // keep on one connection: migrate over a direct connection, and this only checks the result.
    migrate: () => assertSchemaCurrent(db),
    close: () => db.destroy(),
  });
}
