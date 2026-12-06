import { it } from "vitest";
import { assertStackHelper } from "../../../../scripts/adapter-stack-check.js";
import { memoryBlob } from "./stack.js";

it("validates the stack helper without importing runtime code", async () => {
  await assertStackHelper(
    memoryBlob({}),
    new URL("./stack.ts", import.meta.url),
  );
});
