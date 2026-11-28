import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fakeCatalog } from "../../packages/adapters/archive-iceberg/src/native/test-support/fake-catalog.ts";
import { MemoryBlobStore } from "../../packages/testing/src/memory-other.ts";
import {
  describePlan,
  loadProbeConfig,
  parseFlags,
  recordingFetch,
  renderMarkdown,
  runProbe,
} from "./lib.mjs";
import { main } from "./probe.mjs";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const BUCKET = "errtraq-probe-test";
const real = {
  account: ACCOUNT,
  bucket: BUCKET,
  disposable: true,
  confirm: `${ACCOUNT}/${BUCKET}`,
  "catalog-uri": `https://catalog.cloudflarestorage.com/${ACCOUNT}/${BUCKET}`,
  warehouse: `${ACCOUNT}_${BUCKET}`,
};
const env = {
  CLOUDFLARE_API_TOKEN: "cf-token-secret-value",
  R2_ACCESS_KEY_ID: "r2-key-id-value",
  R2_SECRET_ACCESS_KEY: "r2-secret-access-value",
};
const standIn = {
  ...real,
  "stand-in": true,
  "catalog-uri": "http://catalog.test",
  "s3-endpoint": "http://s3.test",
};
const load = (flags, e = env, phase = "run") =>
  loadProbeConfig(flags, e, phase);

describe("the guards refuse before any network call", () => {
  it("accepts the explicit real-account form and derives the R2 endpoint itself", () => {
    const config = load(real);
    expect(config).toMatchObject({
      account: ACCOUNT,
      bucket: BUCKET,
      standIn: false,
      s3Endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      s3Region: "auto",
      namespace: `probe_${config.runId}`,
    });
  });

  it.each([
    ["no --disposable", { ...real, disposable: undefined }, /--disposable/],
    [
      "a false-ish --disposable",
      { ...real, disposable: "yes" },
      /--disposable/,
    ],
    ["no account", { ...real, account: undefined }, /--account/],
    ["a malformed account", { ...real, account: "abc" }, /--account/],
    ["no bucket", { ...real, bucket: undefined }, /--bucket/],
    [
      "a bucket without the probe prefix",
      { ...real, bucket: "prod-data", confirm: `${ACCOUNT}/prod-data` },
      /errtraq-probe-/,
    ],
    ["no confirmation", { ...real, confirm: undefined }, /--confirm/],
    [
      "a confirmation for another bucket",
      { ...real, confirm: `${ACCOUNT}/errtraq-probe-other` },
      /--confirm/,
    ],
    [
      "a confirmation for another account",
      { ...real, confirm: `${"f".repeat(32)}/${BUCKET}` },
      /--confirm/,
    ],
    ["no catalog uri", { ...real, "catalog-uri": undefined }, /--catalog-uri/],
    ["no warehouse", { ...real, warehouse: undefined }, /--warehouse/],
    [
      "a catalog that is not Cloudflare",
      { ...real, "catalog-uri": "https://catalog.example.com/x" },
      /Cloudflare/,
    ],
    [
      "a plain http catalog",
      { ...real, "catalog-uri": "http://catalog.cloudflarestorage.com/x" },
      /https/,
    ],
    [
      "an s3 endpoint on a real run",
      { ...real, "s3-endpoint": "https://s3.example.com" },
      /--stand-in/,
    ],
  ])("refuses %s", (_name, flags, message) => {
    expect(() => load(flags)).toThrow(/^Refusing: /);
    expect(() => load(flags)).toThrow(message);
  });

  it("refuses without the secrets in the environment, and never reads them from flags", () => {
    expect(() =>
      load(real, { ...env, CLOUDFLARE_API_TOKEN: undefined }),
    ).toThrow(/CLOUDFLARE_API_TOKEN/);
    expect(() => load(real, { CLOUDFLARE_API_TOKEN: "x".repeat(10) })).toThrow(
      /R2_ACCESS_KEY_ID/,
    );
    expect(() =>
      load(
        { ...real, token: "x" },
        { ...env, CLOUDFLARE_API_TOKEN: undefined },
      ),
    ).toThrow(/CLOUDFLARE_API_TOKEN/);
  });

  it("keeps a stand-in and a real run apart: neither can reach the other's target", () => {
    expect(load(standIn, {}).standIn).toBe(true);
    expect(() =>
      load({ ...standIn, "catalog-uri": real["catalog-uri"] }),
    ).toThrow(/Cloudflare host/);
    expect(() =>
      load({
        ...standIn,
        "s3-endpoint": `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      }),
    ).toThrow(/Cloudflare host/);
    expect(() => load({ ...standIn, "s3-endpoint": undefined })).toThrow(
      /--s3-endpoint/,
    );
  });

  it("needs the run id of the run an observe or cleanup follows", () => {
    expect(() => load(standIn, {}, "observe")).toThrow(/--run-id/);
    expect(() => load(standIn, {}, "cleanup")).toThrow(/--run-id/);
    expect(() =>
      load({ ...standIn, "run-id": "abc123" }, {}, "teardown"),
    ).toThrow(/unknown phase/);
    expect(load({ ...standIn, "run-id": "abc123" }, {}, "cleanup").runId).toBe(
      "abc123",
    );
  });

  it("exits 2 from the CLI on a refusal without touching the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const argv = (flags) =>
        Object.entries(flags).flatMap(([k, v]) =>
          v === undefined
            ? []
            : v === true
              ? [`--${k}`]
              : [`--${k}`, String(v)],
        );
      expect(await main(argv({ ...real, disposable: undefined }), env)).toBe(2);
      expect(await main(["run"], env)).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      error.mockRestore();
    }
  });

  it("prints the plan on --dry-run, without any secret and without the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const argv = Object.entries({ ...real, "dry-run": true }).flatMap(
        ([k, v]) => (v === true ? [`--${k}`] : [`--${k}`, String(v)]),
      );
      expect(await main(argv, env)).toBe(0);
      const printed = log.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(printed).toContain("real Cloudflare account");
      for (const secret of Object.values(env))
        expect(printed).not.toContain(secret);
      expect(fetchSpy).not.toHaveBeenCalled();
      const plan = describePlan(load({ ...real, "dry-run": true }));
      expect(plan.steps.length).toBeGreaterThan(5);
    } finally {
      vi.unstubAllGlobals();
      log.mockRestore();
    }
  });

  it("parses the same flag syntax as the other operator probes", () => {
    expect(parseFlags(["run", "--disposable", "--bucket", "b"])).toEqual({
      flags: { disposable: true, bucket: "b" },
      positional: ["run"],
    });
  });
});

describe("the recorder", () => {
  it("records path, status, timing and rate-limit headers, and scrubs bodies", async () => {
    const wire = [];
    const inner = async () =>
      new Response("secret-token-value too many", {
        status: 429,
        headers: { "retry-after": "3" },
      });
    const fetchImpl = recordingFetch(inner, wire, (t) =>
      t.replace("secret-token-value", "***"),
    );
    await fetchImpl("https://catalog.test/v1/x?y=1", { method: "POST" });
    expect(wire).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/v1/x?y=1",
        status: 429,
        "retry-after": "3",
        body: "*** too many",
      }),
    ]);
  });
});

async function standInRun() {
  const directory = join(
    tmpdir(),
    `r2-probe-test-${Math.random().toString(36).slice(2)}`,
  );
  const fake = fakeCatalog({ bucket: BUCKET });
  const blobs = new MemoryBlobStore();
  const config = (phase) =>
    load(
      {
        ...standIn,
        "run-id": "abc123",
        "state-dir": directory,
        commits: "4",
        events: "4",
      },
      { CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN },
      phase,
    );
  return {
    directory,
    fake,
    blobs,
    config,
    deps: { fetchImpl: fake.handler, blobs },
  };
}

describe("a full run against the in-memory catalog (the offline stand-in)", () => {
  it("runs every step, records the answers, writes only the ledger's objects, and cleans up exactly those", async () => {
    const { directory, fake, blobs, config, deps } = await standInRun();
    try {
      const report = await runProbe(config("run"), deps);
      const byId = Object.fromEntries(report.steps.map((s) => [s.id, s]));
      for (const id of [
        "preflight",
        "config",
        "create-v3",
        "load",
        "append",
        "stale-requirement",
        "commit-validation",
        "deletion-vector",
        "hard-erase",
        "expire",
        "commit-burst",
        "maintenance-state",
      ])
        expect(byId[id], id).toBeDefined();
      expect(report.summary.error).toBe(0);
      expect(byId["create-v3"]).toMatchObject({
        status: "ok",
        formatVersion: 3,
      });
      expect(byId.load).toMatchObject({ locationBucket: BUCKET });
      expect(byId.append).toMatchObject({
        status: "ok",
        customSummaryPreserved: true,
        rowsReadBack: 4,
      });
      expect(byId["stale-requirement"]).toMatchObject({
        status: "ok",
        staleRefStatus: 409,
      });
      // this stand-in does not check what a commit names, and the probe says so
      expect(byId["commit-validation"]).toMatchObject({
        status: "differs",
        accepted: true,
      });
      expect(byId["deletion-vector"]).toMatchObject({
        status: "ok",
        subjectHiddenByNativeReader: true,
      });
      expect(byId.expire).toMatchObject({ status: "ok", hitsAfterExpiry: 0 });
      expect(byId["commit-burst"]).toMatchObject({ failures: 0, appends: 4 });
      // the wire log names every route used, and no secret is in the report
      expect(
        report.wire.some(
          (w) => w.method === "GET" && w.path.startsWith("/v1/config"),
        ),
      ).toBe(true);
      expect(JSON.stringify(report)).not.toContain(env.CLOUDFLARE_API_TOKEN);
      expect(renderMarkdown(report)).toContain("| append |");

      const state = JSON.parse(
        await readFile(join(directory, "abc123.state.json"), "utf8"),
      );
      expect(state).toMatchObject({
        account: ACCOUNT,
        bucket: BUCKET,
        namespace: "probe_abc123",
      });
      expect(state.tables).toEqual(["events", "events_scratch"]);
      expect(state.keys.length).toBeGreaterThan(5);
      // an object the probe did not write (the catalog's own, an operator's) must survive cleanup
      await blobs.put("somebody-else/keep-me.json", new Uint8Array([1]));
      const observed = await runProbe(config("observe"), deps);
      expect(observed.steps.find((s) => s.id === "observe")).toMatchObject({
        status: "ok",
        ledgerObjectsRemovedByTheCatalog: 0,
        objectsTheCatalogWrote: 1,
      });
      const cleaned = await runProbe(config("cleanup"), deps);
      expect(cleaned.summary.error).toBe(0);
      expect((await blobs.list("", undefined, 1000)).items).toEqual([
        "somebody-else/keep-me.json",
      ]);
      expect(fake.tables.size).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses to start in a bucket that already holds objects", async () => {
    const { directory, blobs, config, deps } = await standInRun();
    try {
      await blobs.put("precious/object", new Uint8Array([1]));
      await expect(runProbe(config("run"), deps)).rejects.toThrow(
        /Refusing: bucket .* is not empty/,
      );
      expect((await blobs.list("", undefined, 10)).items).toEqual([
        "precious/object",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses a state file that belongs to another bucket", async () => {
    const { directory, config, deps } = await standInRun();
    try {
      await runProbe(config("run"), deps);
      const other = loadProbeConfig(
        {
          ...standIn,
          bucket: "errtraq-probe-other",
          confirm: `${ACCOUNT}/errtraq-probe-other`,
          "run-id": "abc123",
          "state-dir": directory,
        },
        {},
        "cleanup",
      );
      await expect(runProbe(other, deps)).rejects.toThrow(
        /another account or bucket/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("records a failing step and carries on with the independent ones", async () => {
    const { directory, fake, config, deps } = await standInRun();
    try {
      // a catalog that refuses v3 tables, as one without v3 support would
      const refusing = async (input, init) => {
        if (
          (init?.method ?? "GET") === "POST" &&
          /\/tables$/.test(new URL(String(input)).pathname)
        ) {
          const body = JSON.parse(String(init.body));
          if (body.properties?.["format-version"] === "3")
            return new Response(
              JSON.stringify({
                error: {
                  message: "v3 not supported",
                  type: "BadRequestException",
                  code: 400,
                },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
        }
        return fake.handler(input, init);
      };
      const report = await runProbe(config("run"), {
        ...deps,
        fetchImpl: refusing,
      });
      const byId = Object.fromEntries(report.steps.map((s) => [s.id, s]));
      expect(byId["create-v3"]).toMatchObject({
        status: "error",
        error: { status: 400 },
      });
      expect(byId["create-v2-fallback"]).toMatchObject({ formatVersion: 2 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
