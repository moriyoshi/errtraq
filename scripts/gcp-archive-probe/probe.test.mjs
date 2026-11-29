import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeCatalog } from "../../packages/adapters/archive-iceberg/src/native/test-support/fake-catalog.ts";
import { MemoryBlobStore } from "../../packages/testing/src/memory-other.ts";
import {
  createScrubber,
  describeLocation,
  describePlan,
  findVendedToken,
  gsLocationMapper,
  loadProbeConfig,
  OPT_IN_VARIABLE,
  parseFlags,
  renderMarkdown,
  runProbe,
} from "./lib.mjs";
import { main } from "./probe.mjs";

const PROJECT = "errtraq-throwaway-1";
const CATALOG = "errtraq-probe-cat";
const BUCKET = "errtraq-probe-bkt";
const real = {
  project: PROJECT,
  catalog: CATALOG,
  bucket: BUCKET,
  disposable: true,
  confirm: `${PROJECT}/${CATALOG}`,
};
const env = { [OPT_IN_VARIABLE]: "1" };
const standIn = {
  ...real,
  "stand-in": true,
  "catalog-uri": "http://catalog.test",
  "storage-endpoint": "http://storage.test",
};
const load = (flags, e = env, phase = "run") =>
  loadProbeConfig(flags, e, phase);

describe("argument parsing", () => {
  it("parses flags, switches and positionals", () => {
    expect(
      parseFlags(["run", "--project", "p", "--disposable", "--auth=metadata"]),
    ).toEqual({
      flags: { project: "p", disposable: true, auth: "metadata" },
      positional: ["run"],
    });
  });
});

describe("the guards refuse before any network call", () => {
  it("accepts the explicit form and derives the warehouse and the user project", () => {
    const config = load(real);
    expect(config).toMatchObject({
      project: PROJECT,
      catalog: CATALOG,
      bucket: BUCKET,
      standIn: false,
      catalogUri: "https://biglake.googleapis.com/iceberg/v1/restcatalog",
      warehouse: `bl://projects/${PROJECT}/catalogs/${CATALOG}`,
      userProject: PROJECT,
      auth: "adc",
      storage: "adc",
      namespace: `probe_${config.runId}`,
    });
  });

  it("refuses without the opt-in variable", () => {
    expect(() => load(real, {})).toThrow(
      /^Refusing: .*ERRTRAQ_GCP_ARCHIVE_PROBE/,
    );
    expect(() => load(real, { [OPT_IN_VARIABLE]: "true" })).toThrow(
      /^Refusing: /,
    );
  });

  it.each([
    ["no --disposable", { ...real, disposable: undefined }, /--disposable/],
    ["no project", { ...real, project: undefined }, /--project/],
    ["a malformed project", { ...real, project: "X" }, /--project/],
    ["no catalog", { ...real, catalog: undefined }, /--catalog/],
    [
      "a catalog without the probe prefix",
      { ...real, catalog: "prod", confirm: `${PROJECT}/prod` },
      /errtraq-probe-/,
    ],
    ["no bucket", { ...real, bucket: undefined }, /--bucket/],
    [
      "a bucket without the probe prefix",
      { ...real, bucket: "prod-data" },
      /errtraq-probe-/,
    ],
    ["no confirmation", { ...real, confirm: undefined }, /--confirm/],
    [
      "a confirmation for another catalog",
      { ...real, confirm: `${PROJECT}/errtraq-probe-other` },
      /--confirm/,
    ],
    [
      "a confirmation for another project",
      { ...real, confirm: `other-project-9/${CATALOG}` },
      /--confirm/,
    ],
    [
      "a catalog that is not a Google host",
      { ...real, "catalog-uri": "https://catalog.example.com/x" },
      /Google/,
    ],
    [
      "a plain http catalog",
      { ...real, "catalog-uri": "http://biglake.googleapis.com/x" },
      /https/,
    ],
    [
      "a storage endpoint on a real run",
      { ...real, "storage-endpoint": "https://storage.example.com" },
      /--stand-in/,
    ],
    ["an unknown auth", { ...real, auth: "key" }, /--auth/],
    ["an unknown storage", { ...real, storage: "hmac" }, /--storage/],
    ["a bad run id", { ...real, "run-id": "Bad Id" }, /--run-id/],
  ])("refuses %s", (_name, flags, message) => {
    expect(() => load(flags)).toThrow(/^Refusing: /);
    expect(() => load(flags)).toThrow(message);
  });

  it("keeps a stand-in and a real run apart", () => {
    expect(load(standIn).standIn).toBe(true);
    expect(() =>
      load({
        ...standIn,
        "catalog-uri": "https://biglake.googleapis.com/iceberg/v1/restcatalog",
      }),
    ).toThrow(/Google host/);
    expect(() =>
      load({
        ...standIn,
        "storage-endpoint": "https://storage.googleapis.com",
      }),
    ).toThrow(/Google host/);
    expect(() => load({ ...standIn, "storage-endpoint": undefined })).toThrow(
      /--storage-endpoint/,
    );
  });

  it("needs the run id of the run a cleanup follows, and knows only two phases", () => {
    expect(() => load(real, env, "cleanup")).toThrow(/--run-id/);
    expect(load({ ...real, "run-id": "abc123" }, env, "cleanup").runId).toBe(
      "abc123",
    );
    expect(() => load({ ...real, "run-id": "abc123" }, env, "observe")).toThrow(
      /unknown phase/,
    );
  });

  it("never reads a credential from a flag", () => {
    const config = load({ ...real, token: "ya29.secret-value" });
    expect(JSON.stringify(config)).not.toContain("ya29");
    expect(JSON.stringify(describePlan(config))).not.toContain("ya29");
  });

  it("main exits 2 on a refusal and 0 on a dry run, sending no request", async () => {
    const quiet = (fn) => {
      const log = console.log;
      const err = console.error;
      console.log = () => {};
      console.error = () => {};
      return fn().finally(() => {
        console.log = log;
        console.error = err;
      });
    };
    const flagsOf = (flags) =>
      Object.entries(flags).flatMap(([k, v]) =>
        v === true ? [`--${k}`] : v === undefined ? [] : [`--${k}`, v],
      );
    expect(await quiet(() => main(["run", ...flagsOf(real)], {}))).toBe(2);
    expect(
      await quiet(() => main(["run", "--dry-run", ...flagsOf(real)], env)),
    ).toBe(0);
  });
});

describe("gs:// location mapping (question 2)", () => {
  const mapper = gsLocationMapper({ bucket: BUCKET });
  const chosen = "gs://errtraq-probe-bkt/probe_ab12cd/events-3f9c1a7e5b2d4a60";

  it("maps a catalog-chosen location with a random suffix, both ways", () => {
    const key = mapper.toKey(`${chosen}/metadata/00001-uuid.metadata.json`);
    expect(key).toBe(
      "probe_ab12cd/events-3f9c1a7e5b2d4a60/metadata/00001-uuid.metadata.json",
    );
    expect(mapper.toLocation(key)).toBe(
      `${chosen}/metadata/00001-uuid.metadata.json`,
    );
  });

  it("keeps odd but legal object names intact", () => {
    for (const key of [
      "a b/c+d=e",
      "ünï/çode/x",
      "a//b/c",
      "ns/t-1/data/x%20y",
    ])
      expect(mapper.toKey(mapper.toLocation(key))).toBe(key);
  });

  it.each([
    ["another bucket", "gs://other-bucket/ns/t/data/x.parquet", /outside/],
    ["the s3 form", "s3://errtraq-probe-bkt/ns/t", /Not a gs location/],
    ["a bucket with no key", "gs://errtraq-probe-bkt", /Not a gs location/],
    [
      "a bucket and a bare slash",
      "gs://errtraq-probe-bkt/",
      /Not a gs location/,
    ],
    ["a bl:// location", "bl://projects/p/catalogs/c", /Not a gs location/],
    ["https", "https://storage.googleapis.com/b/k", /Not a gs location/],
  ])("rejects %s", (_name, location, message) => {
    expect(() => mapper.toKey(location)).toThrow(message);
  });

  it("describeLocation reports the form and shows the s3 mapper cannot cope", () => {
    expect(describeLocation(chosen, BUCKET)).toMatchObject({
      scheme: "gs",
      bucket: BUCKET,
      s3MapperRejects: true,
      roundTrips: true,
      gsMapper: { key: expect.stringContaining("events-3f9c1a7e5b2d4a60") },
    });
    expect(describeLocation("s3://x/y", BUCKET)).toMatchObject({
      scheme: "s3",
      gsMapper: { rejected: expect.stringContaining("Not a gs location") },
    });
    expect(
      describeLocation("gs://elsewhere/ns/t-1", BUCKET).gsMapper.rejected,
    ).toMatch(/outside/);
  });
});

describe("helpers", () => {
  it("finds a vended token key in either place and ignores expiry keys", () => {
    expect(findVendedToken({ config: { "gcs.oauth2.token": "t1" } })).toEqual({
      key: "gcs.oauth2.token",
      value: "t1",
    });
    expect(
      findVendedToken({
        config: { "gcs.oauth2.token-expires-at": "123" },
        "storage-credentials": [
          { prefix: "gs://b", config: { "gcs.oauth2.token": "t2" } },
        ],
      }),
    ).toEqual({ key: "gcs.oauth2.token", value: "t2" });
    expect(findVendedToken({ config: { other: "x" } })).toBeUndefined();
  });

  it("scrubs registered secrets and any access token shape", () => {
    const scrub = createScrubber([]);
    scrub.add("opaque-token-value");
    expect(scrub("a opaque-token-value b ya29.A0-xyz_9 c")).toBe(
      "a *** b *** c",
    );
  });
});

describe("the step logic against the in-memory catalog", () => {
  async function fixture(extra = {}) {
    const dir = await mkdtemp(join(tmpdir(), "gcp-probe-"));
    const fake = fakeCatalog({ bucket: BUCKET });
    // The fake speaks s3://; BigLake speaks gs://.
    const fetchImpl = async (input, init) => {
      const response = await fake.handler(input, {
        ...init,
        headers: init?.headers,
      });
      const text = await response.text();
      return new Response(
        response.status === 204 ? null : text.replaceAll("s3://", "gs://"),
        {
          status: response.status,
          headers: response.headers,
        },
      );
    };
    const blobs = new MemoryBlobStore();
    const config = load({
      ...standIn,
      "run-id": "t0t0",
      commits: "2",
      "state-dir": dir,
      ...extra,
    });
    return { dir, fake, fetchImpl, blobs, config };
  }

  it("runs every step, tidies up after itself and leaves the ledger empty of live objects", async () => {
    const { dir, fake, fetchImpl, blobs, config } = await fixture();
    try {
      const report = await runProbe(config, {
        fetchImpl,
        blobs,
        tokens: { kind: "metadata", get: async () => "ya29.fake-token-value" },
      });
      const status = Object.fromEntries(
        report.steps.map((s) => [s.id, s.status]),
      );
      expect(status).toMatchObject({
        preflight: "ok",
        config: "ok",
        "create-v3": "ok",
        load: "ok",
        vended: "skipped",
        append: "ok",
        "deletion-vector": "ok",
        "hard-erase": "ok",
        bigquery: "skipped",
        "drop-events": "ok",
        "drop-namespace": "ok",
      });
      const load = report.steps.find((s) => s.id === "load");
      expect(load.scheme).toBe("gs");
      expect(load.roundTrips).toBe(true);
      expect(fake.tables.size).toBe(0);
      expect((await blobs.list("", undefined, 10)).items).toEqual([]);
      // No token reaches a report, the wire log or the markdown.
      const text = JSON.stringify(report) + renderMarkdown(report);
      expect(text).not.toContain("fake-token-value");
      const state = JSON.parse(
        await readFile(join(dir, "t0t0.state.json"), "utf8"),
      );
      expect(state.project).toBe(PROJECT);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a bucket that is not empty, before creating anything", async () => {
    const { dir, fake, fetchImpl, blobs, config } = await fixture();
    try {
      await blobs.put("pre-existing", new Uint8Array([1]), { size: 1 });
      await expect(
        runProbe(config, {
          fetchImpl,
          blobs,
          tokens: { get: async () => "t".repeat(12) },
        }),
      ).rejects.toThrow(/^Refusing: .*not empty/);
      expect(fake.tables.size).toBe(0);
      expect((await blobs.list("", undefined, 10)).items).toEqual([
        "pre-existing",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the tables with --keep, and cleanup drops exactly them", async () => {
    const { dir, fake, fetchImpl, blobs, config } = await fixture({
      keep: true,
    });
    try {
      const deps = {
        fetchImpl,
        blobs,
        tokens: { get: async () => "t".repeat(12) },
      };
      await runProbe(config, deps);
      expect(fake.tables.size).toBeGreaterThan(0);
      const cleanup = await runProbe(
        { ...config, phase: "cleanup", keep: false },
        deps,
      );
      expect(fake.tables.size).toBe(0);
      expect(cleanup.steps.map((s) => s.id)).toContain("drop-namespace");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a state file of another project", async () => {
    const { dir, fetchImpl, blobs, config } = await fixture({ keep: true });
    try {
      const deps = {
        fetchImpl,
        blobs,
        tokens: { get: async () => "t".repeat(12) },
      };
      await runProbe(config, deps);
      await expect(
        runProbe(
          { ...config, phase: "cleanup", project: "another-project-9" },
          deps,
        ),
      ).rejects.toThrow(/^Refusing: .*another project/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
