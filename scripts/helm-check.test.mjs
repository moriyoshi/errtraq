import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parseYaml, parseYamlDocuments } from "./helm-yaml.mjs";

describe("helm chart checks", () => {
  // Offline: `helm lint` and `helm template` only. Without helm the script prints SKIP.
  it("lints, renders, asserts, matches the goldens and catches the mutations", () => {
    const result = spawnSync(process.execPath, ["scripts/helm-check.mjs"], {
      encoding: "utf8",
    });
    if (result.stdout.startsWith("SKIP:")) {
      console.log(result.stdout.trim());
      return;
    }
    expect(result.stdout + result.stderr).toContain("helm checks passed");
    expect(result.status).toBe(0);
  }, 120_000);
});

describe("chart yaml reader", () => {
  it("reads block and flow collections, quoted keys and documents", () => {
    expect(
      parseYaml(
        [
          "# comment",
          "a:",
          "  - x: 1",
          '    "y z": [1, "two", three]',
          "  - { k: v, n: [] }",
          "b: {}",
          "c:",
          "- plain",
          'd: "quoted: text"',
        ].join("\n"),
      ),
    ).toEqual({
      a: [
        { x: 1, "y z": [1, "two", "three"] },
        { k: "v", n: [] },
      ],
      b: {},
      c: ["plain"],
      d: "quoted: text",
    });
    expect(parseYamlDocuments("---\na: 1\n---\nb: 2\n")).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
  });
  it("refuses constructs it does not implement", () => {
    expect(() => parseYaml("a: |\n  text")).toThrow();
  });
});
