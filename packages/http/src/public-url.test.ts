import { describe, expect, it } from "vitest";
import { publicApiOrigin, publicRequestUrl } from "./public-url.js";

describe("publicRequestUrl", () => {
  it("replaces the request origin, port included", () => {
    expect(
      publicRequestUrl(
        "http://127.0.0.1:8787/api/0/issues/?cursor=x",
        "https://errors.example",
      ).toString(),
    ).toBe("https://errors.example/api/0/issues/?cursor=x");
    expect(
      publicRequestUrl(
        "https://fn.example/api/0/",
        "https://errors.example:8443",
      ).toString(),
    ).toBe("https://errors.example:8443/api/0/");
  });
  it("keeps the request URL without a configured origin", () => {
    expect(publicRequestUrl("http://127.0.0.1:8787/a").toString()).toBe(
      "http://127.0.0.1:8787/a",
    );
  });
  it("accepts origins only", () => {
    expect(publicApiOrigin("https://errors.example/")).toBe(
      "https://errors.example",
    );
    expect(() => publicApiOrigin("https://errors.example/path")).toThrow();
  });
});
