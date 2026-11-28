import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// Test-only SQL, deliberately not wired into any adapter. All SQL is sent through a Worker
// binding: Miniflare's Node-side getD1Database proxy hangs in this environment.
const worker = `export default { async fetch(req, env) {
  const operations = await req.json();
  try {
    const results = await env.DB.batch(operations.map(({sql,args}) => env.DB.prepare(sql).bind(...args)));
    return Response.json({results});
  } catch (error) { return Response.json({error:String(error)}, {status:500}); }
}}`;
const op = (sql, ...args) => ({ sql, args });
const ddl = [
  `CREATE TABLE issues (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, count INTEGER NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, last_id TEXT NOT NULL, status TEXT NOT NULL, resolved_at TEXT)`,
  `CREATE TABLE events (id TEXT PRIMARY KEY, issue TEXT NOT NULL, fingerprint TEXT NOT NULL, ts TEXT NOT NULL, facet TEXT NOT NULL, was_new INTEGER NOT NULL, regressed INTEGER NOT NULL)`,
  `CREATE TABLE hours (issue TEXT NOT NULL, hour TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(issue,hour))`,
  `CREATE TABLE facets (issue TEXT NOT NULL, key TEXT NOT NULL, val TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(issue,key,val))`,
  `CREATE TABLE totals (issue TEXT NOT NULL, key TEXT NOT NULL, distinct_n INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(issue,key))`,
  `CREATE TABLE scoped_events (project TEXT NOT NULL, id TEXT NOT NULL, issue TEXT NOT NULL, PRIMARY KEY(project,id))`,
  `CREATE TABLE scoped_issues (project TEXT NOT NULL, issue TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(project,issue))`,
  `CREATE TRIGGER scoped_apply AFTER INSERT ON scoped_events BEGIN INSERT INTO scoped_issues VALUES(NEW.project,NEW.issue,1) ON CONFLICT(project,issue) DO UPDATE SET n=n+1; END`,
  `CREATE TRIGGER event_fingerprint BEFORE INSERT ON events WHEN NOT EXISTS (SELECT 1 FROM events WHERE id=NEW.id) AND EXISTS (SELECT 1 FROM issues WHERE id=NEW.issue AND fingerprint<>NEW.fingerprint) BEGIN SELECT RAISE(ABORT,'fingerprint mismatch'); END`,
  `CREATE TRIGGER event_apply AFTER INSERT ON events BEGIN
    INSERT INTO issues VALUES(NEW.issue,NEW.fingerprint,1,NEW.ts,NEW.ts,NEW.id,'unresolved',NULL)
    ON CONFLICT(id) DO UPDATE SET count=count+1,first_seen=min(first_seen,NEW.ts),last_id=CASE WHEN NEW.ts>last_seen OR (NEW.ts=last_seen AND NEW.id>last_id) THEN NEW.id ELSE last_id END,last_seen=max(last_seen,NEW.ts),status=CASE WHEN NEW.regressed THEN 'unresolved' ELSE status END,resolved_at=CASE WHEN NEW.regressed THEN NULL ELSE resolved_at END;
    INSERT INTO hours VALUES(NEW.issue,substr(NEW.ts,1,13),1) ON CONFLICT(issue,hour) DO UPDATE SET n=n+1;
    INSERT INTO totals SELECT NEW.issue,j.key,NOT EXISTS(SELECT 1 FROM facets WHERE issue=NEW.issue AND key=j.key AND val=j.value),1 FROM json_each(NEW.facet) j WHERE 1 ON CONFLICT(issue,key) DO UPDATE SET distinct_n=distinct_n+excluded.distinct_n,n=n+1;
    INSERT INTO facets SELECT NEW.issue,j.key,j.value,1 FROM json_each(NEW.facet) j WHERE 1 ON CONFLICT(issue,key,val) DO UPDATE SET n=n+1;
  END`,
  `CREATE TABLE meta (id TEXT PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL)`,
  `CREATE TABLE effects (id TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE keys (id TEXT PRIMARY KEY, project TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`,
  `CREATE UNIQUE INDEX active_key ON keys(project) WHERE revoked=0`,
  `CREATE TABLE bundles (id TEXT PRIMARY KEY, state TEXT NOT NULL, cleanup TEXT, expected INTEGER NOT NULL, cleared INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE markers (id TEXT PRIMARY KEY, bundle TEXT NOT NULL)`,
  `CREATE TRIGGER marker_owner BEFORE INSERT ON markers WHEN EXISTS(SELECT 1 FROM markers WHERE id=NEW.id AND bundle<>NEW.bundle) BEGIN SELECT RAISE(ABORT,'owned'); END`,
];
let mf;
async function batch(operations) {
  const response = await mf.dispatchFetch("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(operations),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body.results;
}
const read = (sql, ...args) => op(sql, ...args);
const record = (
  id,
  issue = "i",
  ts = "2026-01-01T01:00:00Z",
  facet = "x",
  fingerprint = "fp",
) =>
  op(
    `INSERT INTO events SELECT ?,?,?,?,?,NOT EXISTS(SELECT 1 FROM issues WHERE id=?),EXISTS(SELECT 1 FROM issues WHERE id=? AND status='resolved' AND (resolved_at IS NULL OR resolved_at<?)) WHERE 1 ON CONFLICT(id) DO NOTHING RETURNING id,was_new,regressed`,
    id,
    issue,
    fingerprint,
    ts,
    JSON.stringify(typeof facet === "string" ? { browser: facet } : facet),
    issue,
    issue,
    ts,
  );
const enabled = process.env.ERRTRAQ_D1_PROOF === "1";
describe.skipIf(!enabled)("D1 batch feasibility proof", () => {
  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: worker,
      compatibilityDate: "2026-01-01",
      cf: false,
      d1Databases: { DB: "12345678-1234-1234-1234-123456789012" },
    });
    await batch(ddl.map((sql) => op(sql)));
  });
  afterAll(async () => {
    await mf?.dispose();
  });
  beforeEach(async () => {
    await batch(
      [
        "events",
        "issues",
        "hours",
        "facets",
        "totals",
        "scoped_events",
        "scoped_issues",
        "meta",
        "effects",
        "keys",
        "bundles",
        "markers",
      ].map((table) => op(`DELETE FROM ${table}`)),
    );
  });

  it("records a group once, including repeated IDs, timestamps, buckets and facet distinct totals", async () => {
    const operations = [
      record("b", "i", "2026-01-01T02:00:00Z", "red"),
      record("a", "i", "2026-01-01T01:00:00Z", "red"),
      record("a", "i", "2026-01-01T01:00:00Z", "red"),
      record("c", "i", "2026-01-01T02:00:00Z", "blue"),
      read("SELECT * FROM issues"),
      read("SELECT * FROM hours ORDER BY hour"),
      read("SELECT * FROM facets ORDER BY val"),
      read("SELECT * FROM totals"),
    ];
    const result = await batch(operations);
    expect(result.slice(0, 4).map((r) => r.results.length)).toEqual([
      1, 1, 0, 1,
    ]);
    expect(result[0].results[0].was_new).toBe(1);
    expect(result[4].results[0]).toMatchObject({
      count: 3,
      first_seen: "2026-01-01T01:00:00Z",
      last_seen: "2026-01-01T02:00:00Z",
      last_id: "c",
    });
    expect(result[5].results.map((r) => r.n)).toEqual([1, 2]);
    expect(result[6].results.map((r) => [r.val, r.n])).toEqual([
      ["blue", 1],
      ["red", 2],
    ]);
    expect(result[7].results[0]).toMatchObject({ distinct_n: 2, n: 3 });
    const retry = await batch(operations);
    expect(retry.slice(0, 4).map((r) => r.results.length)).toEqual([
      0, 0, 0, 0,
    ]);
    expect(retry[4].results[0].count).toBe(3);
  });
  it("handles regressions and ties in order, and rolls back a failed group", async () => {
    await batch([
      record("seed"),
      op(
        "UPDATE issues SET status='resolved', resolved_at=? WHERE id='i'",
        "2026-01-01T02:00:00Z",
      ),
    ]);
    const r = await batch([
      record("old", "i", "2026-01-01T01:00:00Z"),
      record("new", "i", "2026-01-01T03:00:00Z"),
      record("later", "i", "2026-01-01T04:00:00Z"),
      read("SELECT * FROM issues"),
    ]);
    expect(r.slice(0, 3).map((x) => x.results[0].regressed)).toEqual([0, 1, 0]);
    expect(r[3].results[0]).toMatchObject({
      status: "unresolved",
      count: 4,
      last_id: "later",
    });
    await expect(
      batch([
        record("rollback"),
        record("bad", "i", "2026-01-01T05:00:00Z", "x", "different"),
      ]),
    ).rejects.toThrow();
    const [state] = await batch([
      read("SELECT count(*) AS n FROM events WHERE id='rollback'"),
    ]);
    expect(state.results[0].n).toBe(0);
  });
  it("deduplicates simultaneous batches", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        batch([record("same"), read("SELECT count FROM issues WHERE id='i'")]),
      ),
    );
    expect(results.flatMap((r) => r[0].results).length).toBe(1);
    const [state] = await batch([
      read("SELECT count FROM issues WHERE id='i'"),
    ]);
    expect(state.results[0].count).toBe(1);
  });
  it("rolls back earlier batch statements when a trigger raises ROLLBACK", async () => {
    await batch([
      op(
        "CREATE TRIGGER force_rollback BEFORE INSERT ON events WHEN NEW.id='force-rollback' BEGIN SELECT RAISE(ROLLBACK,'forced'); END",
      ),
    ]);
    try {
      await expect(
        batch([record("before-rollback"), record("force-rollback")]),
      ).rejects.toThrow();
      const [result] = await batch([
        read("SELECT count(*) AS n FROM events WHERE id='before-rollback'"),
      ]);
      expect(result.results[0].n).toBe(0);
    } finally {
      await batch([op("DROP TRIGGER force_rollback")]);
    }
  });
  it("returns the saved issue for a duplicate that proposes a different issue", async () => {
    await batch([record("first", "actual"), record("other", "proposed")]);
    const r = await batch([
      record("first", "proposed", "2026-01-01T01:00:00Z", "x", "different"),
      read(
        "SELECT issues.id,issues.count FROM events JOIN issues ON issues.id=events.issue WHERE events.id=?",
        "first",
      ),
      read("SELECT count FROM issues WHERE id='proposed'"),
    ]);
    expect(r[0].results).toEqual([]);
    expect(r[1].results[0]).toMatchObject({ id: "actual", count: 1 });
    expect(r[2].results[0].count).toBe(1);
  });
  it("deduplicates by project and event ID, independently across projects", async () => {
    const put = (project, id, issue) =>
      op(
        "INSERT INTO scoped_events VALUES(?,?,?) ON CONFLICT(project,id) DO NOTHING RETURNING project,id",
        project,
        id,
        issue,
      );
    const result = await batch([
      put("one", "event", "issue"),
      put("two", "event", "issue"),
      put("one", "event", "other"),
      read("SELECT * FROM scoped_issues ORDER BY project"),
    ]);
    expect(result.slice(0, 3).map((item) => item.results.length)).toEqual([
      1, 1, 0,
    ]);
    expect(result[3].results).toEqual([
      { project: "one", issue: "issue", n: 1 },
      { project: "two", issue: "issue", n: 1 },
    ]);
  });
  it("returns each input's stored issue after the group, without an external read", async () => {
    await batch([record("other", "other")]);
    const items = [
      record("one"),
      record("two"),
      record("one"),
      record("other", "i"),
    ];
    const ids = ["one", "two", "one", "other"];
    const result = await batch([
      ...items,
      ...ids.map((id) =>
        read(
          "SELECT issues.id, issues.count FROM events JOIN issues ON issues.id=events.issue WHERE events.id=?",
          id,
        ),
      ),
    ]);
    expect(result.slice(0, 4).map((r) => r.results.length)).toEqual([
      1, 1, 0, 0,
    ]);
    expect(result.slice(4).map((r) => r.results[0])).toEqual([
      { id: "i", count: 2 },
      { id: "i", count: 2 },
      { id: "i", count: 2 },
      { id: "other", count: 1 },
    ]);
  });
  it("performs CAS and gates its side effect on the winning update", async () => {
    await batch([op("INSERT INTO meta VALUES('x',0,'old')")]);
    const cas = (v) => [
      op(
        "UPDATE meta SET version=1,value=? WHERE id='x' AND version=0 RETURNING version",
        v,
      ),
      op("INSERT INTO effects SELECT ?,? WHERE changes()=1", v, v),
    ];
    const out = await Promise.all([batch(cas("a")), batch(cas("b"))]);
    expect(out.map((r) => r[0].results.length).sort()).toEqual([0, 1]);
    expect(out.map((r) => r[1].meta.changes).sort()).toEqual([0, 1]);
    const [effects] = await batch([read("SELECT * FROM effects")]);
    expect(effects.results).toHaveLength(1);
  });
  it("conditionally creates one active project key and returns it within the transaction", async () => {
    const create = (id) => [
      op(
        "INSERT INTO keys(id,project) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM keys WHERE project=? AND revoked=0) ON CONFLICT DO NOTHING RETURNING id",
        id,
        "p",
        "p",
      ),
      read("SELECT id FROM keys WHERE project=? AND revoked=0", "p"),
    ];
    const result = await Promise.all([
      batch(create("one")),
      batch(create("two")),
    ]);
    expect(result.map((r) => r[0].results.length).sort()).toEqual([0, 1]);
    expect(result[0][1].results).toEqual(result[1][1].results);
  });
  it("patches a current issue in one statement and reports missing rows", async () => {
    await batch([record("seed")]);
    const r = await batch([
      op(
        "UPDATE issues SET status=?,resolved_at=? WHERE id=? RETURNING id,status,resolved_at",
        "resolved",
        "2026-01-02T00:00:00Z",
        "i",
      ),
      op(
        "UPDATE issues SET status=? WHERE id=? RETURNING id",
        "resolved",
        "missing",
      ),
    ]);
    expect(r[0].results[0]).toMatchObject({ id: "i", status: "resolved" });
    expect(r[1].results).toEqual([]);
  });
  it("creates and replays metadata CAS without changing state on a version mismatch", async () => {
    const create = [
      op(
        "INSERT INTO meta(id,version,value) VALUES(?,0,?) ON CONFLICT(id) DO NOTHING RETURNING version",
        "p",
        "one",
      ),
    ];
    expect((await batch(create))[0].results).toHaveLength(1);
    expect((await batch(create))[0].results).toHaveLength(0);
    const [result] = await batch([
      op(
        "UPDATE meta SET version=2,value='bad' WHERE id='p' AND version=1 RETURNING version",
      ),
    ]);
    expect(result.results).toEqual([]);
  });
  it("guards bundle markers and cleanup against conflicting state", async () => {
    await batch([
      op("INSERT INTO bundles VALUES('a','pending',NULL,2,0)"),
      op("INSERT INTO bundles VALUES('b','pending',NULL,1,0)"),
      op("INSERT INTO markers VALUES('x','a')"),
    ]);
    await expect(
      batch([
        op("INSERT INTO markers VALUES('y','b')"),
        op("INSERT INTO markers VALUES('x','b')"),
      ]),
    ).rejects.toThrow();
    const [missing] = await batch([read("SELECT * FROM markers WHERE id='y'")]);
    expect(missing.results).toEqual([]);
    const [early] = await batch([
      op(
        "UPDATE bundles SET state='active' WHERE id='a' AND state='pending' AND cleanup IS NULL AND expected=(SELECT count(*) FROM markers WHERE bundle='a') RETURNING id",
      ),
    ]);
    expect(early.results).toEqual([]);
    await batch([
      op("INSERT INTO markers VALUES('z','a')"),
      op(
        "UPDATE bundles SET cleanup='claim' WHERE id='a' AND state='pending' AND cleanup IS NULL",
      ),
      op(
        "DELETE FROM markers WHERE bundle='a' AND EXISTS(SELECT 1 FROM bundles WHERE id='a' AND cleanup='claim')",
      ),
      op("UPDATE bundles SET cleared=1 WHERE id='a' AND cleanup='claim'"),
      op("DELETE FROM bundles WHERE id='a' AND cleanup='claim' AND cleared=1"),
    ]);
    const state = await batch([
      read("SELECT * FROM bundles WHERE id='a'"),
      read("SELECT * FROM markers WHERE bundle='a'"),
    ]);
    expect(state.map((r) => r.results.length)).toEqual([0, 0]);
  });
  it("creates bundles idempotently, detects conflicting metadata, and claims cleanup once", async () => {
    const begin = (size) => [
      op(
        "INSERT INTO bundles VALUES('a','pending',NULL,?,0) ON CONFLICT(id) DO NOTHING RETURNING id",
        size,
      ),
      read("SELECT * FROM bundles WHERE id='a'"),
    ];
    const first = await batch(begin(2));
    expect(first[0].results).toHaveLength(1);
    const replay = await batch(begin(2));
    expect(replay[0].results).toHaveLength(0);
    expect(replay[1].results[0].expected).toBe(2);
    const conflict = await batch(begin(3));
    expect(conflict[0].results).toHaveLength(0);
    expect(conflict[1].results[0].expected).not.toBe(3);
    const claim = (token) => [
      op(
        "UPDATE bundles SET cleanup=coalesce(cleanup,?) WHERE id='a' AND state='pending' RETURNING cleanup",
        token,
      ),
    ];
    const [a, b] = await Promise.all([batch(claim("A")), batch(claim("B"))]);
    expect(a[0].results[0].cleanup).toBe(b[0].results[0].cleanup);
  });
  it("activates only an exact manifest set and keeps pending bundles out of direct delete", async () => {
    await batch([
      op("INSERT INTO bundles VALUES('a','pending',NULL,2,0)"),
      op("INSERT INTO markers VALUES('x','a')"),
      op("INSERT INTO markers VALUES('y','a')"),
    ]);
    const activate = (ids) =>
      op(
        "UPDATE bundles SET state='active' WHERE id='a' AND state='pending' AND cleanup IS NULL AND expected=(SELECT count(*) FROM markers WHERE bundle='a') AND expected=(SELECT count(*) FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM markers WHERE bundle='a' AND id=j.value)) RETURNING id",
        JSON.stringify(ids),
        JSON.stringify(ids),
      );
    expect((await batch([activate(["x", "z"])]))[0].results).toHaveLength(0);
    expect(
      (
        await batch([
          op(
            "DELETE FROM bundles WHERE id='a' AND state<>'pending' RETURNING id",
          ),
        ])
      )[0].results,
    ).toHaveLength(0);
    expect((await batch([activate(["x", "y"])]))[0].results).toHaveLength(1);
    const deleted = await batch([
      op(
        "DELETE FROM markers WHERE bundle='a' AND EXISTS(SELECT 1 FROM bundles WHERE id='a' AND state='active')",
      ),
      op("DELETE FROM bundles WHERE id='a' AND state='active' RETURNING id"),
    ]);
    expect(deleted[1].results).toHaveLength(1);
    expect(
      (await batch([read("SELECT * FROM markers WHERE bundle='a'")]))[0]
        .results,
    ).toEqual([]);
  });
  it("handles a ten-record transaction within the documented per-statement limits", async () => {
    const statements = Array.from({ length: 10 }, (_, i) =>
      record(
        `event-${i}`,
        "i",
        `2026-01-01T${String(i).padStart(2, "0")}:00:00Z`,
        Object.fromEntries(
          Array.from({ length: 7 }, (_, key) => [`key-${key}`, `value-${i}`]),
        ),
      ),
    );
    expect(Math.max(...statements.map((s) => s.args.length))).toBe(8);
    expect(
      Math.max(
        ...statements.map((s) => new TextEncoder().encode(s.sql).length),
      ),
    ).toBeLessThan(100000);
    const result = await batch([
      ...statements,
      read("SELECT count FROM issues WHERE id='i'"),
      read("SELECT count(*) AS n FROM facets"),
      read("SELECT count(*) AS n FROM totals WHERE distinct_n=10 AND n=10"),
    ]);
    expect(result.at(-3).results[0].count).toBe(10);
    expect(result.at(-2).results[0].n).toBe(70);
    expect(result.at(-1).results[0].n).toBe(7);
  });
});
