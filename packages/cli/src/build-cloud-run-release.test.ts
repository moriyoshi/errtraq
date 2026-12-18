import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveStack, variable } from "@moriyoshi/errtraq-core";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildStack } from "./build.js";

const repo = process.cwd();
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(resolve(repo, ".agents-workspace/tmp/r2b-cr-test-"));
  vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
  vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(temp, { recursive: true, force: true });
});

it("builds the release role as its own service with the store and blob adapters (R2b)", async () => {
  const base = (await import("../../../stacks/gcp-firestore.js")).default;
  const stack = resolveStack({
    ...Object.fromEntries(Object.entries(base)),
    name: "gcp-fs-release",
    recordMode: "direct",
    platform: cloudRun({
      projectId: "example-project",
      region: "europe-west1",
      image: variable("CLOUD_RUN_IMAGE"),
      roles: ["ingest", "api", "consumer", "cron", "release"],
      releaseUrl: variable("RELEASE_URL"),
    }),
    variables: {
      ...base.variables,
      RELEASE_URL: { type: "string", sensitive: false },
    },
  } as never);
  const output = join(temp, "release-role");
  const manifest = await buildStack(
    stack,
    repo,
    output,
    resolve(repo, "stacks/gcp-firestore-release.ts"),
  );
  expect(Object.keys(manifest.artifacts).sort()).toEqual([
    "api",
    "consumer",
    "cron",
    "ingest",
    "release",
  ]);
  const bundle = await readFile(join(output, "release", "index.mjs"), "utf8");
  // The entry reads the sign-in settings the module delivers; the release origin is the API's alone.
  expect(bundle).toContain("ERRTRAQ_AUTH_CONFIG");
  expect(bundle).toContain("Release adapters are missing");
  // Every function entry carries the flag; only the API acts on it.
  const api = await readFile(join(output, "api", "index.mjs"), "utf8");
  expect(api).toMatch(/releaseElsewhere:\s*\w+\.release\s*===\s*(?:true|!0)/);
  expect(api).toMatch(/releaseUnavailable:\s*\w+\.release\s*!==\s*(?:true|!0)/);
  expect(api).toContain("ERRTRAQ_RELEASE_URL");
}, 120000);
