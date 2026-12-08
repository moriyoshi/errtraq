import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Offline guard: a mutation whose `find` text drifted out of its module would make
// `pnpm infra:mutate` abort hours into a run, so check the anchors here.
const root = resolve(import.meta.dirname, "..");
const occurrences = (source, text) => source.split(text).length - 1;

describe("infra mutations", () => {
  const files = readdirSync(resolve(root, "scripts")).filter((name) =>
    /^infra-mutations(?:-[a-z0-9-]+)?\.json$/.test(name),
  );
  for (const name of files) {
    const mutations = JSON.parse(
      readFileSync(resolve(root, "scripts", name), "utf8"),
    );
    it(`${name}: every find occurs exactly once in its module file`, () => {
      const bad = [];
      for (const item of mutations) {
        if (!item.module) continue;
        const path = resolve(
          root,
          "infra/modules",
          item.provider ?? "aws",
          item.module,
          item.file,
        );
        const count = occurrences(readFileSync(path, "utf8"), item.find);
        if (count !== 1) bad.push(`${item.id}: ${count} matches in ${path}`);
      }
      expect(bad).toEqual([]);
    });
  }
  it("mutation ids are unique", () => {
    const ids = files.flatMap((name) =>
      JSON.parse(readFileSync(resolve(root, "scripts", name), "utf8")).map(
        (item) => item.id,
      ),
    );
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });
});

describe("helm mutations", () => {
  const mutations = JSON.parse(
    readFileSync(resolve(root, "scripts/helm-mutations.json"), "utf8"),
  );
  it("every find occurs in its chart file", () => {
    const bad = mutations
      .filter(
        (item) =>
          !readFileSync(
            resolve(root, "infra/helm/errtraq", item.file),
            "utf8",
          ).includes(item.find),
      )
      .map((item) => item.name);
    expect(bad).toEqual([]);
  });
});
