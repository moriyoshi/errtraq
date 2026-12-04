import { readFile } from "node:fs/promises";
import pg from "pg";
import { type CloudSqlAdmin, createCloudSqlAdmin } from "./cloudsql-admin.js";
import {
  formatRetirement,
  isLoopback,
  type RetirementResult,
  type RetireOptions,
  retireCloudSqlUser,
  type SqlConnect,
} from "./cloudsql-user-retirement.js";
import { resolveOperatorGcpCredentials } from "./gcp-credentials.js";

export const CLOUDSQL_USAGE =
  "Usage: errtraq cloudsql retire-user --instance <project:region:instance> --user <name>@<project>.iam --owner <role> --host <host> [--port <n>] [--maintenance-database <name>] [--ca-file <pem> --server-name <name>] [--keep-user] [--execute]\n       (administrator login from ERRTRAQ_CLOUDSQL_ADMIN_USER and ERRTRAQ_CLOUDSQL_ADMIN_PASSWORD; without --execute nothing is changed)";

type Environment = Readonly<Record<string, string | undefined>>;
const VALUE_FLAGS = [
  "--instance",
  "--user",
  "--owner",
  "--host",
  "--port",
  "--maintenance-database",
  "--ca-file",
  "--server-name",
] as const;
const SWITCHES = ["--execute", "--keep-user"] as const;

export interface RetireCommandInput {
  options: RetireOptions;
  port: number;
  caFile?: string;
  serverName?: string;
}
/** Parse the flags of `errtraq cloudsql retire-user`; every value flag may be given once. */
export function parseRetireArgs(args: readonly string[]): RetireCommandInput {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] as string;
    if ((SWITCHES as readonly string[]).includes(flag)) {
      if (switches.has(flag)) throw new Error(CLOUDSQL_USAGE);
      switches.add(flag);
      continue;
    }
    const value = args[i + 1];
    if (
      !(VALUE_FLAGS as readonly string[]).includes(flag) ||
      value === undefined ||
      value.startsWith("--") ||
      values.has(flag)
    )
      throw new Error(CLOUDSQL_USAGE);
    values.set(flag, value);
    i++;
  }
  const instance = values.get("--instance");
  const user = values.get("--user");
  const owner = values.get("--owner");
  const host = values.get("--host");
  if (!instance || !user || !owner || !host)
    throw new Error(
      "cloudsql retire-user requires --instance, --user, --owner and --host",
    );
  const port = Number(values.get("--port") ?? 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("--port must be a TCP port");
  const caFile = values.get("--ca-file");
  const serverName = values.get("--server-name");
  if (!isLoopback(host) && (!caFile || !serverName))
    throw new Error(
      "A host that is not loopback needs --ca-file (the instance's server CA, PEM) and --server-name: the connection is always verified",
    );
  if (isLoopback(host) && (caFile || serverName))
    throw new Error(
      "--ca-file and --server-name apply to a host that is not loopback",
    );
  return {
    options: {
      instance,
      user,
      owner,
      host,
      maintenanceDatabase: values.get("--maintenance-database") ?? "postgres",
      execute: switches.has("--execute"),
      keepUser: switches.has("--keep-user"),
    },
    port,
    ...(caFile ? { caFile } : {}),
    ...(serverName ? { serverName } : {}),
  };
}

export interface AdminLogin {
  username: string;
  password: string;
}
/** The administrator login comes from the environment only: there is no flag for a password. */
export function adminLoginFromEnvironment(
  environment: Environment,
): AdminLogin {
  const username = environment.ERRTRAQ_CLOUDSQL_ADMIN_USER;
  const password = environment.ERRTRAQ_CLOUDSQL_ADMIN_PASSWORD;
  if (!username || !password)
    throw new Error(
      "Set ERRTRAQ_CLOUDSQL_ADMIN_USER and ERRTRAQ_CLOUDSQL_ADMIN_PASSWORD to a built-in Cloud SQL administrator (a member of cloudsqlsuperuser)",
    );
  return { username, password };
}

/** The `pg` settings of one session: verified TLS unless the host is loopback (an Auth Proxy). */
export function pgSessionConfig(
  input: RetireCommandInput,
  login: AdminLogin,
  database: string,
  ca: string | undefined,
): pg.ClientConfig {
  return {
    host: input.options.host,
    port: input.port,
    database,
    user: login.username,
    password: login.password,
    ssl: isLoopback(input.options.host)
      ? false
      : { ca, rejectUnauthorized: true, servername: input.serverName },
    connectionTimeoutMillis: 10_000,
    statement_timeout: 120_000,
    application_name: "errtraq-cloudsql-retire",
  };
}

function pgConnector(
  input: RetireCommandInput,
  login: AdminLogin,
  ca: string | undefined,
): SqlConnect {
  return async (database) => {
    const client = new pg.Client(pgSessionConfig(input, login, database, ca));
    // An idle error must not crash the process with a driver message.
    client.on("error", () => undefined);
    await client.connect();
    return {
      query: async (text, values) => ({
        rows: (await client.query(text, values ? [...values] : undefined)).rows,
      }),
      end: () => client.end(),
    };
  };
}

export interface RetireCommandDeps {
  admin?: CloudSqlAdmin;
  connect?: SqlConnect;
}
export interface RetireCommandOutput {
  output: string;
  /** False when the command refused: the report is printed and the exit code is non-zero. */
  ok: boolean;
}
/** `errtraq cloudsql retire-user`: see {@link retireCloudSqlUser}. */
export async function runCloudSqlCommand(
  args: readonly string[],
  environment: Environment,
  deps: RetireCommandDeps = {},
): Promise<RetireCommandOutput> {
  const [sub, ...rest] = args;
  if (sub !== "retire-user") throw new Error(CLOUDSQL_USAGE);
  const input = parseRetireArgs(rest);
  let connect = deps.connect;
  if (!connect) {
    const login = adminLoginFromEnvironment(environment);
    const ca = input.caFile
      ? await readFile(input.caFile, "utf8").catch(() => {
          throw new Error("Cannot read --ca-file");
        })
      : undefined;
    connect = pgConnector(input, login, ca);
  }
  const admin =
    deps.admin ??
    createCloudSqlAdmin({
      tokens: (await resolveOperatorGcpCredentials(environment)).tokens,
    });
  const result: RetirementResult = await retireCloudSqlUser(input.options, {
    admin,
    connect,
  });
  return {
    output: formatRetirement(result),
    ok: result.plan.refusals.length === 0,
  };
}
