import { describe, expect, it } from "vitest";
import {
  ROLE_USER_ROLES,
  rolePrivileges,
  roleSecretBinding,
  roleUserGrantStatements,
  unionPrivileges,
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
  "kv_entries",
]);

const NO_ARCHIVE = { archive: false, release: false } as const;
const ARCHIVE = { archive: true, release: false } as const;
const RELEASE = { archive: false, release: true } as const;

describe("per-role privilege matrix", () => {
  it("gives the ingest user the key lookup and nothing else", () => {
    expect(rolePrivileges("ingest", NO_ARCHIVE)).toEqual({ keys: ["select"] });
    expect(
      roleUserGrantStatements(
        "ingest",
        "errtraq_ingest",
        "errtraq",
        TABLES,
        NO_ARCHIVE,
      ),
    ).toEqual([
      'revoke all on all tables in schema "public" from "errtraq_ingest"',
      'revoke all on all sequences in schema "public" from "errtraq_ingest"',
      'grant connect on database "errtraq" to "errtraq_ingest"',
      'grant usage on schema "public" to "errtraq_ingest"',
      'grant select on table "public"."keys" to "errtraq_ingest"',
    ]);
  });
  it("never lets a runtime user delete the registries or touch the migration table, and only the project-deletion host delete keys and the purged families", () => {
    for (const shape of [NO_ARCHIVE, ARCHIVE])
      for (const role of ROLE_USER_ROLES) {
        const matrix = rolePrivileges(role, shape);
        for (const table of Object.keys(matrix))
          expect(TABLES.has(table), `${role}: unknown table ${table}`).toBe(
            true,
          );
        expect(matrix).not.toHaveProperty("schema_version");
        for (const table of ["orgs", "projects"])
          expect(matrix[table] ?? []).not.toContain("delete");
        const host = role === "archive" || (role === "cron" && !shape.archive);
        for (const table of [
          "keys",
          "releases",
          "archive_states",
          "erasures",
          "subject_manifests",
        ])
          expect(
            (matrix[table] ?? []).includes("delete"),
            `${role}: delete on ${table}`,
          ).toBe(host);
        // Only the API (the DELETE request revokes keys) and the host write `keys`, never ingest.
        expect(matrix.keys ?? []).toEqual(
          role === "api"
            ? ["select", "insert", "update"]
            : host
              ? ["select", "insert", "update", "delete"]
              : (matrix.keys ?? []),
        );
      }
  });
  it("gives the project-deletion host exactly the purge's tables: cron without an archive, archive with one", () => {
    const expected = {
      projects: ["select", "insert", "update"],
      keys: ["select", "insert", "update", "delete"],
      issues: ["select", "update", "delete"],
      events: ["select", "delete"],
      issue_stats_hourly: ["select", "delete"],
      issue_tag_counts: ["select", "delete"],
      issue_tag_totals: ["select", "delete"],
      releases: ["select", "delete"],
      bundles: ["select", "update", "delete"],
      bundle_debug_ids: ["select", "delete"],
      archive_states: ["select", "insert", "update", "delete"],
      erasures: ["select", "update", "delete"],
      subject_manifests: ["select", "insert", "update", "delete"],
      kv_entries: ["select", "insert", "update", "delete"],
    };
    expect(rolePrivileges("cron", NO_ARCHIVE)).toEqual(expected);
    expect(rolePrivileges("archive", ARCHIVE)).toEqual(expected);
    expect(rolePrivileges("api", NO_ARCHIVE).keys).toEqual([
      "select",
      "insert",
      "update",
    ]);
  });
  it("keeps the notifier read-only but for the durable KV facet and the ingest user off every table but keys", () => {
    const { kv_entries: kv, ...rest } = rolePrivileges("notifier", ARCHIVE);
    for (const operations of Object.values(rest))
      expect(operations).toEqual(["select"]);
    // `alert:last:<ruleId>`: an upsert plus the bounded sweep of expired rows.
    expect(kv).toEqual(["select", "insert", "update", "delete"]);
    expect(Object.keys(rolePrivileges("ingest", ARCHIVE))).toEqual(["keys"]);
  });
  it("skips a table the schema does not have yet and quotes every name", () => {
    const statements = roleUserGrantStatements(
      "consumer",
      "a_b",
      'd"b',
      new Set(["issues"]),
      NO_ARCHIVE,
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
      roleUserGrantStatements(
        "ingest",
        'x" login superuser',
        "d",
        TABLES,
        NO_ARCHIVE,
      ),
    ).toThrow("Invalid role user name");
    expect(validRoleUserName("errtraq_ingest")).toBe(true);
  });
  it("names the binding after the role", () => {
    expect(roleSecretBinding("ingest")).toBe("ERRTRAQ_POSTGRES_SECRET_INGEST");
  });
  it("derives cron from the stack: with an archive it keeps bundle cleanup only", () => {
    expect(rolePrivileges("cron", ARCHIVE)).toEqual({
      projects: ["select"],
      bundles: ["select", "update", "delete"],
      bundle_debug_ids: ["select", "delete"],
    });
    const without = rolePrivileges("cron", NO_ARCHIVE);
    expect(without.events).toEqual(["select", "delete"]);
    expect(without.issues).toEqual(["select", "update", "delete"]);
    expect(Object.keys(without)).toEqual(
      expect.arrayContaining([
        "erasures",
        "archive_states",
        "subject_manifests",
        "issue_stats_hourly",
      ]),
    );
    // Whatever the archive role needs it has itself, so nothing is lost by narrowing cron.
    const archive = rolePrivileges("archive", ARCHIVE);
    for (const table of Object.keys(without))
      if (table !== "bundles" && table !== "bundle_debug_ids")
        expect(archive, table).toHaveProperty(table);
  });
  it("gives the release role the release surface's tables and nothing else", () => {
    for (const shape of [NO_ARCHIVE, ARCHIVE, RELEASE])
      expect(rolePrivileges("release", shape)).toEqual({
        orgs: ["select"],
        projects: ["select"],
        releases: ["select", "insert", "update"],
        bundles: ["select", "insert", "update", "delete"],
        bundle_debug_ids: ["select", "insert", "delete"],
      });
  });
  it("narrows api to SELECT on the release and bundle tables only with a release role", () => {
    const without = rolePrivileges("api", NO_ARCHIVE);
    expect(without.releases).toEqual(["select", "insert", "update"]);
    expect(without.bundles).toEqual(["select", "insert", "update", "delete"]);
    const narrowed = rolePrivileges("api", RELEASE);
    for (const table of ["releases", "bundles", "bundle_debug_ids"])
      expect(narrowed[table], table).toEqual(["select"]);
    // Everything else is unchanged.
    const { releases, bundles, bundle_debug_ids, ...rest } = narrowed;
    const {
      releases: _r,
      bundles: _b,
      bundle_debug_ids: _d,
      ...before
    } = without;
    expect([releases, bundles, bundle_debug_ids]).toHaveLength(3);
    expect(rest).toEqual(before);
    expect(
      rolePrivileges("api", { archive: true, release: true }),
    ).toHaveProperty("archive_states");
  });
  it("derives api from the stack: it reads archive_states only with an archive", () => {
    expect(rolePrivileges("api", NO_ARCHIVE)).not.toHaveProperty(
      "archive_states",
    );
    expect(rolePrivileges("api", ARCHIVE).archive_states).toEqual(["select"]);
    expect({
      ...rolePrivileges("api", ARCHIVE),
      archive_states: undefined,
    }).toEqual({
      ...rolePrivileges("api", NO_ARCHIVE),
      archive_states: undefined,
    });
  });
  it("leaves every other role independent of the shape", () => {
    for (const role of [
      "ingest",
      "consumer",
      "record",
      "notifier",
      "archive",
    ] as const)
      expect(rolePrivileges(role, ARCHIVE)).toEqual(
        rolePrivileges(role, NO_ARCHIVE),
      );
  });
  it("merges the matrices of the roles one function hosts", () => {
    expect(unionPrivileges(["ingest", "notifier"], NO_ARCHIVE)).toEqual({
      keys: ["select"],
      projects: ["select"],
      orgs: ["select"],
      issues: ["select"],
      events: ["select"],
      kv_entries: ["select", "insert", "update", "delete"],
    });
    expect(unionPrivileges([], NO_ARCHIVE)).toEqual({});
    expect(unionPrivileges(["consumer", "api"], ARCHIVE).projects).toEqual([
      "select",
      "insert",
      "update",
    ]);
  });
});
