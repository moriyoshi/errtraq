import { describe, expect, it } from "vitest";
import type { CloudSqlAdmin } from "./cloudsql-admin.js";
import {
  adminLoginFromEnvironment,
  parseRetireArgs,
  pgSessionConfig,
  runCloudSqlCommand,
} from "./cloudsql-retire-command.js";
import type { SqlConnect } from "./cloudsql-user-retirement.js";

const base = [
  "--instance",
  "proj:eu:db",
  "--user",
  "a@proj.iam",
  "--owner",
  "errtraq_owner",
];
const PASSWORD = "s3cr3t-admin-password";

describe("parseRetireArgs", () => {
  it("defaults to a dry run on the postgres database and port 5432", () => {
    const parsed = parseRetireArgs([...base, "--host", "127.0.0.1"]);
    expect(parsed.options).toEqual({
      instance: "proj:eu:db",
      user: "a@proj.iam",
      owner: "errtraq_owner",
      host: "127.0.0.1",
      maintenanceDatabase: "postgres",
      execute: false,
      keepUser: false,
    });
    expect(parsed.port).toBe(5432);
  });
  it("takes the switches and a verified TLS target", () => {
    const parsed = parseRetireArgs([
      ...base,
      "--host",
      "10.1.2.3",
      "--ca-file",
      "ca.pem",
      "--server-name",
      "proj:db",
      "--port",
      "5433",
      "--execute",
      "--keep-user",
    ]);
    expect(parsed).toMatchObject({
      port: 5433,
      caFile: "ca.pem",
      serverName: "proj:db",
      options: { execute: true, keepUser: true },
    });
  });
  it.each([
    [["--host", "127.0.0.1"], /requires --instance/],
    [[...base], /requires --instance, --user, --owner and --host/],
    [[...base, "--host", "10.1.2.3"], /needs --ca-file/],
    [
      [...base, "--host", "127.0.0.1", "--ca-file", "ca.pem"],
      /apply to a host that is not loopback/,
    ],
    [[...base, "--host", "127.0.0.1", "--port", "0"], /TCP port/],
    [[...base, "--host", "127.0.0.1", "--password", "x"], /Usage/],
    [[...base, "--host", "127.0.0.1", "--execute", "--execute"], /Usage/],
    [[...base, "--host", "127.0.0.1", "--host", "::1"], /Usage/],
    [[...base, "--host"], /Usage/],
  ])("rejects %j", (args, message) => {
    expect(() => parseRetireArgs(args)).toThrow(message);
  });
});

describe("administrator login and sessions", () => {
  it("reads the login from the environment only and never echoes it", () => {
    expect(() => adminLoginFromEnvironment({})).toThrow(
      /ERRTRAQ_CLOUDSQL_ADMIN_USER/,
    );
    expect(
      adminLoginFromEnvironment({
        ERRTRAQ_CLOUDSQL_ADMIN_USER: "admin",
        ERRTRAQ_CLOUDSQL_ADMIN_PASSWORD: PASSWORD,
      }),
    ).toEqual({ username: "admin", password: PASSWORD });
  });
  it("uses plain TCP for a loopback proxy and verified TLS otherwise", () => {
    const login = { username: "admin", password: PASSWORD };
    const proxy = parseRetireArgs([...base, "--host", "127.0.0.1"]);
    expect(pgSessionConfig(proxy, login, "app", undefined).ssl).toBe(false);
    const direct = parseRetireArgs([
      ...base,
      "--host",
      "10.1.2.3",
      "--ca-file",
      "ca.pem",
      "--server-name",
      "proj:db",
    ]);
    expect(pgSessionConfig(direct, login, "app", "PEM").ssl).toEqual({
      ca: "PEM",
      rejectUnauthorized: true,
      servername: "proj:db",
    });
    expect(pgSessionConfig(direct, login, "app", "PEM").database).toBe("app");
  });
});

describe("runCloudSqlCommand", () => {
  const admin: CloudSqlAdmin = {
    async getInstance() {
      return null;
    },
    async listUsers() {
      return [];
    },
    async deleteUser() {},
  };
  const connect: SqlConnect = async () => {
    throw new Error(`should not connect (${PASSWORD})`);
  };
  it("rejects an unknown subcommand", async () => {
    await expect(runCloudSqlCommand(["nope"], {})).rejects.toThrow(/Usage/);
  });
  it("reports a refusal as not ok, without any secret in the output", async () => {
    const result = await runCloudSqlCommand(
      ["retire-user", ...base, "--host", "127.0.0.1"],
      {
        ERRTRAQ_CLOUDSQL_ADMIN_USER: "admin",
        ERRTRAQ_CLOUDSQL_ADMIN_PASSWORD: PASSWORD,
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
      },
      { admin, connect },
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain("does not exist");
    expect(result.output).not.toContain(PASSWORD);
  });
  it("needs the administrator login before connecting for real", async () => {
    await expect(
      runCloudSqlCommand(
        ["retire-user", ...base, "--host", "127.0.0.1"],
        {},
        {
          admin,
        },
      ),
    ).rejects.toThrow(/ERRTRAQ_CLOUDSQL_ADMIN_USER/);
  });
});
