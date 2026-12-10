import type {
  Day,
  EventId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { configSchema } from "../stack.js";
import {
  attachSql,
  icebergSecretSql,
  instanceOptions,
  s3SecretSql,
} from "./attach.js";
import {
  appendStatement,
  batchEventIdsStatement,
  dayRangeBounds,
  deletedFilesStatement,
  deleteOlderThanStatement,
  deleteProjectStatement,
  ensureErasureTableStatement,
  ensureTableStatements,
  erasureDeleteStatement,
  erasureLookupStatement,
  erasurePredicate,
  erasureRecordStatement,
  expireSnapshotsStatement,
  getEventStatement,
  hasBatchStatement,
  queryStatement,
  quoteIdentifier,
  quoteLiteral,
  rawSubjectCandidatesStatement,
  rewriteStatement,
  snapshotsStatement,
  tableRef,
} from "./sql.js";

const day = (value: string) => value as Day;
const project = "p1" as ProjectId;
const event = (
  id: string,
  overrides: Partial<StoredEvent> = {},
): StoredEvent => ({
  projectId: project,
  eventId: id as EventId,
  issueId: "i1" as StoredEvent["issueId"],
  timestamp: "2024-03-01T10:00:00.000Z" as Timestamp,
  receivedAt: "2024-03-01T10:00:01.000Z" as Timestamp,
  level: "error",
  tags: { k: "v" },
  payload: { id },
  ...overrides,
});
const settings = (engine: object = {}, catalog: object = {}) =>
  configSchema.parse({
    catalog: {
      uri: "http://lk:8181/catalog",
      warehouse: "errtraq",
      ...catalog,
    },
    engine,
  });

describe("identifiers and literals", () => {
  it("quotes valid identifiers and rejects anything else", () => {
    expect(quoteIdentifier("received_at")).toBe('"received_at"');
    for (const bad of ["", "a b", 'a"b', "1a", "a;drop", "a.b"])
      expect(() => quoteIdentifier(bad)).toThrow(TypeError);
    expect(tableRef("errtraq")).toBe('lake."errtraq"."events"');
  });
  it("escapes literals and rejects NUL", () => {
    expect(quoteLiteral("it's")).toBe("'it''s'");
    expect(() => quoteLiteral("a\0b")).toThrow(TypeError);
  });
});

describe("DDL", () => {
  it("creates the table with the promoted columns, partition, D13 sort order and merge-on-read", () => {
    const statements = ensureTableStatements("errtraq", 3);
    expect(statements).toHaveLength(10);
    expect(statements[0]).toBe('CREATE SCHEMA IF NOT EXISTS lake."errtraq"');
    expect(statements[1]).toContain(`WITH ('format-version' = 3)`);
    for (const column of [
      '"project_id" VARCHAR',
      '"timestamp" TIMESTAMPTZ',
      '"received_at" TIMESTAMPTZ',
      '"tags" MAP(VARCHAR, VARCHAR)',
      '"user_email" VARCHAR',
      '"event" VARCHAR',
      '"archive_batch" VARCHAR',
    ])
      expect(statements[1]).toContain(column);
    expect(statements[2]).toBe(
      'ALTER TABLE lake."errtraq"."events" SET PARTITIONED BY (day(received_at))',
    );
    expect(statements[3]).toBe(
      'ALTER TABLE lake."errtraq"."events" SET SORTED BY (project_id, issue_id, received_at)',
    );
    expect(statements[4]).toBe(
      `ALTER TABLE lake."errtraq"."events" SET ('write.delete.mode' = 'merge-on-read')`,
    );
    // no column bound for a subject column or the event payload (nothing of them in manifests)
    expect(statements.slice(5)).toEqual(
      ["user_id", "user_email", "user_name", "user_ip", "event"].map(
        (name) =>
          `ALTER TABLE lake."errtraq"."events" SET ('write.metadata.metrics.column.${name}' = 'none')`,
      ),
    );
    expect(ensureTableStatements("errtraq", 2)[1]).toContain(
      "'format-version' = 2",
    );
  });
});

describe("append", () => {
  it("binds the whole batch as one JSON parameter and keeps event data out of the SQL", () => {
    const hostile = event("e1", {
      user: { email: "x'); DROP TABLE events; --" },
    });
    const statement = appendStatement("errtraq", "batch-1", [
      hostile,
      event("e2"),
    ]);
    expect(statement.sql.match(/\?/g)).toHaveLength(1);
    expect(statement.sql).not.toContain("DROP TABLE");
    expect(statement.sql).toContain('INSERT INTO lake."errtraq"."events"');
    expect(statement.params).toHaveLength(1);
    const rows = JSON.parse(String(statement.params[0])) as Record<
      string,
      unknown
    >[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      project_id: "p1",
      event_id: "e1",
      archive_batch: "batch-1",
      user_email: "x'); DROP TABLE events; --",
      tags: { k: "v" },
    });
    expect(JSON.parse(String(rows[0]?.event))).toMatchObject({ eventId: "e1" });
  });
  it("rejects an overflow payload and an empty batch id", () => {
    expect(() => appendStatement("errtraq", "", [event("e1")])).toThrow();
    expect(() =>
      appendStatement("errtraq", "b", [event("e1", { payloadBlobKey: "k" })]),
    ).toThrow();
  });
});

describe("day ranges", () => {
  it("covers the inclusive range as a half-open UTC interval", () => {
    expect(dayRangeBounds([day("2024-03-01"), day("2024-03-02")])).toEqual([
      "2024-03-01T00:00:00.000Z",
      "2024-03-03T00:00:00.000Z",
    ]);
    expect(dayRangeBounds([day("2024-02-28"), day("2024-02-29")])[1]).toBe(
      "2024-03-01T00:00:00.000Z",
    );
  });
  it("rejects malformed, impossible and reversed days", () => {
    expect(() =>
      dayRangeBounds([day("2024-3-1"), day("2024-03-02")]),
    ).toThrow();
    expect(() =>
      dayRangeBounds([day("2024-02-30"), day("2024-03-02")]),
    ).toThrow();
    expect(() =>
      dayRangeBounds([day("2024-03-05"), day("2024-03-02")]),
    ).toThrow();
    expect(() =>
      dayRangeBounds([day("2024-03-01'; --"), day("2024-03-02")]),
    ).toThrow();
  });
  it("prunes hasBatch and batchEventIds by the range", () => {
    const range: [Day, Day] = [day("2024-03-01"), day("2024-03-02")];
    expect(hasBatchStatement("errtraq", "b", range)).toEqual({
      sql: 'SELECT 1 AS found FROM lake."errtraq"."events" WHERE archive_batch = ? AND received_at >= CAST(? AS TIMESTAMPTZ) AND received_at < CAST(? AS TIMESTAMPTZ) LIMIT 1',
      params: ["b", "2024-03-01T00:00:00.000Z", "2024-03-03T00:00:00.000Z"],
    });
    expect(
      hasBatchStatement("errtraq", "b", range, { snapshotId: "42" }).sql,
    ).toContain('"events" AT (VERSION => 42) WHERE');
    expect(() =>
      hasBatchStatement("errtraq", "b", range, { snapshotId: "1; DROP" }),
    ).toThrow();
    expect(batchEventIdsStatement("errtraq", project, "b", range)).toEqual({
      sql: 'SELECT event_id FROM lake."errtraq"."events" WHERE project_id = ? AND archive_batch = ? AND received_at >= CAST(? AS TIMESTAMPTZ) AND received_at < CAST(? AS TIMESTAMPTZ) ORDER BY event_id',
      params: [
        "p1",
        "b",
        "2024-03-01T00:00:00.000Z",
        "2024-03-03T00:00:00.000Z",
      ],
    });
    expect(snapshotsStatement("errtraq").sql).toContain("iceberg_snapshots(");
  });
});

describe("query", () => {
  it("builds a descending keyset page by default", () => {
    expect(
      queryStatement(
        "errtraq",
        { projectId: project },
        {
          receivedAt: "2024-03-01T10:00:01.000Z" as Timestamp,
          eventId: "e5" as EventId,
        },
        10,
      ),
    ).toEqual({
      sql: 'SELECT event FROM lake."errtraq"."events" WHERE project_id = ? AND (received_at, event_id) < (CAST(? AS TIMESTAMPTZ), ?) ORDER BY received_at DESC, event_id DESC LIMIT ?',
      params: ["p1", "2024-03-01T10:00:01.000Z", "e5", 11],
    });
  });
  it("adds issue and half-open range predicates in ascending order", () => {
    const statement = queryStatement(
      "errtraq",
      {
        projectId: project,
        issueId: "i1" as StoredEvent["issueId"],
        from: "2024-03-01T00:00:00.000Z" as Timestamp,
        to: "2024-03-02T00:00:00.000Z" as Timestamp,
        order: "asc",
      },
      undefined,
      2,
    );
    expect(statement.sql).toBe(
      'SELECT event FROM lake."errtraq"."events" WHERE project_id = ? AND issue_id = ? AND received_at >= CAST(? AS TIMESTAMPTZ) AND received_at < CAST(? AS TIMESTAMPTZ) ORDER BY received_at ASC, event_id ASC LIMIT ?',
    );
    expect(statement.params).toEqual([
      "p1",
      "i1",
      "2024-03-01T00:00:00.000Z",
      "2024-03-02T00:00:00.000Z",
      3,
    ]);
  });
  it("never puts caller values into the SQL text", () => {
    const evil = "x' OR '1'='1";
    const statement = queryStatement(
      "errtraq",
      { projectId: evil as ProjectId, issueId: evil as StoredEvent["issueId"] },
      { receivedAt: evil as Timestamp, eventId: evil as EventId },
      1,
    );
    expect(statement.sql).not.toContain("OR '1'");
    expect(statement.params.filter((p) => p === evil)).toHaveLength(4);
  });
  it("prunes a point lookup to the hint day only when given", () => {
    expect(
      getEventStatement("errtraq", project, "e1" as EventId).params,
    ).toEqual(["p1", "e1"]);
    const hinted = getEventStatement(
      "errtraq",
      project,
      "e1" as EventId,
      day("2024-03-01"),
    );
    expect(hinted.sql).toContain("received_at >= CAST(? AS TIMESTAMPTZ)");
    expect(hinted.params).toEqual([
      "p1",
      "e1",
      "2024-03-01T00:00:00.000Z",
      "2024-03-02T00:00:00.000Z",
    ]);
  });
});

describe("housekeeping statements", () => {
  it("binds the project and the exclusive cutoff", () => {
    expect(
      deleteOlderThanStatement(
        "errtraq",
        project,
        "2024-03-01T00:00:00.000Z" as Timestamp,
      ),
    ).toEqual({
      sql: 'DELETE FROM lake."errtraq"."events" WHERE project_id = ? AND received_at < CAST(? AS TIMESTAMPTZ)',
      params: ["p1", "2024-03-01T00:00:00.000Z"],
    });
  });
  it("scopes project deletion to the bound project id", () => {
    const evil = "p1' OR '1'='1";
    const statement = deleteProjectStatement("errtraq", evil as ProjectId);
    expect(statement.sql).toBe(
      'DELETE FROM lake."errtraq"."events" WHERE project_id = ?',
    );
    expect(statement.params).toEqual([evil]);
  });
});

describe("engine settings", () => {
  it("sets the home directory and, in container mode, turns autoinstall and autoload off", () => {
    expect(instanceOptions(settings().engine)).toEqual({
      home_directory: "/tmp/errtraq-duckdb",
    });
    expect(
      instanceOptions(
        settings({
          extensionMode: "preinstalled",
          extensionDirectory: "/opt/duckdb/extensions",
          memoryLimit: "768MB",
          threads: 2,
          homeDirectory: "/tmp/h",
        }).engine,
      ),
    ).toEqual({
      home_directory: "/tmp/h",
      extension_directory: "/opt/duckdb/extensions",
      memory_limit: "768MB",
      threads: "2",
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "false",
    });
  });
  it("builds the S3 secret with optional endpoint, path style and session token", () => {
    const engine = settings({
      s3: { endpoint: "winterbaume:5555", urlStyle: "path", useSsl: false },
    }).engine;
    expect(
      s3SecretSql(engine, "us-east-1", {
        accessKeyId: "a'b",
        secretAccessKey: "s",
        sessionToken: "t",
      }),
    ).toBe(
      "CREATE OR REPLACE SECRET errtraq_s3 (TYPE s3, REGION 'us-east-1', KEY_ID 'a''b', SECRET 's', SESSION_TOKEN 't', ENDPOINT 'winterbaume:5555', URL_STYLE 'path', USE_SSL false)",
    );
    expect(s3SecretSql(settings().engine, "eu-west-1", undefined)).toBe(
      "CREATE OR REPLACE SECRET errtraq_s3 (TYPE s3, REGION 'eu-west-1', URL_STYLE 'vhost', USE_SSL true)",
    );
  });
  it("attaches Lakekeeper without delegation and S3 Tables by endpoint type", () => {
    const lakekeeper = settings();
    expect(attachSql(lakekeeper.catalog, lakekeeper.engine)).toBe(
      "ATTACH 'errtraq' AS lake (TYPE iceberg, ENDPOINT 'http://lk:8181/catalog', AUTHORIZATION_TYPE 'none', ACCESS_DELEGATION_MODE 'none')",
    );
    const s3 = settings(
      { catalogType: "s3_tables" },
      {
        uri: "https://s3tables.us-east-1.amazonaws.com/iceberg",
        warehouse: "arn:aws:s3tables:us-east-1:000000000000:bucket/b",
        auth: { type: "sigv4", region: "us-east-1" },
      },
    );
    expect(attachSql(s3.catalog, s3.engine)).toBe(
      "ATTACH 'arn:aws:s3tables:us-east-1:000000000000:bucket/b' AS lake (TYPE iceberg, ENDPOINT_TYPE s3_tables)",
    );
  });
  it("rejects a missing warehouse, s3_tables without sigv4 and unsupported lakekeeper auth", () => {
    const none = configSchema.parse({ catalog: { uri: "http://lk" } });
    expect(() => attachSql(none.catalog, none.engine)).toThrow(/warehouse/);
    const noSig = settings({ catalogType: "s3_tables" });
    expect(() => attachSql(noSig.catalog, noSig.engine)).toThrow(/sigv4/);
    const gid = settings({}, { auth: { type: "google-id-token" } });
    expect(() => attachSql(gid.catalog, gid.engine)).toThrow(
      /none, bearer or oauth2 only \(auth.type google-id-token\)/,
    );
    const sig = settings({}, { auth: { type: "sigv4", region: "us-east-1" } });
    expect(() => attachSql(sig.catalog, sig.engine)).toThrow(/sigv4\)/);
  });
  it("attaches bearer and oauth2 through the iceberg secret", () => {
    const bearer = settings({}, { auth: { type: "bearer", tokenSecret: "t" } });
    expect(attachSql(bearer.catalog, bearer.engine)).toBe(
      "ATTACH 'errtraq' AS lake (TYPE iceberg, ENDPOINT 'http://lk:8181/catalog', SECRET errtraq_iceberg, ACCESS_DELEGATION_MODE 'none')",
    );
    expect(icebergSecretSql(bearer.catalog, "tok'en")).toBe(
      "CREATE OR REPLACE SECRET errtraq_iceberg (TYPE iceberg, TOKEN 'tok''en')",
    );
    const oauth = settings(
      {},
      {
        auth: {
          type: "oauth2",
          clientId: "cid",
          clientSecretSecret: "s",
          tokenEndpoint: "http://kc/token",
          scope: "lakekeeper",
        },
      },
    );
    expect(attachSql(oauth.catalog, oauth.engine)).toContain(
      "SECRET errtraq_iceberg",
    );
    expect(icebergSecretSql(oauth.catalog, "sec")).toBe(
      "CREATE OR REPLACE SECRET errtraq_iceberg (TYPE iceberg, CLIENT_ID 'cid', CLIENT_SECRET 'sec', OAUTH2_SERVER_URI 'http://kc/token', OAUTH2_SCOPE 'lakekeeper')",
    );
    const bare = settings(
      {},
      { auth: { type: "oauth2", clientId: "c", clientSecretSecret: "s" } },
    );
    expect(icebergSecretSql(bare.catalog, "x")).toBe(
      "CREATE OR REPLACE SECRET errtraq_iceberg (TYPE iceberg, CLIENT_ID 'c', CLIENT_SECRET 'x', OAUTH2_SCOPE 'catalog')",
    );
    expect(() => icebergSecretSql(bare.catalog, undefined)).toThrow(/empty/);
    expect(icebergSecretSql(settings().catalog, "x")).toBeUndefined();
  });
});

describe("erasure statements", () => {
  const before = "2024-03-05T00:00:00.000Z" as Timestamp;
  it("selects reduced keys by their subject column, bounded by project and time", () => {
    const predicate = erasurePredicate(
      project,
      {
        kind: "reduced",
        keys: [
          { field: "email", version: "n1.p1", digest: "d1" },
          { field: "ipAddress", version: "n1.p1", digest: "d2" },
          { field: "userId", version: "n1.p1", digest: "d3" },
          { field: "username", version: "n1.p1", digest: "d4" },
        ],
      },
      before,
    );
    expect(predicate.where).toBe(
      "project_id = ? AND received_at <= CAST(? AS TIMESTAMPTZ) AND (user_email = ? OR user_ip = ? OR user_id = ? OR user_name = ?)",
    );
    expect(predicate.params).toEqual([project, before, "d1", "d2", "d3", "d4"]);
    expect(erasureDeleteStatement("errtraq", predicate).sql).toBe(
      `DELETE FROM lake."errtraq"."events" WHERE ${predicate.where}`,
    );
  });
  it("adds the event ids raw values resolved to, and never puts the plaintext into SQL", () => {
    const raw = "Raw.Subject@example.org";
    const candidates = rawSubjectCandidatesStatement(
      "errtraq",
      project,
      "email",
      before,
    );
    expect(candidates.sql).toBe(
      `SELECT event_id, user_email AS subject FROM lake."errtraq"."events" WHERE project_id = ? AND received_at <= CAST(? AS TIMESTAMPTZ) AND user_email IS NOT NULL`,
    );
    expect(candidates.params).toEqual([project, before]);
    const selector = {
      kind: "reduced" as const,
      keys: [{ field: "email" as const, version: "n1.p1", digest: "d1" }],
      raw: [{ field: "email" as const, value: raw }],
    };
    const predicate = erasurePredicate(project, selector, before, ["e1", "e2"]);
    expect(predicate.where).toBe(
      "project_id = ? AND received_at <= CAST(? AS TIMESTAMPTZ) AND (user_email = ? OR event_id IN (?, ?))",
    );
    expect(predicate.params).toEqual([project, before, "d1", "e1", "e2"]);
    expect(JSON.stringify([candidates, predicate])).not.toContain(raw);
    // Raw ids alone still select; no keys and no ids select nothing.
    expect(
      erasurePredicate(project, { ...selector, keys: [] }, before, ["e1"])
        .where,
    ).toContain("(event_id IN (?))");
    expect(
      erasurePredicate(project, { ...selector, keys: [] }, before).where,
    ).toBe("FALSE");
  });
  it("selects event ids with bound parameters and matches nothing for an empty selector", () => {
    const predicate = erasurePredicate(
      project,
      { kind: "eventIds", eventIds: ["a" as EventId, "b'; DROP" as EventId] },
      before,
    );
    expect(predicate.where).toContain("event_id IN (?, ?)");
    expect(predicate.where).not.toContain("DROP");
    expect(predicate.params.slice(2)).toEqual(["a", "b'; DROP"]);
    expect(
      erasurePredicate(project, { kind: "eventIds", eventIds: [] }, before),
    ).toEqual({ where: "FALSE", params: [] });
    expect(
      erasurePredicate(project, { kind: "reduced", keys: [] }, before).where,
    ).toBe("FALSE");
  });
  it("keeps the erasure records in an append-only table, done before pending", () => {
    expect(ensureErasureTableStatement("errtraq", 3)).toContain(
      `CREATE TABLE lake."errtraq"."erasures"`,
    );
    const record = erasureRecordStatement("errtraq", {
      erasureId: "e1",
      state: "done",
      snapshotId: "7",
      rowsDeleted: 2,
      files: ["s3://b/f"],
    });
    expect(record.params).toEqual(["e1", "done", "7", 2, '["s3://b/f"]']);
    expect(erasureLookupStatement("errtraq", "e1").sql).toContain(
      "ORDER BY state ASC LIMIT 1",
    );
  });
  it("derives the touched files from the delete entries of given snapshots only", () => {
    expect(deletedFilesStatement("errtraq", ["2", "5"]).sql).toContain(
      "m.data_sequence_number IN (2, 5)",
    );
    expect(() => deletedFilesStatement("errtraq", ["2) OR (1"])).toThrow(
      TypeError,
    );
  });
  it("validates the expiry bound and rewrites with one input file as the threshold", () => {
    expect(
      expireSnapshotsStatement(
        "errtraq",
        "2026-11-28T10:00:00.123Z" as Timestamp,
      ).sql,
    ).toBe(
      `CALL iceberg_expire_snapshots(lake."errtraq"."events", older_than := TIMESTAMP '2026-11-28 10:00:00.123')`,
    );
    expect(() =>
      expireSnapshotsStatement("errtraq", "x'); DROP" as Timestamp),
    ).toThrow(TypeError);
    expect(rewriteStatement("errtraq").sql).toBe(
      `CALL iceberg_rewrite_data_files(lake."errtraq"."events", min_input_files := 1)`,
    );
  });
});
