import { expect, it } from "vitest";
import {
  mysqlPoolConfig,
  mysqlSessionStatement,
  mysqlStoreDialect,
  mysqlTypeCast,
} from "./mysql-dialect.js";

const field = (type: string, text: string | null) => ({
  type,
  string: () => text,
  buffer: () => (text === null ? null : Buffer.from(text, "utf8")),
});

it("pins the found-rows flag unless a test turns it off", () => {
  expect(mysqlPoolConfig("mysql://u:p@h/d").flags).toEqual(["+FOUND_ROWS"]);
  expect(
    mysqlPoolConfig("mysql://u:p@h/d", { foundRows: false }).flags,
  ).toEqual(["-FOUND_ROWS"]);
  expect(mysqlPoolConfig("mysql://u:p@h/d")).toMatchObject({
    uri: "mysql://u:p@h/d",
    connectionLimit: 4,
    multipleStatements: false,
    charset: "utf8mb4",
  });
  expect(mysqlPoolConfig({ host: "h", database: "d" })).toMatchObject({
    host: "h",
    flags: ["+FOUND_ROWS"],
  });
});

it("counts exactly one matched row as an update", () => {
  expect(mysqlStoreDialect.didUpdate(1n)).toBe(true);
  expect(mysqlStoreDialect.didUpdate(0n)).toBe(false);
  expect(mysqlStoreDialect.didUpdate(undefined)).toBe(false);
  expect(mysqlStoreDialect.didUpdate(2n)).toBe(false);
});

it("decodes byte-string keys as UTF-8 and BIGINT as safe integers", () => {
  const next = () => "next";
  expect(mysqlTypeCast(field("VAR_STRING", "é😀"), next)).toBe("é😀");
  expect(mysqlTypeCast(field("VAR_STRING", null), next)).toBeNull();
  expect(mysqlTypeCast(field("LONGLONG", "42"), next)).toBe(42);
  expect(mysqlTypeCast(field("LONGLONG", null), next)).toBeNull();
  expect(() =>
    mysqlTypeCast(field("LONGLONG", "9007199254740993"), next),
  ).toThrow(RangeError);
  expect(mysqlTypeCast(field("LONG", "7"), next)).toBe("next");
});

it("sets isolation, strictness and timeouts on every session", () => {
  const statement = mysqlSessionStatement(30000);
  expect(statement).toContain("transaction_isolation = 'READ-COMMITTED'");
  expect(statement).toContain("STRICT_ALL_TABLES");
  expect(statement).toContain("innodb_lock_wait_timeout = 30");
  expect(statement).toContain("max_execution_time = 30000");
});

it("declares the byte-wise key and document types", () => {
  expect(mysqlStoreDialect.kind).toBe("mysql");
  expect(mysqlStoreDialect.integerType).toBe("bigint");
  expect(mysqlStoreDialect.maxParameters).toBeLessThanOrEqual(1000);
});
