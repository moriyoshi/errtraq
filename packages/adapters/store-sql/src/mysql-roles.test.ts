import { describe, expect, it } from "vitest";
import { LOCK_TABLE } from "./mysql-dialect.js";
import {
  ER_NONEXISTING_GRANT,
  ER_NONEXISTING_TABLE_GRANT,
  MYSQL_LOCK_TABLE,
  mysqlAccount,
  mysqlGrantSteps,
  mysqlMatrix,
  mysqlOwnerGrantStep,
  mysqlRoleUserBinding,
  quoteMysqlIdentifier,
  validMysqlUserName,
} from "./mysql-roles.js";
import { ROLE_USER_ROLES, rolePrivileges } from "./postgres-roles.js";

const TABLES = new Set([
  "keys",
  "projects",
  "issues",
  "events",
  "errtraq_locks",
  "schema_version",
]);

describe("MySQL role users", () => {
  it("names the lock table the dialect locks", () => {
    expect(MYSQL_LOCK_TABLE).toBe(LOCK_TABLE);
  });

  it("validates user names, quotes identifiers and builds the account", () => {
    for (const ok of ["errtraq_ingest", "app-store", "a.b", "x".repeat(32)])
      expect(validMysqlUserName(ok)).toBe(true);
    for (const bad of [
      "",
      "x".repeat(33),
      "a'b",
      "a b",
      "a@b",
      "-lead",
      "*",
      "a`b",
    ])
      expect(validMysqlUserName(bad)).toBe(false);
    expect(mysqlAccount("errtraq-api")).toBe("'errtraq-api'@'%'");
    expect(() => mysqlAccount("a'b")).toThrow("Invalid MySQL user name");
    expect(quoteMysqlIdentifier("a`b")).toBe("`a``b`");
    expect(() => quoteMysqlIdentifier("")).toThrow();
    expect(mysqlRoleUserBinding("ingest")).toBe("ERRTRAQ_MYSQL_USER_INGEST");
  });

  it("is the Postgres matrix plus select and update on the lock rows of any role that writes", () => {
    for (const role of ROLE_USER_ROLES) {
      for (const shape of [{ archive: false }, { archive: true }]) {
        const base = rolePrivileges(role, shape);
        const matrix = mysqlMatrix([role], shape);
        const writes = Object.values(base).some((ops) =>
          ops.some((op) => op !== "select"),
        );
        const { [MYSQL_LOCK_TABLE]: lock, ...rest } = matrix;
        expect(rest).toEqual(base);
        expect(lock).toEqual(writes ? ["select", "update"] : undefined);
      }
    }
    // The read-only roles never lock; the ones that write do (the notifier, for its KV row).
    expect(mysqlMatrix(["ingest"], { archive: false })).toEqual({
      keys: ["select"],
    });
    expect(mysqlMatrix(["notifier"], { archive: false })).toHaveProperty(
      MYSQL_LOCK_TABLE,
    );
    expect(mysqlMatrix(["consumer"], { archive: false })).toHaveProperty(
      MYSQL_LOCK_TABLE,
    );
  });

  it("revokes every table and database grant first, then grants exactly the matrix on tables that exist", () => {
    const steps = mysqlGrantSteps(
      "ingest",
      "errtraq-ingest",
      "errtraq",
      TABLES,
      { archive: false },
    );
    expect(steps.map((s) => s.sql)).toEqual([
      "revoke all privileges on `errtraq`.`errtraq_locks` from 'errtraq-ingest'@'%'",
      "revoke all privileges on `errtraq`.`events` from 'errtraq-ingest'@'%'",
      "revoke all privileges on `errtraq`.`issues` from 'errtraq-ingest'@'%'",
      "revoke all privileges on `errtraq`.`keys` from 'errtraq-ingest'@'%'",
      "revoke all privileges on `errtraq`.`projects` from 'errtraq-ingest'@'%'",
      "revoke all privileges on `errtraq`.`schema_version` from 'errtraq-ingest'@'%'",
      "revoke all privileges on `errtraq`.* from 'errtraq-ingest'@'%'",
      "grant select on `errtraq`.`keys` to 'errtraq-ingest'@'%'",
    ]);
    expect(steps[0]?.tolerate).toEqual([ER_NONEXISTING_TABLE_GRANT]);
    expect(steps[6]?.tolerate).toEqual([ER_NONEXISTING_GRANT]);
    expect(steps.at(-1)?.tolerate).toBeUndefined();
  });

  it("grants the union to a user that serves several roles, skips tables that do not exist, and never grants more than DML", () => {
    const steps = mysqlGrantSteps(
      ["ingest", "api"],
      "u",
      "d",
      new Set(["keys", "projects", "errtraq_locks"]),
      { archive: true },
    )
      .filter((s) => s.sql.startsWith("grant"))
      .map((s) => s.sql);
    expect(steps).toEqual([
      "grant select on `d`.`keys` to 'u'@'%'",
      "grant select, insert, update on `d`.`projects` to 'u'@'%'",
      "grant select, update on `d`.`errtraq_locks` to 'u'@'%'",
    ]);
    for (const role of ROLE_USER_ROLES)
      for (const step of mysqlGrantSteps(role, "u", "d", TABLES, {
        archive: false,
      }))
        expect(step.sql).not.toMatch(
          /grant .*(all|create|drop|alter|index|references|trigger|grant option)/i,
        );
  });

  it("refuses an unsafe user name before building any statement", () => {
    expect(() =>
      mysqlGrantSteps("api", "a'; drop", "d", TABLES, { archive: false }),
    ).toThrow("Invalid MySQL user name");
  });

  it("gives the schema owner the database with the grant option, and no other scope", () => {
    expect(mysqlOwnerGrantStep("owner", "errtraq").sql).toBe(
      "grant all privileges on `errtraq`.* to 'owner'@'%' with grant option",
    );
  });
});
