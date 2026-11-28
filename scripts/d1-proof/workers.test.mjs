import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.ERRTRAQ_D1 !== "1")("D1 store in workerd", () => {
  it("bundles for Workers and records through the real binding", async () => {
    const directory = mkdtempSync(
      resolve(".agents-workspace/tmp/m6b2-worker-"),
    );
    const outfile = join(directory, "worker.mjs");
    let mf;
    try {
      const build = spawnSync(
        "pnpm",
        [
          "--filter",
          "@moriyoshi/errtraq-cli",
          "exec",
          "esbuild",
          "../../scripts/d1-proof/workers-entry.mjs",
          "--bundle",
          "--platform=browser",
          "--format=esm",
          "--conditions=development",
          `--outfile=${outfile}`,
        ],
        { encoding: "utf8" },
      );
      expect(build.status, build.stderr).toBe(0);
      mf = new Miniflare({
        modules: true,
        scriptPath: outfile,
        compatibilityDate: "2026-01-01",
        cf: false,
        d1Databases: { DB: "12345678-1234-1234-1234-123456789012" },
      });
      const response = await mf.dispatchFetch("http://localhost/");
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body).toEqual({ first: true, retry: false, count: 1 });
    } finally {
      await mf?.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
