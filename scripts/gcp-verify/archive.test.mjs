import { describe, expect, it } from "vitest";
import { fakeCatalog } from "../../packages/adapters/archive-iceberg/src/native/test-support/fake-catalog.ts";
import {
  MemoryActiveStore,
  MemoryBlobStore,
} from "../../packages/testing/src/index.ts";
import {
  catalogAccess,
  DEFAULT_OVERFLOW_BYTES,
  files,
  fillerOf,
  OVERFLOW_THRESHOLD_BYTES,
  openStore,
  openWarehouseBlobs,
  probeFor,
  read,
  readerOf,
  seed,
  seedEventId,
  seedPayload,
  seedPlan,
  snapshotLine,
  state,
} from "./archive.mjs";
import { PROJECT, routerFetch, testContext } from "./testing.mjs";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const RUN = "abc123";

async function world({ retentionDays = 30, withProject = true } = {}) {
  const store = new MemoryActiveStore();
  const blobs = new MemoryBlobStore();
  if (withProject) {
    await store.projects.putOrg({ id: "org1", slug: "default", name: "d" });
    await store.projects.put({
      id: "7",
      orgId: "org1",
      slug: "default",
      name: "default",
      retentionDays,
    });
  }
  return {
    store,
    blobs,
    deps: { openStore: async () => ({ store, blobs }), now: () => NOW },
  };
}

describe("seed plan", () => {
  it("derives stable 32-hex ids from the run id, the overflow event first", () => {
    const plan = seedPlan({ runId: RUN, count: 3, overflow: true });
    expect(plan.map((item) => item.overflow)).toEqual([true, false, false]);
    expect(plan[0].eventId).toBe(seedEventId(RUN, "overflow"));
    expect(plan[1].eventId).toBe(seedEventId(RUN, 1));
    for (const item of plan) expect(item.eventId).toMatch(/^[0-9a-f]{32}$/);
    expect(seedPlan({ runId: RUN, count: 3, overflow: true })).toEqual(plan);
    expect(
      seedPlan({ runId: "other", count: 1, overflow: false })[0].eventId,
    ).not.toBe(seedPlan({ runId: RUN, count: 1, overflow: false })[0].eventId);
  });
  it("makes an overflow payload past the consumer's threshold and nothing else large", () => {
    const base = {
      runId: RUN,
      eventId: seedEventId(RUN, 0),
      index: 0,
      users: 2,
      receivedAt: "2026-11-04T01:00:00.000Z",
    };
    const small = JSON.stringify(seedPayload(base));
    const large = JSON.stringify(
      seedPayload({ ...base, filler: fillerOf(DEFAULT_OVERFLOW_BYTES) }),
    );
    expect(small.length).toBeLessThan(OVERFLOW_THRESHOLD_BYTES);
    expect(large.length).toBeGreaterThan(OVERFLOW_THRESHOLD_BYTES);
  });
});

describe("archive seed", () => {
  it("writes backdated events through the store, two issues, users split, one overflow blob", async () => {
    const { store, blobs, deps } = await world();
    const { ctx, output } = await testContext({
      fetch: routerFetch([]),
      flags: {
        count: "25",
        "days-ago": "32",
        overflow: true,
        users: "2",
        "run-id": RUN,
      },
      deps,
    });
    await seed(ctx);
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain(
      "PASS seed wrote the events: 25 new, 0 already present",
    );
    expect(output()).toContain("2 issues");
    // Backdated past the 30-day retention, in one UTC day.
    const first = await store.events.get("7", seedEventId(RUN, 1));
    expect(first.receivedAt.slice(0, 10)).toBe("2026-11-04");
    expect(Date.parse(first.receivedAt)).toBeLessThan(NOW - 31 * 86_400_000);
    // The overflow event keeps its payload in the blob store, under the consumer's key.
    const overflow = await store.events.get("7", seedEventId(RUN, "overflow"));
    expect(overflow.payload).toEqual({});
    expect(overflow.payloadBlobKey).toBe(`payloads/7/${overflow.eventId}`);
    const head = await blobs.head(overflow.payloadBlobKey);
    expect(head.size).toBeGreaterThan(OVERFLOW_THRESHOLD_BYTES);
    expect(first.payloadBlobKey).toBeUndefined();
    // Users split across the two ids.
    const users = new Set();
    for (let i = 1; i < 25; i++)
      users.add((await store.events.get("7", seedEventId(RUN, i))).user.id);
    expect([...users].sort()).toEqual(["ga-user-1", "ga-user-2"]);
    const issues = await store.issues.list({
      projectId: "7",
      sort: "count",
      limit: 10,
    });
    expect(issues.items.map((issue) => issue.count).sort()).toEqual([12, 13]);
  });
  it("is idempotent on the event id", async () => {
    const { deps } = await world();
    const flags = { count: "10", "run-id": RUN };
    const first = await testContext({ fetch: routerFetch([]), flags, deps });
    await seed(first.ctx);
    const second = await testContext({ fetch: routerFetch([]), flags, deps });
    await seed(second.ctx);
    expect(second.output()).toContain("0 new, 10 already present");
    expect(second.ctx.report.summary().fail).toBe(0);
  });
  it("refuses rows the project's retention would never archive, unless forced", async () => {
    const { deps } = await world();
    const refused = await testContext({
      fetch: routerFetch([]),
      flags: { count: "1", "days-ago": "30", "run-id": RUN },
      deps,
    });
    await expect(seed(refused.ctx)).rejects.toThrow(
      "Refusing --days-ago 30: the project's retention is 30 days",
    );
    const forced = await testContext({
      fetch: routerFetch([]),
      flags: {
        count: "1",
        "days-ago": "30",
        "force-days": true,
        "run-id": RUN,
      },
      deps,
    });
    await seed(forced.ctx);
    expect(forced.ctx.report.summary().fail).toBe(0);
  });
  it("follows a project's own retention and rejects bad counts and a missing project", async () => {
    const long = await world({ retentionDays: 90 });
    const tooYoung = await testContext({
      fetch: routerFetch([]),
      flags: { count: "1", "days-ago": "32" },
      deps: long.deps,
    });
    await expect(seed(tooYoung.ctx)).rejects.toThrow("91 days");
    const none = await world({ withProject: false });
    const missing = await testContext({
      fetch: routerFetch([]),
      flags: { count: "1" },
      deps: none.deps,
    });
    await expect(seed(missing.ctx)).rejects.toThrow("remote bootstrap");
    const bad = await testContext({
      fetch: routerFetch([]),
      flags: { count: "0" },
      deps: long.deps,
    });
    await expect(seed(bad.ctx)).rejects.toThrow("--count");
  });
  it("prints ids and counts only", async () => {
    const { deps } = await world();
    const { ctx, output } = await testContext({
      fetch: routerFetch([]),
      flags: { count: "5", overflow: true, "run-id": RUN },
      deps,
    });
    await seed(ctx);
    expect(output()).not.toMatch(/ga-user|example\.invalid|xxxxxxxx/);
  });
});

/** An archive table with two snapshots in the fake catalog, and the rows' objects in memory. */
async function archived({ userRows = true } = {}) {
  const { NativeArchiveStore, s3LocationMapper } = await import(
    "../../packages/adapters/archive-iceberg/src/native/index.ts"
  );
  const fake = fakeCatalog({ bucket: "wh" });
  const blobs = new MemoryBlobStore();
  const locations = s3LocationMapper({ bucket: "wh" });
  const store = new NativeArchiveStore({
    catalog: fake.catalog,
    namespace: ["errtraq"],
    blobs,
    locations,
    retry: { sleep: async () => {}, random: () => 0 },
  });
  await store.ensureTable();
  const event = (id, user) => ({
    projectId: "7",
    eventId: id,
    issueId: "i1",
    timestamp: "2026-11-04T01:00:00.000Z",
    receivedAt: "2026-11-04T01:00:00.000Z",
    level: "error",
    tags: {},
    payload: { message: "m" },
    ...(userRows
      ? {
          user: {
            id: `ga-user-${user}`,
            email: `ga-user-${user}@example.invalid`,
          },
        }
      : {}),
  });
  const rows = [
    event("a".repeat(32), 1),
    event("b".repeat(32), 2),
    event("c".repeat(32), 2),
  ];
  await store.append({
    batchId: "one",
    dayRange: ["2026-11-04", "2026-11-04"],
    rows,
  });
  return { fake, blobs, locations, store, rows };
}

describe("archive state", () => {
  const stateWorld = async () => {
    const w = await world();
    await w.store.meta.compareAndSetArchiveState("7", null, {
      projectId: "7",
      version: 0,
      archivedThrough: "2026-11-04T01:00:00.000Z",
      seq: 2,
      lease: { owner: "secret-owner-id", until: "2099-01-01T00:00:00.000Z" },
      batch: {
        id: "b1",
        state: "committed",
        rowCount: 500,
        dayRange: ["2026-11-04", "2026-11-04"],
        maxReceivedAt: "2026-11-04T01:00:00.000Z",
      },
    });
    return w;
  };
  it("prints each project's archive state, the lease without its owner, and the table's snapshots", async () => {
    const w = await stateWorld();
    const { fake } = await archived();
    const headers = [];
    const fetch = routerFetch([
      [
        "*",
        /catalog\.test\/catalog\//,
        (url, init) => {
          headers.push(new Headers(init.headers).get("authorization"));
          return fake.handler(
            url.replace("https://catalog.test/catalog", "http://fake.test"),
            init,
          );
        },
      ],
    ]);
    const { ctx, output } = await testContext({
      fetch,
      outputs: { catalog_url: "https://catalog.test" },
      deps: w.deps,
    });
    await state(ctx);
    const text = output();
    expect(text).toContain("INFO projects: 1");
    expect(text).toContain(
      "project 7: archivedThrough 2026-11-04T01:00:00.000Z, seq 2, version 0, lease live until 2099-01-01T00:00:00.000Z, batch committed (500 rows)",
    );
    expect(text).not.toContain("secret-owner-id");
    expect(text).toContain("INFO archive table: format v3, 1 snapshots");
    expect(text).toMatch(
      /INFO snapshot: \d+ \(seq 1, append\): .*added records 3/,
    );
    // The catalog is called with an ID token of the api service account (the audience is the service URL).
    expect(headers.length).toBeGreaterThan(0);
    expect(new Set(headers)).toEqual(
      new Set([
        `Bearer id-https://catalog.test-gcp-g8-api@${PROJECT}.iam.gserviceaccount.com`,
      ]),
    );
    expect(text).not.toContain("catalog.test");
  });
  it("says an expired lease is expired, and that no table is not a failure", async () => {
    const w = await world();
    await w.store.meta.compareAndSetArchiveState("7", null, {
      projectId: "7",
      version: 0,
      archivedThrough: "1970-01-01T00:00:00.000Z",
      seq: 0,
      lease: { owner: "o", until: "2000-01-01T00:00:00.000Z" },
    });
    const empty = fakeCatalog();
    const { ctx, output } = await testContext({
      fetch: routerFetch([
        [
          "*",
          /./,
          (url, init) =>
            empty.handler(
              url.replace("https://catalog.test/catalog", "http://fake.test"),
              init,
            ),
        ],
      ]),
      outputs: { catalog_url: "https://catalog.test" },
      deps: w.deps,
    });
    await state(ctx);
    expect(output()).toContain("lease expired at 2000-01-01T00:00:00.000Z");
    expect(output()).toContain("INFO archive table: does not exist yet");
    expect(ctx.report.summary().fail).toBe(0);
  });
  it("checks that the seeded hot rows and the overflow blob are gone", async () => {
    const w = await stateWorld();
    const seedCtx = await testContext({
      fetch: routerFetch([]),
      flags: { count: "4", overflow: true, "run-id": RUN },
      deps: w.deps,
    });
    await seed(seedCtx.ctx);
    const catalog = {
      catalog: fakeCatalog().catalog,
      namespace: ["errtraq"],
      table: "events",
    };
    const present = await testContext({
      fetch: routerFetch([]),
      flags: { "check-gone": true, count: "4", overflow: true, "run-id": RUN },
      deps: { ...w.deps, openCatalog: async () => catalog },
    });
    await state(present.ctx);
    expect(present.output()).toContain("FAIL hot row of seeded event 0 gone");
    expect(present.output()).toContain(
      "FAIL overflow blob gone from the blob bucket: 1 objects",
    );
    // The archive deleted the hot rows and the overflow blob.
    const ids = [
      seedEventId(RUN, "overflow"),
      seedEventId(RUN, 1),
      seedEventId(RUN, 2),
      seedEventId(RUN, 3),
    ];
    await w.store.events.deleteBatch("7", ids);
    for (const key of (await w.blobs.list("payloads/", undefined, 10)).items)
      await w.blobs.delete(key);
    const gone = await testContext({
      fetch: routerFetch([]),
      flags: { "check-gone": true, count: "4", overflow: true, "run-id": RUN },
      deps: { ...w.deps, openCatalog: async () => catalog },
    });
    await state(gone.ctx);
    expect(gone.output()).toContain("PASS hot row of seeded event 0 gone");
    expect(gone.output()).toContain(
      "PASS overflow blob gone from the blob bucket",
    );
    expect(gone.ctx.report.summary().fail).toBe(0);
  });
  it("formats a snapshot summary as counts only", () => {
    expect(
      snapshotLine({
        "snapshot-id": "9",
        "sequence-number": 3,
        summary: {
          operation: "overwrite",
          "added-delete-files": "2",
          "deleted-records": "10",
          secret: "x",
        },
      }),
    ).toBe("9 (seq 3, overwrite): added delete files 2, deleted records 10");
  });
});

describe("archive read", () => {
  const SEEDED = seedEventId(RUN, 1);
  const OVERFLOW = seedEventId(RUN, "overflow");
  const api = (overrides = {}) =>
    routerFetch([
      [
        "GET",
        /api\.test\/api\/0\/projects\/default\/default\/issues/,
        (_url, init) =>
          init.headers.authorization === "Bearer api-token-value"
            ? { body: [{ id: "1" }, { id: "2" }] }
            : { status: 401, body: {} },
      ],
      [
        "GET",
        new RegExp(`/events/${SEEDED}$`),
        () => ({
          body: { eventID: SEEDED, dateReceived: "2026-11-04T01:00:01.000Z" },
        }),
      ],
      [
        "GET",
        new RegExp(`/events/${OVERFLOW}$`),
        () =>
          overrides.overflow ?? {
            body: {
              eventID: OVERFLOW,
              extra: { ga_filler: fillerOf(DEFAULT_OVERFLOW_BYTES) },
            },
          },
      ],
    ]);
  const flags = { "run-id": RUN, overflow: true };
  const outputs = { api_url: "https://api.test" };
  it("reads the issue list, an archived event and a whole overflow payload", async () => {
    const { ctx, output } = await testContext({ fetch: api(), flags, outputs });
    await read(ctx);
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain("INFO issue list: 2 issues");
    expect(output()).toContain("PASS overflow payload arrives whole");
    expect(output()).toContain("5 to 7 s");
    expect(output()).not.toContain("xxxxxxxx");
  });
  it("fails a truncated or missing overflow payload", async () => {
    const short = await testContext({
      fetch: api({
        overflow: {
          body: { eventID: OVERFLOW, extra: { ga_filler: "x".repeat(1000) } },
        },
      }),
      flags,
      outputs,
    });
    await read(short.ctx);
    expect(short.output()).toContain(
      "FAIL overflow payload arrives whole: payload filler 1000 characters, expected 210000",
    );
    const missing = await testContext({
      fetch: api({ overflow: { body: { eventID: OVERFLOW } } }),
      flags,
      outputs,
    });
    await read(missing.ctx);
    expect(missing.output()).toContain("payload filler missing");
    const gone = await testContext({
      fetch: api({ overflow: { status: 404, body: {} } }),
      flags,
      outputs,
    });
    await read(gone.ctx);
    expect(gone.output()).toContain("FAIL overflow event answers: HTTP 404");
  });
  it("skips the event reads it has no id for instead of passing them", async () => {
    const { ctx, output } = await testContext({
      fetch: api(),
      flags: { "run-id": undefined },
      outputs,
    });
    await read(ctx);
    expect(output()).toContain("SKIP archived event");
    expect(output()).toContain("SKIP overflow event payload");
  });
});

describe("archive catalog", () => {
  const sa = (name) => `gcp-g8-${name}@${PROJECT}.iam.gserviceaccount.com`;
  const outputs = { catalog_url: "https://catalog.test" };
  /** The invoker gate: Cloud Run answers 403 unless the ID token is a holder's. */
  const gate = (holders, log = []) =>
    routerFetch([
      [
        "GET",
        /catalog\.test\/catalog\/v1\/config/,
        (_url, init) => {
          const token = init.headers?.authorization;
          log.push(token ?? "none");
          return holders.some(
            (who) => token === `Bearer id-https://catalog.test-${who}`,
          )
            ? { body: { defaults: {}, overrides: { prefix: "p" } } }
            : { status: 403, body: {} };
        },
      ],
    ]);
  it("passes when only archive and api are let in and every other identity is refused", async () => {
    const { ctx, output } = await testContext({
      fetch: gate([sa("archive"), sa("api")]),
      outputs,
    });
    await catalogAccess(ctx);
    expect(ctx.report.summary()).toEqual({ pass: 5, fail: 0, skip: 0 });
    expect(output()).toContain(
      "PASS catalog refuses a call with no identity: status 403",
    );
    expect(output()).toContain(
      "PASS catalog answers the gcp-g8-archive identity",
    );
    expect(output()).toContain(
      "PASS catalog refuses the gcp-g8-consumer identity",
    );
  });
  it("fails a gate that is open to the operator, to no one, or to another service", async () => {
    const open = await testContext({
      fetch: gate([sa("archive"), sa("api"), "self", sa("consumer")]),
      outputs,
    });
    await catalogAccess(open.ctx);
    expect(open.output()).toContain(
      "FAIL catalog refuses the operator's own ID token: status 200",
    );
    expect(open.output()).toContain(
      "FAIL catalog refuses the gcp-g8-consumer identity: status 200",
    );
    const shut = await testContext({ fetch: gate([]), outputs });
    await catalogAccess(shut.ctx);
    expect(shut.output()).toContain(
      "FAIL catalog answers the gcp-g8-archive identity: status 403",
    );
  });
  it("retries with the warehouse when the gate let the call in but the config wants one", async () => {
    const log = [];
    const fetch = routerFetch([
      [
        "GET",
        /catalog\.test\/catalog\/v1\/config(\?warehouse=errtraq)?$/,
        (url, init, match) => {
          log.push(url);
          if (init.headers?.authorization === undefined)
            return { status: 403, body: {} };
          const allowed = /archive|api/.test(init.headers.authorization);
          if (!allowed) return { status: 403, body: {} };
          return match[1] ? { body: {} } : { status: 400, body: {} };
        },
      ],
    ]);
    const { ctx, output } = await testContext({ fetch, outputs });
    await catalogAccess(ctx);
    expect(output()).toContain(
      "PASS catalog answers the gcp-g8-archive identity: status 400; with ?warehouse= 200",
    );
  });
  it("reports not run, never passed, when an identity cannot be minted", async () => {
    const { ctx, output } = await testContext({
      fetch: gate([sa("archive"), sa("api")]),
      outputs,
      deps: {
        auth: {
          accessToken: async () => "t",
          idToken: async (audience, options) => {
            if (!options?.as) throw new Error("No ID token source");
            if (options.as === sa("consumer"))
              throw new Error(
                "IAM Credentials generateIdToken was refused (403)",
              );
            return `id-${audience}-${options.as}`;
          },
        },
      },
    });
    await catalogAccess(ctx);
    expect(output()).toContain(
      "SKIP catalog refuses the operator's own ID token: No ID token source",
    );
    expect(output()).toContain(
      "SKIP catalog refuses the gcp-g8-consumer identity",
    );
    expect(ctx.report.summary().fail).toBe(0);
  });
  it("never prints a token or the catalog URL", async () => {
    const { ctx, output } = await testContext({
      fetch: gate([sa("archive"), sa("api")]),
      outputs,
    });
    await catalogAccess(ctx);
    expect(output()).not.toMatch(/id-https|catalog\.test/);
  });
});

describe("archive files", () => {
  const blobsOf = (w) => ({
    openWarehouseBlobs: async () => ({
      blobs: w.blobs,
      locations: w.locations,
    }),
  });
  const run = async (w, flags) => {
    const t = await testContext({
      fetch: routerFetch([]),
      flags,
      deps: {
        openCatalog: async () => ({
          catalog: w.fake.catalog,
          namespace: ["errtraq"],
          table: "events",
        }),
        ...blobsOf(w),
      },
    });
    await files(t.ctx);
    return t;
  };
  it("finds a kept subject and none of an absent one, printing counts only", async () => {
    const w = await archived();
    const { ctx, output } = await run(w, {
      erased: "ga-user-9",
      kept: "ga-user-2",
    });
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain(
      "PASS erased subject 1 absent from the warehouse",
    );
    expect(output()).toMatch(/PASS kept subject 1 still found/);
    expect(output()).toContain("INFO kept subject 1: 1 objects hold it");
    expect(output()).not.toContain("ga-user");
  });
  it("fails while a masked subject's bytes are still in a data file, passes after hardErase and expiry", async () => {
    const w = await archived();
    const subject = await import(
      "../../packages/adapters/archive-iceberg/src/native/index.ts"
    );
    expect(subject.scanTableForSubject).toBeTypeOf("function");
    // Logical erasure of user 1's event: a deletion vector; the bytes stay in the Parquet file.
    const masked = await w.store.deleteWhere({
      erasureId: "e1",
      projectId: "7",
      selector: { kind: "eventIds", eventIds: ["a".repeat(32)] },
      before: "2026-12-01T00:00:00.000Z",
    });
    expect(masked.rowsDeleted).toBe(1);
    const stillThere = await run(w, { erased: "ga-user-1", kept: "ga-user-2" });
    expect(stillThere.output()).toMatch(
      /FAIL erased subject 1 absent from the warehouse: \d+ objects still hold it \(.*parquet rows/,
    );
    // Physical erasure: the touched files are rewritten, then the old snapshots expire.
    await w.store.hardErase({ erasureId: "e1", files: masked.files });
    await w.store.expireSnapshots("2099-01-01T00:00:00.000Z");
    const gone = await run(w, { erased: "ga-user-1", kept: "ga-user-2" });
    expect(gone.output()).toContain(
      "PASS erased subject 1 absent from the warehouse",
    );
    expect(gone.output()).toContain("PASS kept subject 1 still found");
    expect(gone.ctx.report.summary().fail).toBe(0);
  });
  it("fails a kept subject that is not found (the scan would prove nothing)", async () => {
    const w = await archived({ userRows: false });
    const { output } = await run(w, { erased: "ga-user-1", kept: "ga-user-2" });
    expect(output()).toContain("FAIL kept subject 1 still found");
  });
  it("is not run without subjects, and fails an unreadable table", async () => {
    const w = await archived();
    const none = await run(w, {});
    expect(none.output()).toContain("SKIP warehouse files");
    const t = await testContext({
      fetch: routerFetch([]),
      flags: { erased: "x" },
      deps: {
        openCatalog: async () => ({
          catalog: fakeCatalog().catalog,
          namespace: ["errtraq"],
          table: "events",
        }),
        ...blobsOf(w),
      },
    });
    await files(t.ctx);
    expect(t.output()).toContain("FAIL archive table readable");
  });
});

describe("archive entry point", () => {
  it("names the subcommands and rejects an unknown one", () => {
    expect(probeFor("seed").name).toBe("archive seed");
    expect(() => probeFor("nope")).toThrow(
      "known: seed, state, read, catalog, files",
    );
    expect(() => probeFor(undefined)).toThrow("Unknown subcommand");
  });
});

describe("the real blob stores", () => {
  // Regression (GA run, 2026-12-06): the adapter refuses every key when no purposes are
  // delivered, and the seed aborted with "GCS key is outside delivered blob purposes".
  it("may touch overflow payloads and the whole warehouse", async () => {
    const seen = [];
    const fetch = async (input) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ items: [] }), {
        status: String(input).includes("/o/") ? 404 : 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { ctx } = await testContext({ fetch, deps: { fetch } });
    const { blobs } = await openStore(ctx);
    await expect(blobs.head("payloads/1/abc")).resolves.toBeNull();
    const warehouse = await openWarehouseBlobs(ctx);
    await expect(
      warehouse.blobs.list("warehouse/", undefined, 10),
    ).resolves.toBeDefined();
    expect(seen.length).toBe(2);
  });
});

describe("the reading identity", () => {
  it("is the api account or --as, never the operator's impersonation identity", async () => {
    const env = {
      ERRTRAQ_GCP_IMPERSONATE_SA: "operator@example.iam.gserviceaccount.com",
    };
    const { ctx } = await testContext({ env });
    expect(readerOf(ctx)).toBe(ctx.names.serviceAccount("api"));
    const flagged = await testContext({
      env,
      flags: { as: "x@example.iam.gserviceaccount.com" },
    });
    expect(readerOf(flagged.ctx)).toBe("x@example.iam.gserviceaccount.com");
  });
});
