import type mysql from "mysql2";

/**
 * IAM database authentication for MySQL (RDS, Aurora and Cloud SQL). Both services take a
 * short-lived token as the password, sent in clear with the `mysql_clear_password` plugin, which
 * is safe only inside TLS (or a local unix socket). The driver is therefore never given a
 * `password` and never `enableCleartextPlugin`: the one place a credential is produced is the
 * plugin below, and when it cannot mint a token the connection fails. There is no fallback to a
 * stored password: with no `password` in the options the driver has nothing else to send.
 */

/** Failure with a fixed message: token errors can carry credential text. */
export class MysqlTokenError extends Error {
  override name = "MysqlTokenError";
  constructor(readonly service: "rds" | "cloudsql") {
    super(
      service === "rds"
        ? "Unable to obtain an RDS IAM login token"
        : "Unable to obtain a Cloud SQL login token",
    );
  }
}

/**
 * The `authPlugins` entry that answers the server's `mysql_clear_password` request with a fresh
 * token. It is called once per new connection (a token only matters at login; established
 * connections outlive it). A token that is missing, empty, not a string or containing a NUL byte
 * is an error, not an empty password.
 */
export function iamTokenAuthPlugins(
  token: () => Promise<string>,
  service: "rds" | "cloudsql",
): NonNullable<mysql.PoolOptions["authPlugins"]> {
  return {
    mysql_clear_password: () => async () => {
      let value: unknown;
      try {
        value = await token();
      } catch {
        throw new MysqlTokenError(service);
      }
      if (typeof value !== "string" || !value || value.includes("\0"))
        throw new MysqlTokenError(service);
      return Buffer.from(`${value}\0`, "utf8");
    },
  };
}
