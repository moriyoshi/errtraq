import {
  type ArtifactBundle,
  type ArtifactBundleId,
  ArtifactBundleService,
  BUNDLE_ORPHAN_SWEEP_CURSOR_KEY,
  bootstrapProject,
  bundleDebugIdsDigest,
  type ReleaseId,
  runBundleCleanup,
  sweepOrphanBundleBlobs,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore, MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const HOUR = 60 * 60 * 1000;
const sum = (n: number) => n.toString(16).padStart(40, "0");
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

async function setup() {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const blobs = new MemoryBlobStore();
  const boot = await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "one",
  });
  const project = boot.project.id;
  const at = (ms: number) =>
    toTimestamp(new Date(Date.parse(clock.now()) + ms));
  const bundleKey = (n: number) => `artifacts/bundles/${project}/${sum(n)}`;
  const manifestKey = (n: number, expiresIn: number) =>
    `artifacts/manifests/${project}/${sum(n)}/${at(expiresIn)}`;
  const put = (key: string) => blobs.put(key, new Uint8Array([1]));
  /** A row for checksum n whose manifest is `manifestKey`; active when `activate`. */
  async function row(
    n: number,
    key: string,
    expiresIn: number,
    activate: boolean,
  ) {
    const debugId = `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
    const manifest = {
      blobKey: key,
      digest: await bundleDebugIdsDigest([debugId]),
      debugIdCount: 1,
    };
    const bundle: ArtifactBundle = {
      id: sum(n) as ArtifactBundleId,
      projectId: project,
      releaseId: "unreleased" as ReleaseId,
      blobKey: bundleKey(n),
      state: "pending",
      manifest,
      pendingExpiresAt: at(expiresIn),
    };
    await store.releases.beginBundle(bundle, manifest);
    if (activate) {
      await store.releases.putBundleDebugIds(
        project,
        bundle.id,
        [debugId],
        [debugId],
      );
      await store.releases.verifyAndActivateBundle(project, bundle.id, [
        debugId,
      ]);
    }
    return bundle;
  }
  const sweep = (
    limits?: Parameters<typeof sweepOrphanBundleBlobs>[2],
    log = logger(),
  ) =>
    sweepOrphanBundleBlobs(
      { releases: store.releases, blobs, logger: log },
      clock.now(),
      limits,
    );
  const exists = async (key: string) => (await blobs.head(key)) !== null;
  return {
    store,
    clock,
    blobs,
    project,
    at,
    bundleKey,
    manifestKey,
    put,
    row,
    sweep,
    exists,
  };
}

describe("orphan bundle blob sweep", () => {
  it("sweeps an orphan manifest only after its expiry plus the margin", async () => {
    const t = await setup();
    const key = t.manifestKey(1, HOUR);
    await t.put(key);
    // Expiry in the future, then just expired: within the margin.
    expect((await t.sweep()).deletedManifests).toBe(0);
    t.clock.advance(HOUR + 1000);
    expect((await t.sweep()).deletedManifests).toBe(0);
    expect(await t.exists(key)).toBe(true);
    t.clock.advance(HOUR);
    const result = await t.sweep();
    expect(result).toMatchObject({
      examined: 1,
      deletedManifests: 1,
      skipped: 0,
    });
    expect(await t.exists(key)).toBe(false);
  });

  it("keeps the manifest an active or pending row names, sweeps a stale sibling", async () => {
    const t = await setup();
    const active = t.manifestKey(1, HOUR);
    const stale = t.manifestKey(1, HOUR / 2);
    const pending = t.manifestKey(2, HOUR);
    await t.put(active);
    await t.put(stale);
    await t.put(pending);
    await t.row(1, active, HOUR, true);
    await t.row(2, pending, HOUR, false);
    t.clock.advance(5 * HOUR);
    const result = await t.sweep();
    expect(result.deletedManifests).toBe(1);
    expect(await t.exists(active)).toBe(true);
    expect(await t.exists(pending)).toBe(true);
    expect(await t.exists(stale)).toBe(false);
  });

  it("keeps a bundle file whose manifest exists, then sweeps it once the manifest is gone", async () => {
    const t = await setup();
    const manifest = t.manifestKey(1, HOUR);
    await t.put(manifest);
    await t.put(t.bundleKey(1));
    // Manifest within the margin: both stay.
    expect(await t.sweep()).toMatchObject({
      deletedManifests: 0,
      deletedBundles: 0,
    });
    expect(await t.exists(t.bundleKey(1))).toBe(true);
    t.clock.advance(3 * HOUR);
    expect(await t.sweep()).toMatchObject({
      deletedManifests: 1,
      deletedBundles: 1,
    });
    expect(await t.exists(t.bundleKey(1))).toBe(false);
  });

  it("keeps bundle files of pending and active rows", async () => {
    const t = await setup();
    await t.put(t.bundleKey(1));
    await t.put(t.bundleKey(2));
    // Rows whose manifest keys are absent from the store: only the row protects the files.
    await t.row(1, t.manifestKey(1, HOUR), HOUR, false);
    await t.row(2, t.manifestKey(2, HOUR), HOUR, true);
    t.clock.advance(10 * HOUR);
    expect(await t.sweep()).toMatchObject({ deletedBundles: 0 });
    expect(await t.exists(t.bundleKey(1))).toBe(true);
    expect(await t.exists(t.bundleKey(2))).toBe(true);
  });

  it("ends clean after a deleteBundle whose blob deletes failed", async () => {
    const t = await setup();
    const key = t.manifestKey(1, HOUR);
    await t.put(key);
    await t.put(t.bundleKey(1));
    await t.row(1, key, HOUR, true);
    const failing = Object.create(t.blobs) as MemoryBlobStore;
    failing.delete = async () => {
      throw new Error("delete failed");
    };
    const service = new ArtifactBundleService({
      blobs: failing,
      releases: t.store.releases,
      clock: t.clock,
      ids: new DeterministicIdGen(),
    } as never);
    await expect(
      service.deleteBundle(t.project, sum(1) as ArtifactBundleId),
    ).rejects.toThrow();
    // A retry sees no row and cleans nothing.
    expect(
      await service.deleteBundle(t.project, sum(1) as ArtifactBundleId),
    ).toBe("absent");
    expect(await t.exists(key)).toBe(true);
    t.clock.advance(3 * HOUR);
    await t.sweep();
    expect(await t.exists(key)).toBe(false);
    expect(await t.exists(t.bundleKey(1))).toBe(false);
  });

  it("skips keys it cannot parse and never deletes them", async () => {
    const t = await setup();
    const keys = [
      `artifacts/bundles/${t.project}/not-a-checksum`,
      `artifacts/bundles/${t.project}/${sum(1)}/extra`,
      `artifacts/manifests/${t.project}/${sum(1)}/not-a-time`,
      `artifacts/manifests/${t.project}/legacy`,
    ];
    for (const key of keys) await t.put(key);
    t.clock.advance(100 * HOUR);
    const result = await t.sweep();
    expect(result).toMatchObject({
      skipped: 4,
      deletedManifests: 0,
      deletedBundles: 0,
    });
    for (const key of keys) expect(await t.exists(key)).toBe(true);
  });

  it("is bounded per run and resumes from its persisted cursor, lapping when done", async () => {
    const t = await setup();
    for (let n = 1; n <= 5; n++) await t.put(t.manifestKey(n, -10 * HOUR));
    for (let n = 6; n <= 8; n++) await t.put(t.bundleKey(n));
    const limits = { maxKeys: 3, maxDeletes: 100, pageSize: 2 };
    let deleted = 0;
    let runs = 0;
    for (; runs < 10; runs++) {
      const r = await t.sweep(limits);
      deleted += r.deletedManifests + r.deletedBundles;
      expect(r.examined).toBeLessThanOrEqual(3);
      if (!r.stopped) break;
      expect(await t.exists(BUNDLE_ORPHAN_SWEEP_CURSOR_KEY)).toBe(true);
    }
    expect(deleted).toBe(8);
    expect(runs).toBeGreaterThan(1);
    // The lap ended: no cursor remains.
    expect(await t.exists(BUNDLE_ORPHAN_SWEEP_CURSOR_KEY)).toBe(false);
    // Delete bound: one deletion per run.
    for (let n = 1; n <= 3; n++) await t.put(t.manifestKey(n, -10 * HOUR));
    const one = await t.sweep({ maxKeys: 100, maxDeletes: 1, pageSize: 10 });
    expect(one).toMatchObject({ deletedManifests: 1, stopped: true });
  });

  it("runs as part of the bundle-cleanup job and logs its counts", async () => {
    const t = await setup();
    await t.put(t.manifestKey(1, -10 * HOUR));
    const log = logger();
    await runBundleCleanup(
      {
        projects: t.store.projects,
        releases: t.store.releases,
        blobs: t.blobs,
        logger: log,
      },
      t.clock.now(),
    );
    expect(log.info).toHaveBeenCalledWith(
      "Bundle orphan sweep finished",
      expect.objectContaining({ deletedManifests: 1, examined: 1 }),
    );
  });
});
