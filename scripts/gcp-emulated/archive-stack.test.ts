import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const scratch: string[] = [];
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  for (const path of scratch) await rm(path, { recursive: true, force: true });
});

async function load() {
  vi.stubEnv("ERRTRAQ_GCP_EMULATOR_GCS_ENDPOINT", "http://127.0.0.1:4443");
  vi.resetModules();
  const core = await import("@moriyoshi/errtraq-core");
  return { core, stack: (await import("./archive-stack.js")).default };
}

describe("gcp-emulated archive test stack", () => {
  it("validates, with the archive and the ingest consumer in services of their own", async () => {
    const { core, stack } = await load();
    const view = core.deriveDeployment(stack);
    expect(view.functions.map((fn) => fn.id).sort()).toEqual([
      "api",
      "archive",
      "shared",
    ]);
    const archive = view.functions.find((fn) => fn.id === "archive");
    expect(archive?.roles).toEqual(["archive"]);
    // The names `archive-e2e.mjs` supplies to the archive service.
    const names = archive?.envBindings.map((b) => b.binding.name) ?? [];
    for (const name of [
      "ERRTRAQ_ARCHIVE_CATALOG_URI",
      "ERRTRAQ_ARCHIVE_WAREHOUSE",
      "ERRTRAQ_ARCHIVE_BUCKET",
      "ERRTRAQ_ARCHIVE_KEY_PREFIX",
      "ERRTRAQ_QUEUE_ARCHIVE_PROJECT_TOPIC",
      "ERRTRAQ_QUEUE_SOURCE_ARCHIVE_PROJECT",
    ])
      expect(names).toContain(name);
    expect(
      view.triggers.some(
        (t) =>
          t.kind === "queue" &&
          t.functionId === "archive" &&
          t.physical === "archive_project",
      ),
    ).toBe(true);
    expect(
      view.triggers.some(
        (t) =>
          t.kind === "cron" &&
          t.functionId === "archive" &&
          t.name === "archive-planner",
      ),
    ).toBe(true);
    // Push authentication is off, which only the loopback emulator guard makes safe.
    expect(stack.queue.config).toMatchObject({
      mode: "per-topic",
      pushAuth: "none",
    });
  });

  it("builds three services whose entries run the GCS archive unmodified", async () => {
    const { stack } = await load();
    const { buildStack } = await import("../../packages/cli/src/build.js");
    await mkdir(resolve(".agents-workspace/tmp"), { recursive: true });
    const out = await mkdtemp(
      resolve(".agents-workspace/tmp/g7-archive-build-"),
    );
    scratch.push(out);
    await buildStack(
      stack as never,
      process.cwd(),
      out,
      resolve("scripts/gcp-emulated/archive-stack.ts"),
    );
    expect((await readdir(out)).filter((n) => !n.includes(".")).sort()).toEqual(
      expect.arrayContaining(["api", "archive", "shared"]),
    );
  }, 60000);
});

describe("the archive e2e imports", () => {
  it("resolves the runtime entry the archive service loads", async () => {
    const gcp = await import("@moriyoshi/errtraq-archive-iceberg/gcp");
    expect(typeof gcp.create).toBe("function");
  });
});
