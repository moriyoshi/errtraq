import { afterEach, describe, expect, it } from "vitest";
import {
  assets,
  commit,
  defaultBinary,
  hostTriple,
  prebuiltBinary,
  sourceSha256,
  tag,
} from "./emulator-binary.mjs";

describe("pinned emulator release", () => {
  const saved = process.env.ERRTRAQ_WINTERBAUME_BINARY;
  afterEach(() => {
    if (saved === undefined) delete process.env.ERRTRAQ_WINTERBAUME_BINARY;
    else process.env.ERRTRAQ_WINTERBAUME_BINARY = saved;
  });
  it("pins a tag, a commit and well-formed checksums", () => {
    expect(tag).toBe("winterbaume-server-v0.2.11");
    expect(commit).toBe("a2cfe55250d027f2f13cba1749451cc08f1ec6b9");
    expect(sourceSha256).toBe(
      "e99b8943417408d186cbd60b4cc2af5c475dc3c6bb059072bf4b8dd63d96512e",
    );
    expect(assets["aarch64-apple-darwin"].sha256).toBe(
      "e54b0992b9f78015a923b7c838586799a361e4bc70126e724baea21f5c3d5c46",
    );
    for (const asset of Object.values(assets))
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("lets ERRTRAQ_WINTERBAUME_BINARY override the install location", () => {
    process.env.ERRTRAQ_WINTERBAUME_BINARY = "/custom/winterbaume-server";
    expect(defaultBinary()).toBe("/custom/winterbaume-server");
  });
  it("locates the prebuilt binary under the versioned install directory", () => {
    expect(prebuiltBinary("aarch64-apple-darwin")).toMatch(
      /winterbaume-server-v0\.2\.11\/bin\/winterbaume-server-aarch64-apple-darwin\/winterbaume-server$/,
    );
    expect(["string", "undefined"]).toContain(typeof hostTriple());
  });
});
