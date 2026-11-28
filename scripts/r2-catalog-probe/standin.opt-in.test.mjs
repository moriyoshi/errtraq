// Opt-in: the probe end to end against the local Lakekeeper and winterbaume stack as the stand-in
// for R2 Data Catalog (`--stand-in`; never a real account). Skips unless ERRTRAQ_LAKEKEEPER_URL is
// set. Same stack as `packages/adapters/archive-iceberg/src/native/matrix.opt-in.test.ts`:
//
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog pnpm exec vitest run scripts/r2-catalog-probe/standin
//
// ERRTRAQ_ARCHIVE_S3_ENDPOINT (default 127.0.0.1:15555) is winterbaume as the host sees it;
// ERRTRAQ_LAKEKEEPER_S3_ENDPOINT (default http://winterbaume:5555) as Lakekeeper sees it.
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadProbeConfig, runProbe } from "./lib.mjs";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
const s3 = process.env.ERRTRAQ_ARCHIVE_S3_ENDPOINT ?? "127.0.0.1:15555";
const inner =
  process.env.ERRTRAQ_LAKEKEEPER_S3_ENDPOINT ?? "http://winterbaume:5555";
vi.setConfig({ testTimeout: 300_000 });

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const fakeAuthorization =
  "AWS4-HMAC-SHA256 Credential=test/20260101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=" +
  "0".repeat(64);

describe.skipIf(!uri)("the probe against Lakekeeper and winterbaume", () => {
  it("runs, observes and cleans up, leaving what it did not write", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const bucket = `errtraq-probe-${suffix}`;
    const warehouse = `probe-${suffix}`;
    expect(
      (
        await fetch(`http://${s3}/${bucket}`, {
          method: "PUT",
          headers: { authorization: fakeAuthorization },
        })
      ).status,
    ).toBeLessThan(300);
    const created = await fetch(
      `${uri.replace(/\/catalog$/, "")}/management/v1/warehouse`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          "warehouse-name": warehouse,
          "storage-profile": {
            type: "s3",
            bucket,
            "key-prefix": "warehouse",
            region: "us-east-1",
            endpoint: inner,
            "path-style-access": true,
            flavor: "s3-compat",
            "sts-enabled": false,
          },
          "storage-credential": {
            type: "s3",
            "credential-type": "access-key",
            "aws-access-key-id": "test",
            "aws-secret-access-key": "test",
          },
        }),
      },
    );
    expect(created.status).toBeLessThan(300);
    const directory = join(tmpdir(), `r2-probe-standin-${suffix}`);
    const flags = {
      account: ACCOUNT,
      bucket,
      disposable: true,
      confirm: `${ACCOUNT}/${bucket}`,
      "stand-in": true,
      "catalog-uri": uri,
      warehouse,
      "s3-endpoint": `http://${s3}`,
      "run-id": suffix,
      "state-dir": directory,
      commits: "5",
      events: "4",
      "append-more": "2",
    };
    const config = (phase) => loadProbeConfig(flags, {}, phase);
    try {
      const run = await runProbe(config("run"));
      const byId = Object.fromEntries(run.steps.map((s) => [s.id, s]));
      expect(
        run.summary.error,
        JSON.stringify(run.steps.filter((s) => s.status === "error")),
      ).toBe(0);
      expect(byId["create-v3"]).toMatchObject({
        status: "ok",
        formatVersion: 3,
      });
      expect(byId.append).toMatchObject({
        status: "ok",
        customSummaryPreserved: true,
      });
      // Lakekeeper enforces the requirement; R2 is what the real run decides
      expect(byId["stale-requirement"]).toMatchObject({
        status: "ok",
        staleRefStatus: 409,
      });
      expect(byId["deletion-vector"]).toMatchObject({
        status: "ok",
        subjectHiddenByNativeReader: true,
      });
      expect(byId.expire).toMatchObject({ hitsAfterExpiry: 0 });
      const observed = await runProbe(config("observe"));
      expect(observed.steps.find((s) => s.id === "observe")).toMatchObject({
        status: "ok",
        maskedRowsResurrected: 0,
      });
      const cleaned = await runProbe(config("cleanup"));
      expect(cleaned.summary.error).toBe(0);
      const state = JSON.parse(
        await readFile(join(directory, `${suffix}.state.json`), "utf8"),
      );
      expect(state.keys.length).toBeGreaterThan(5);
      console.log(
        `stand-in: run ${JSON.stringify(run.summary)}, wire calls ${run.wire.length}`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
