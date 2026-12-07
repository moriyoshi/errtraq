import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  UI_CONFIG_PLACEHOLDER,
  UI_CONNECT_SRC_PLACEHOLDER,
} from "@moriyoshi/errtraq-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildUiAssets,
  UI_IMMUTABLE_CACHE,
  uiCacheControl,
  uiContentType,
  verifyUiAssets,
} from "./ui-build.js";

/** An unrendered shell: the two placeholders the deployment fills. */
const SHELL =
  '<!doctype html><meta content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>';
let temp: string;
beforeAll(async () => {
  await mkdir(resolve(".agents-workspace/tmp"), { recursive: true });
  temp = await mkdtemp(resolve(".agents-workspace/tmp/ui-build-test-"));
});
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});
async function site(name: string): Promise<string> {
  const dir = join(temp, name);
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "index.html"), SHELL);
  await writeFile(join(dir, "assets", "index-abc123.js"), "export {};");
  await writeFile(join(dir, "assets", "index-abc123.css"), "body{}");
  await writeFile(join(dir, "favicon.svg"), "<svg/>");
  return dir;
}

describe("UI build manifest", () => {
  it("assigns content types and the cache rules by path", () => {
    expect(uiContentType("index.html")).toBe("text/html; charset=utf-8");
    expect(uiContentType("assets/a.js")).toBe("text/javascript; charset=utf-8");
    expect(uiContentType("assets/a.woff2")).toBe("font/woff2");
    expect(uiContentType("blob.unknown")).toBe("application/octet-stream");
    expect(uiCacheControl("assets/index-abc.js")).toBe(UI_IMMUTABLE_CACHE);
    expect(UI_IMMUTABLE_CACHE).toBe("public, max-age=31536000, immutable");
    expect(uiCacheControl("index.html")).toBe("no-cache");
    expect(uiCacheControl("favicon.svg")).toBe("no-cache");
  });
  it("copies the files, hashes them and lists them in a sorted manifest", async () => {
    const source = await site("ok");
    const output = join(temp, "out-ok");
    await mkdir(output);
    const manifest = await buildUiAssets(source, output);
    expect(manifest.assets.map((asset) => asset.path)).toEqual([
      "assets/index-abc123.css",
      "assets/index-abc123.js",
      "favicon.svg",
      "index.html",
    ]);
    const index = manifest.assets.find((asset) => asset.path === "index.html");
    expect(index).toEqual({
      path: "index.html",
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-cache",
      contentHash: createHash("sha256").update(SHELL).digest("base64"),
      size: SHELL.length,
    });
    expect(
      await readFile(join(output, "ui/site/assets/index-abc123.js"), "utf8"),
    ).toBe("export {};");
    expect(
      JSON.parse(await readFile(join(output, "ui/manifest.json"), "utf8")),
    ).toEqual(manifest);
    expect(await verifyUiAssets(output)).toEqual(manifest);
    // A rebuild replaces the copy rather than merging with a removed file.
    await rm(join(source, "favicon.svg"));
    const again = await buildUiAssets(source, output);
    expect(again.assets).toHaveLength(3);
    await expect(
      readFile(join(output, "ui/site/favicon.svg")),
    ).rejects.toThrow();
  });
  it("detects a changed, missing or unsafe asset before Terraform is generated", async () => {
    const source = await site("verify");
    const output = join(temp, "out-verify");
    await mkdir(output);
    await buildUiAssets(source, output);
    await writeFile(join(output, "ui/site/index.html"), "<!doctype html>!");
    await expect(verifyUiAssets(output)).rejects.toThrow(
      "UI asset hash mismatch: index.html",
    );
    await rm(join(output, "ui/site/index.html"));
    await expect(verifyUiAssets(output)).rejects.toThrow(
      "UI asset missing: index.html",
    );
    await expect(verifyUiAssets(join(temp, "nowhere"))).rejects.toThrow(
      "UI build manifest not found",
    );
    for (const path of ["../x", "/x", "a//b", "a\\b", ".hidden"]) {
      await mkdir(join(temp, "bad"), { recursive: true });
      await mkdir(join(temp, "bad/ui"), { recursive: true });
      await rm(join(temp, "bad/ui/manifest.json"), { force: true });
      await writeFile(
        join(temp, "bad/ui/manifest.json"),
        JSON.stringify({
          version: 1,
          assets: [
            { path: "index.html", contentHash: "", size: 0 },
            { path, contentHash: "", size: 0 },
          ],
        }),
      );
      await expect(verifyUiAssets(join(temp, "bad")), path).rejects.toThrow(
        /Invalid UI asset path|UI asset missing/,
      );
    }
  });
  it("writes deterministic useful variants and verifies their bytes", async () => {
    const source = await site("compressed");
    await writeFile(
      join(source, "assets/big.js"),
      "const example = 123;\n".repeat(500),
    );
    await writeFile(join(source, "assets/random.js"), randomBytes(4096));
    await writeFile(join(source, "assets/big.png"), Buffer.alloc(4096));
    const a = join(temp, "compressed-a");
    const b = join(temp, "compressed-b");
    const manifest = await buildUiAssets(source, a);
    const again = await buildUiAssets(source, b);
    expect(manifest.version).toBe(2);
    expect(manifest).toEqual(again);
    const asset = manifest.assets.find((item) => item.path === "assets/big.js");
    expect(asset?.encodings?.br).toBeDefined();
    expect(asset?.encodings?.gzip).toBeDefined();
    for (const ext of ["br", "gz"]) {
      const one = await readFile(join(a, `ui/site/assets/big.js.${ext}`));
      expect(one).toEqual(
        await readFile(join(b, `ui/site/assets/big.js.${ext}`)),
      );
      if (ext === "gz") {
        expect([...one.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
        expect(one[3] & 8).toBe(0);
      }
      expect(
        (ext === "br" ? brotliDecompressSync(one) : gunzipSync(one)).toString(),
      ).toContain("const example");
    }
    expect(
      manifest.assets.find((item) => item.path === "assets/random.js")
        ?.encodings,
    ).toBeUndefined();
    expect(
      manifest.assets.find((item) => item.path === "assets/big.png")?.encodings,
    ).toBeUndefined();
    expect(
      manifest.assets.find((item) => item.path === "index.html")?.encodings,
    ).toBeUndefined();
    expect(await verifyUiAssets(a)).toEqual(manifest);
    await writeFile(join(a, "ui/site/assets/big.js.br"), "tampered");
    await expect(verifyUiAssets(a)).rejects.toThrow(/hash mismatch.*big.js.br/);
  });
  it("refuses a missing directory, no index.html, symbolic links and odd names", async () => {
    const output = join(temp, "out-refuse");
    await mkdir(output);
    await expect(buildUiAssets(join(temp, "nowhere"), output)).rejects.toThrow(
      "does not exist",
    );
    const empty = join(temp, "empty");
    await mkdir(empty);
    await expect(buildUiAssets(empty, output)).rejects.toThrow("no index.html");
    const compiled = join(temp, "compiled");
    await mkdir(compiled);
    await writeFile(join(compiled, "index.html"), "<!doctype html>");
    await expect(buildUiAssets(compiled, output)).rejects.toThrow(
      "without the settings placeholders",
    );
    const twice = join(temp, "twice");
    await mkdir(twice);
    await writeFile(
      join(twice, "index.html"),
      `<meta content="${UI_CONNECT_SRC_PLACEHOLDER}">${UI_CONFIG_PLACEHOLDER}${UI_CONFIG_PLACEHOLDER}`,
    );
    await expect(buildUiAssets(twice, output)).rejects.toThrow(
      "each exactly once",
    );
    const linked = await site("linked");
    await symlink(join(temp, "ok"), join(linked, "escape"));
    await expect(buildUiAssets(linked, output)).rejects.toThrow(
      "symbolic link",
    );
    const odd = await site("odd");
    await writeFile(join(odd, "has space.txt"), "x");
    await expect(buildUiAssets(odd, output)).rejects.toThrow("not portable");
    const hidden = await site("hidden");
    await writeFile(join(hidden, ".env"), "x");
    await expect(buildUiAssets(hidden, output)).rejects.toThrow("not portable");
  });
});
