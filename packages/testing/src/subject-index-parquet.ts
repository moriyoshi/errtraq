import {
  type ArchiveState,
  type BlobStore,
  ParquetSubjectIndex,
  type ParquetSubjectIndexOptions,
  type ProjectId,
  type ProjectLeaseToken,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore } from "./memory-other.js";

/** The lease the fixture's archive state grants; bump the state to simulate a takeover. */
export function fixtureLease(
  projectId: ProjectId,
  version = 1,
  owner = "contract",
): ProjectLeaseToken {
  return {
    projectId,
    owner,
    version,
    until: "2024-01-01T00:01:00.000Z" as Timestamp,
  };
}

/** Put a project's `ArchiveState` at `version`, held by `owner` (the lease fence). */
export async function seedArchiveState(
  store: MemoryActiveStore,
  projectId: ProjectId,
  version = 1,
  owner = "contract",
): Promise<void> {
  const current = await store.meta.getArchiveState(projectId);
  const base: ArchiveState = {
    projectId,
    version: 0,
    archivedThrough: "2024-01-01T00:00:00.000Z" as Timestamp,
    seq: 0,
  };
  let at = current;
  if (!at) {
    await store.meta.compareAndSetArchiveState(projectId, null, base);
    at = base;
  }
  while (at.version < version) {
    const next: ArchiveState = {
      ...at,
      version: at.version + 1,
      lease: { owner, until: "2024-01-01T00:01:00.000Z" as Timestamp },
    };
    await store.meta.compareAndSetArchiveState(projectId, at.version, next);
    at = next;
  }
}

/** A Parquet subject index over in-memory blobs and metadata, with leases seeded for projects. */
export async function parquetIndexFixture(
  projects: readonly ProjectId[] = ["1", "2"] as ProjectId[],
  options: Partial<ParquetSubjectIndexOptions> & { blobs?: BlobStore } = {},
) {
  const store = new MemoryActiveStore();
  const blobs = options.blobs ?? new MemoryBlobStore();
  for (const projectId of projects) await seedArchiveState(store, projectId);
  const index = new ParquetSubjectIndex({
    blobs,
    meta: store.meta,
    ...options,
  });
  return { index, store, blobs };
}
