import type { StackConfig } from "@moriyoshi/errtraq-core";
import { MemoryActiveStore } from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import * as bootstrap from "./deployed-bootstrap.js";
import { withDeployedStore } from "./deployed-token.js";

describe("withDeployedStore", () => {
  it("hands the opened store to the action and always closes it", async () => {
    const store = new MemoryActiveStore();
    const close = vi.fn(async () => {});
    vi.spyOn(bootstrap, "openDeployedStack").mockResolvedValue({
      store,
      close,
    } as never);
    const stack = {} as StackConfig;
    await expect(
      withDeployedStore(stack, {}, async (opened) => {
        expect(opened).toBe(store);
        return 7;
      }),
    ).resolves.toBe(7);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(
      withDeployedStore(stack, {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(close).toHaveBeenCalledTimes(2);
  });
});
