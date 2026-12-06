import { describe, expect, it } from "vitest";
import { basePathOf } from "./base";

describe("basePathOf", () => {
  it("is empty at the root and for relative bases", () => {
    expect(basePathOf("/")).toBe("");
    expect(basePathOf("")).toBe("");
    expect(basePathOf(undefined)).toBe("");
    expect(basePathOf("./")).toBe("");
  });
  it("drops the trailing slash of a sub-path", () => {
    expect(basePathOf("/demo/app/")).toBe("/demo/app");
    expect(basePathOf("/demo/app")).toBe("/demo/app");
  });
});
