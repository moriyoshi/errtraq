import { out } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { infra } from "./stack.js";

describe("GCS blob deployment descriptor", () => {
  it("declares the cron purpose for every capability, each from its own policy output", () => {
    expect(infra.resources.cron).toEqual(out("bucket_id"));
    for (const capability of ["read", "write", "delete", "list"]) {
      expect(infra.capabilities[capability]?.cron).toEqual(
        out("policies", capability, "cron"),
      );
      // The cron document is prefix-conditioned in the module; it is never the primary one.
      expect(infra.capabilities[capability]?.cron).not.toEqual(
        infra.capabilities[capability]?.primary,
      );
    }
  });
});
