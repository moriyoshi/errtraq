import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

// The sqld at ERRTRAQ_TEST_LIBSQL_URL is shared with nothing else here; the lane starts it.
const url = process.env.ERRTRAQ_TEST_LIBSQL_URL;
const enabled = process.env.ERRTRAQ_LIBSQL_WORKERS === "1" && Boolean(url);
// A token for a server that needs one (a real Turso database), and the Worker drops every table:
// a server that is not loopback must be a throwaway, and the owner says so.
const token = process.env.ERRTRAQ_TEST_LIBSQL_TOKEN;
if (
  enabled &&
  !["127.0.0.1", "localhost"].includes(new URL(url).hostname) &&
  process.env.ERRTRAQ_TEST_LIBSQL_WIPE !== "1"
)
  throw new Error(
    "The libSQL Workers lane drops every table in the database: set ERRTRAQ_TEST_LIBSQL_WIPE=1 to run it on a server that is not loopback",
  );

describe.skipIf(!enabled)("libSQL store in workerd", () => {
  it("bundles for Workers and records through sqld over fetch", async () => {
    // The lane runs alone on a fresh CI checkout, where nothing has made the scratch folder yet.
    mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
    const directory = mkdtempSync(
      resolve(".agents-workspace/tmp/libsql-workers-"),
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
          "../../scripts/libsql-workers/entry.ts",
          "--bundle",
          "--platform=browser",
          "--format=esm",
          "--conditions=development",
          `--outfile=${outfile}`,
        ],
        {
          encoding: "utf8",
          // @libsql/client is store-sql's dependency; the entry imports it from the scripts tree.
          env: {
            ...process.env,
            NODE_PATH: resolve("packages/adapters/store-sql/node_modules"),
          },
        },
      );
      expect(build.status, build.stderr).toBe(0);
      mf = new Miniflare({
        modules: true,
        scriptPath: outfile,
        compatibilityDate: "2026-01-01",
        cf: false,
        bindings: {
          LIBSQL_URL: url,
          ...(token ? { LIBSQL_TOKEN: token } : {}),
        },
      });
      const response = await mf.dispatchFetch("http://localhost/");
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.checks).toEqual({
        emptyProjects: 0,
        first: true,
        retry: false,
        raceInserted: 10,
        raceCount: 10,
        casWinners: 1,
        casConflicts: 1,
        groupRejected: true,
        rolledBackEvent: null,
        rolledBackIssue: null,
      });
    } finally {
      await mf?.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});
