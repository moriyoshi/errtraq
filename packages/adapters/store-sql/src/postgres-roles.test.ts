import { describe, expect, it } from "vitest";
import {
  ROLE_PRIVILEGES,
  ROLE_USER_ROLES,
  roleSecretBinding,
  roleUserGrantStatements,
  validRoleUserName,
} from "./postgres-roles.js";

const TABLES = new Set([
  "schema_version",
  "orgs",
  "projects",
  "keys",
  "releases",
  "bundles",
  "archive_states",
  "erasures",
  "issues",
  "events",
  "bundle_debug_ids",
  "issue_stats_hourly",
  "issue_tag_counts",
  "issue_tag_totals",
  "subject_manifests",
]);

describe("per-role privilege matrix", () => {
  it("gives the ingest user the key lookup and nothing else", () => {
    expect(ROLE_PRIVILEGES.ingest).toEqual({ keys: ["select"] });
    expect(
      roleUserGrantStatements("ingest", "errtraq_ingest", "errtraq", TABLES),
    ).toEqual([
      'revoke all on all tables in schema "public" from "errtraq_ingest"',
      'revoke all on all sequences in schema "public" from "errtraq_ingest"',
      'grant connect on database "errtraq" to "errtraq_ingest"',
      'grant usage on schema "public" to "errtraq_ingest"',
      'grant select on table "public"."keys" to "errtraq_ingest"',
    ]);
  });
  it("never lets a runtime user delete the registries, change keys or touch the migration table", () => {
    for (const role of ROLE_USER_ROLES) {
      const matrix = ROLE_PRIVILEGES[role];
      for (const table of Object.keys(matrix))
        expect(TABLES.has(table), `${role}: unknown table ${table}`).toBe(true);
      expect(matrix).not.toHaveProperty("schema_version");
      for (const table of [
        "keys",
        "orgs",
        "projects",
        "releases",
        "archive_states",
        "erasures",
        "subject_manifests",
      ])
        expect(matrix[table] ?? []).not.toContain("delete");
      expect(matrix.keys ?? []).not.toContain("insert");
      expect(matrix.keys ?? []).not.toContain("update");
    }
  });
  it("keeps the notifier read-only and the ingest user off every table but keys", () => {
    for (const operations of Object.values(ROLE_PRIVILEGES.notifier))
      expect(operations).toEqual(["select"]);
    expect(Object.keys(ROLE_PRIVILEGES.ingest)).toEqual(["keys"]);
  });
  it("skips a table the schema does not have yet and quotes every name", () => {
    const statements = roleUserGrantStatements(
      "consumer",
      "a_b",
      'd"b',
      new Set(["issues"]),
    );
    expect(statements).toContain('grant connect on database "d""b" to "a_b"');
    expect(statements.filter((s) => s.startsWith("grant select"))).toEqual([
      'grant select, insert, update on table "public"."issues" to "a_b"',
    ]);
  });
  it("rejects a user name that is not a plain identifier", () => {
    for (const bad of ["", 'x"; drop', "a b", "pg_read_all_data", "1abc"])
      expect(validRoleUserName(bad), bad).toBe(false);
    expect(() =>
      roleUserGrantStatements("ingest", 'x" login superuser', "d", TABLES),
    ).toThrow("Invalid role user name");
    expect(validRoleUserName("errtraq_ingest")).toBe(true);
  });
  it("names the binding after the role", () => {
    expect(roleSecretBinding("ingest")).toBe("ERRTRAQ_POSTGRES_SECRET_INGEST");
  });
});
