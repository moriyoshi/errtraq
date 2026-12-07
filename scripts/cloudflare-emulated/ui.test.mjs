import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  UI_ASSET_HEADERS,
  UI_WORKER_FIRST_ROUTES,
} from "../../packages/platforms/cloudflare/src/stack.ts";
import { checkAssetRouting } from "./ui/asset-checks.mjs";
import { miniflareAssets } from "./ui/environment.mjs";

// Opt-in with the rest of the Miniflare suites (`pnpm test:cloudflare-emulated` sets ERRTRAQ_CF_E2E=1).
describe.skipIf(process.env.ERRTRAQ_CF_E2E !== "1")(
  "the UI as Workers static assets on Miniflare",
  () => {
    let directory;
    let mf;
    let origin;
    beforeAll(async () => {
      mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
      directory = mkdtempSync(resolve(".agents-workspace/tmp/m6h-assets-"));
      const source = resolve(directory, "workers");
      mkdirSync(resolve(source, "assets"), { recursive: true });
      writeFileSync(
        resolve(source, "index.html"),
        "<!doctype html><html><title>x</title></html>",
      );
      writeFileSync(resolve(source, "assets/app-abc123.js"), "export {};");
      // The platform's own constants: the rules the module hands the provider.
      const assets = miniflareAssets(
        {
          headers: UI_ASSET_HEADERS,
          run_worker_first: [...UI_WORKER_FIRST_ROUTES],
          html_handling: "auto-trailing-slash",
          not_found_handling: "none",
        },
        source,
        resolve(directory, "served"),
      );
      mf = new Miniflare({
        modules: true,
        compatibilityDate: "2026-01-01",
        script: (
          await createRequire(resolve("packages/cli/package.json"))(
            "esbuild",
          ).build({
            entryPoints: [
              resolve("scripts/cloudflare-emulated/ui/stub-worker.ts"),
            ],
            bundle: true,
            format: "esm",
            platform: "neutral",
            write: false,
          })
        ).outputFiles[0].text,
        assets,
        // What Terraform renders into the API Worker's variable (ui-shell.tf).
        bindings: {
          ERRTRAQ_UI_SHELL:
            '<!doctype html><html><script type="application/json" id="errtraq-config">{"auth":"token"}</script></html>',
        },
        cf: false,
        port: 0,
        host: "127.0.0.1",
      });
      origin = (await mf.ready).origin;
    }, 60_000);
    afterAll(async () => {
      await mf?.dispose();
      if (directory) rmSync(directory, { recursive: true, force: true });
    });
    it("serves files from the assets, the shell for navigations only, and the Worker's routes first", async () => {
      await checkAssetRouting(origin, "/assets/app-abc123.js");
    });
    it("is why not_found_handling is none: with Worker-first rules Cloudflare's own SPA mode answers a missing script with the shell", async () => {
      // The asset service of this Miniflare release is Cloudflare's: with static routing it skips
      // the Sec-Fetch-Mode check, so the shell would come back as a 200 for any unmatched GET.
      const spa = new Miniflare({
        modules: true,
        compatibilityDate: "2026-01-01",
        script:
          "export default { fetch() { return new Response('worker', { status: 404 }); } }",
        assets: miniflareAssets(
          {
            run_worker_first: [...UI_WORKER_FIRST_ROUTES],
            html_handling: "auto-trailing-slash",
            not_found_handling: "single-page-application",
          },
          resolve(directory, "workers"),
          resolve(directory, "served-spa"),
        ),
        cf: false,
        port: 0,
        host: "127.0.0.1",
      });
      try {
        const { origin: spaOrigin } = await spa.ready;
        const response = await fetch(`${spaOrigin}/assets/missing-0000.js`, {
          headers: { accept: "*/*" },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toMatch(/text\/html/);
      } finally {
        await spa.dispose();
      }
    });
    it("lists exactly the routes the Worker must win", () => {
      expect([...UI_WORKER_FIRST_ROUTES]).toEqual([
        "/",
        "/index.html",
        "/api",
        "/api/*",
        "/_errtraq/*",
      ]);
      expect(UI_ASSET_HEADERS).toContain("frame-ancestors 'none'");
    });
  },
);
