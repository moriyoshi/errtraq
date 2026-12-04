import { signRdsAuthToken } from "@moriyoshi/errtraq-aws-signing";
import type mysql from "mysql2";
import { iamTokenAuthPlugins } from "./mysql-auth.js";

/**
 * RDS and Aurora MySQL: TLS verified against the RDS CA bundle (certificate chain and the
 * endpoint's host name), and a token signed with the function's current credentials and time for
 * each new connection.
 */
export function rdsIamPoolConfig(options: {
  host: string;
  port: number;
  database: string;
  user: string;
  region: string;
  ca: string;
  environment: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
}): mysql.PoolOptions {
  if (!options.ca.includes("-----BEGIN CERTIFICATE-----"))
    throw new Error("Invalid RDS CA bundle");
  return {
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    ssl: { ca: options.ca, rejectUnauthorized: true, verifyIdentity: true },
    authPlugins: iamTokenAuthPlugins(async () => {
      const date = (options.now ?? (() => new Date()))();
      const datetime = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
      return signRdsAuthToken({
        host: options.host,
        port: options.port,
        user: options.user,
        region: options.region,
        datetime,
        credentials: {
          accessKeyId: options.environment.AWS_ACCESS_KEY_ID ?? "",
          secretAccessKey: options.environment.AWS_SECRET_ACCESS_KEY ?? "",
          sessionToken: options.environment.AWS_SESSION_TOKEN,
        },
      });
    }, "rds"),
  };
}
