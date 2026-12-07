import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { locateUiDist } from "./ui-package.js";

describe("locateUiDist", () => {
  it("takes the package's dist/ from the first place that has it", () => {
    const missing = () => {
      throw new Error("Cannot find module");
    };
    expect(
      locateUiDist("/project", [
        missing,
        () => "/cli/node_modules/@moriyoshi/errtraq-ui/package.json",
      ]),
    ).toBe(join("/cli/node_modules/@moriyoshi/errtraq-ui", "dist"));
  });

  it("says which package to add when none has it", () => {
    expect(() =>
      locateUiDist("/project", [
        () => {
          throw new Error("Cannot find module");
        },
      ]),
    ).toThrow(/pnpm add -D @moriyoshi\/errtraq-ui/);
  });

  it("finds the workspace package from the repository", () => {
    const repo = resolve(import.meta.dirname, "../../..");
    expect(locateUiDist(repo)).toBe(join(repo, "packages/ui/dist"));
  });
});
