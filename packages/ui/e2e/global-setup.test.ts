import { access } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  closeIdp: vi.fn(async () => {}),
  tempDirectories: [] as string[],
}));

vi.mock("./fake-idp.ts", () => ({
  startFakeIdp: async () => ({ close: mocks.closeIdp }),
}));
vi.mock("./fake-github.ts", () => ({
  startFakeGitHub: async () => {
    throw new Error("GitHub startup failed");
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: async (...args: Parameters<typeof actual.mkdtemp>) => {
      const directory = await actual.mkdtemp(...args);
      mocks.tempDirectories.push(directory);
      return directory;
    },
  };
});

import globalSetup from "./global-setup.ts";

describe("UI test setup", () => {
  it("closes the started provider and removes its temporary directory if later startup fails", async () => {
    await expect(globalSetup()).rejects.toThrow("GitHub startup failed");
    expect(mocks.closeIdp).toHaveBeenCalledOnce();
    expect(mocks.tempDirectories).toHaveLength(1);
    await expect(
      access(mocks.tempDirectories[0] as string),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
