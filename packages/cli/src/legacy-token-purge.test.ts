import type { ActiveStore } from "@moriyoshi/errtraq-core";
import { MemoryActiveStore } from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import {
  formatLegacyTokenReport,
  purgeLegacyTokens,
} from "./legacy-token-purge.js";

const org = { id: "org-1", slug: "acme", name: "Acme" } as never;

describe("purgeLegacyTokens", () => {
  it("reports nothing to purge for a store without legacy token records", async () => {
    const store = new MemoryActiveStore();
    await store.projects.putOrg(org);
    const report = await purgeLegacyTokens(store, {
      orgSlug: "acme",
      execute: true,
    });
    expect(report.supported).toBe(false);
    expect(formatLegacyTokenReport(report)).toContain("Nothing to purge");
  });
  it("rejects an unknown organization", async () => {
    await expect(
      purgeLegacyTokens(new MemoryActiveStore(), {
        orgSlug: "nope",
        execute: false,
      }),
    ).rejects.toThrow('Organization "nope" does not exist');
  });
  it("lists by default and deletes only with execute, passing the organization id", async () => {
    const store = new MemoryActiveStore();
    await store.projects.putOrg(org);
    const purge = vi.fn(async (_org: string, o: { execute: boolean }) => ({
      tokenIds: ["t1", "t2"],
      deleted: o.execute ? 2 : 0,
    }));
    const adapter = Object.assign(store, {
      purgeLegacyTokens: purge,
    }) as ActiveStore;
    const listed = await purgeLegacyTokens(adapter, {
      orgSlug: "acme",
      execute: false,
    });
    expect(purge).toHaveBeenLastCalledWith("org-1", { execute: false });
    expect(formatLegacyTokenReport(listed)).toBe(
      'Legacy API token records for organization "acme": 2\n  t1\n  t2\nNothing deleted. Run again with --execute to delete them.',
    );
    const done = await purgeLegacyTokens(adapter, {
      orgSlug: "acme",
      execute: true,
    });
    expect(purge).toHaveBeenLastCalledWith("org-1", { execute: true });
    expect(formatLegacyTokenReport(done)).toContain(
      "Deleted 2 legacy API token record(s)",
    );
  });
  it("reports an empty result", () => {
    expect(
      formatLegacyTokenReport({
        orgSlug: "acme",
        execute: false,
        supported: true,
        tokenIds: [],
        deleted: 0,
      }),
    ).toContain('no legacy API token records for organization "acme"');
  });
});
