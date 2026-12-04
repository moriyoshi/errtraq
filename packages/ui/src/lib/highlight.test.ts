import { describe, expect, it } from "vitest";
import { languageFor, splitHighlighted } from "./highlight";

describe("languageFor", () => {
  it("maps file extensions", () => {
    expect(languageFor({ filename: "app/main.py" })).toBe("python");
    expect(languageFor({ filename: "src/App.TSX" })).toBe("typescript");
    expect(languageFor({ filename: "lib/x.mjs" })).toBe("javascript");
    expect(languageFor({ filename: "A.kt" })).toBe("kotlin");
    expect(languageFor({ filename: "a.cs" })).toBe("csharp");
    expect(languageFor({ filename: "a.rs" })).toBe("rust");
  });
  it("ignores query strings and fragments", () => {
    expect(languageFor({ filename: "app:///main.js?v=3#x" })).toBe(
      "javascript",
    );
  });
  it("falls back to abs_path when filename has no extension", () => {
    expect(languageFor({ filename: "main", abs_path: "/srv/main.go" })).toBe(
      "go",
    );
  });
  it("falls back to the platform when no path has an extension", () => {
    expect(languageFor({ filename: "<anonymous>" }, "node")).toBe("javascript");
    expect(languageFor({}, "Python")).toBe("python");
    expect(languageFor({ filename: null }, "swift")).toBe("swift");
  });
  it("does not guess when the extension is unknown or the platform is", () => {
    expect(languageFor({ filename: "ext.c" }, "python")).toBeNull();
    expect(languageFor({}, "cocoa")).toBeNull();
    expect(languageFor({})).toBeNull();
  });
});

describe("splitHighlighted", () => {
  it("returns a single line unchanged", () => {
    expect(splitHighlighted('<span class="a">x</span> y')).toEqual([
      '<span class="a">x</span> y',
    ]);
  });
  it("splits plain text", () => {
    expect(splitHighlighted("a\nb")).toEqual(["a", "b"]);
  });
  it("closes and reopens a span that crosses lines", () => {
    expect(splitHighlighted('<span class="c">/* a\n b */</span>\nx')).toEqual([
      '<span class="c">/* a</span>',
      '<span class="c"> b */</span>',
      "x",
    ]);
  });
  it("reopens nested spans in order", () => {
    expect(
      splitHighlighted(
        '<span class="o"><span class="i">a\nb</span> c\nd</span>',
      ),
    ).toEqual([
      '<span class="o"><span class="i">a</span></span>',
      '<span class="o"><span class="i">b</span> c</span>',
      '<span class="o">d</span>',
    ]);
  });
  it("keeps empty lines, also inside a span", () => {
    expect(splitHighlighted("a\n\nb")).toEqual(["a", "", "b"]);
    expect(splitHighlighted('<span class="s">a\n\nb</span>')).toEqual([
      '<span class="s">a</span>',
      '<span class="s"></span>',
      '<span class="s">b</span>',
    ]);
  });
  it("leaves entities alone", () => {
    expect(
      splitHighlighted("a &lt; b &amp;&amp; c &gt; d\n&quot;x&quot;"),
    ).toEqual(["a &lt; b &amp;&amp; c &gt; d", "&quot;x&quot;"]);
  });
});
