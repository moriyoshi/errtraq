import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiFileReader } from "@moriyoshi/errtraq-http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HTML = "<!doctype html><title>errtraq</title>";
/**
 * Cases every Node UI file reader must pass: files inside the root are read, and symbolic links,
 * dot-segments and directories that lead out of it, or missing files, are not served.
 */
export function uiFileReaderContract(
  name: string,
  open: (directory: string) => Promise<UiFileReader>,
): void {
  describe(`UI file reader: ${name}`, () => {
    let dir: string;
    let ui: string;
    let outside: string;
    let reader: UiFileReader;
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "errtraq-ui-reader-"));
      ui = join(dir, "dist");
      outside = join(dir, "secret");
      await mkdir(join(ui, "assets"), { recursive: true });
      await mkdir(outside);
      await writeFile(join(ui, "index.html"), HTML);
      await writeFile(join(ui, "assets", "a.js"), "export {};");
      await writeFile(join(outside, "token.txt"), "TOP-SECRET");
      await writeFile(join(dir, "sibling.txt"), "TOP-SECRET");
      await symlink(outside, join(ui, "escape"));
      await symlink(join(outside, "token.txt"), join(ui, "assets", "link.js"));
      reader = await open(ui);
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    it("reads files inside the root with their size", async () => {
      const index = await reader.read("index.html");
      expect(new TextDecoder().decode(index?.body)).toBe(HTML);
      expect(index?.size).toBe(HTML.length);
      expect((await reader.read("assets/a.js"))?.size).toBe(10);
    });
    it("reads only variants declared in a version 2 runtime manifest", async () => {
      await writeFile(join(ui, "assets/a.js.br"), "brotli bytes");
      await writeFile(join(ui, "assets/a.js.gz"), "gzip bytes");
      const old = await open(ui);
      expect(await old.read("assets/a.js", "br")).toBeUndefined();
      await writeFile(
        join(ui, ".errtraq-ui-manifest.json"),
        JSON.stringify({
          version: 2,
          assets: [
            {
              path: "assets/a.js",
              contentHash: "identity-hash",
              encodings: {
                br: { contentHash: "br-hash" },
                gzip: { contentHash: "gzip-hash" },
              },
            },
          ],
        }),
      );
      const built = await open(ui);
      expect(await built.read("assets/a.js")).toMatchObject({
        contentHash: "identity-hash",
      });
      expect(await built.read("assets/a.js", "br")).toMatchObject({
        contentHash: "br-hash",
        size: 12,
      });
      expect(await built.read("assets/a.js", "gzip")).toMatchObject({
        contentHash: "gzip-hash",
        size: 10,
      });
      expect(await built.read("index.html", "br")).toBeUndefined();
      await writeFile(
        join(ui, ".errtraq-ui-manifest.json"),
        JSON.stringify({
          version: 1,
          assets: [
            { path: "assets/a.js", encodings: { br: { contentHash: "old" } } },
          ],
        }),
      );
      expect(await (await open(ui)).read("assets/a.js", "br")).toBeUndefined();
    });
    it("serves nothing for missing paths, directories and escapes", async () => {
      for (const path of [
        "missing.js",
        "assets",
        "escape/token.txt",
        "assets/link.js",
        "../sibling.txt",
        "assets/../../sibling.txt",
      ])
        expect(await reader.read(path), path).toBeUndefined();
    });
    it("refuses a missing directory or one without index.html", async () => {
      await expect(open(join(dir, "nowhere"))).rejects.toThrow(
        "not a directory",
      );
      await expect(open(outside)).rejects.toThrow("no index.html");
    });
  });
}
