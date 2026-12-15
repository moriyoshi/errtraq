import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without declarations
import { startCatalog } from "./archive-catalog.mjs";

let directory = "";
let close: (() => void) | undefined;
afterAll(async () => {
  close?.();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("the harness catalog of the GCP archive lane", () => {
  it("serves the in-memory Iceberg REST catalog and the Lakekeeper management calls over HTTP", async () => {
    await mkdir(resolve(".agents-workspace/tmp"), { recursive: true });
    directory = await mkdtemp(resolve(".agents-workspace/tmp/g7-catalog-"));
    const server = await startCatalog({ directory, bucket: "wh" });
    close = server.close;
    // The service URL carries the `/catalog` prefix; the bundled fake serves `/v1/...`.
    const config = await fetch(`${server.origin}/catalog/v1/config`);
    expect(config.status).toBe(200);
    const bootstrap = await fetch(`${server.origin}/management/v1/bootstrap`, {
      method: "POST",
      body: JSON.stringify({ "accept-terms-of-use": true }),
    });
    expect(bootstrap.status).toBe(200);
    expect(server.catalog.state.management).toHaveLength(1);
  }, 30000);
});
