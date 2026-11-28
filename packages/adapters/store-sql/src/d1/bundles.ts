import {
  bundleDebugIdsDigest,
  ConflictError,
  type ReleaseRepo,
} from "@moriyoshi/errtraq-core";
import type { D1Binding, D1Statement } from "./kysely.js";

const pk = (...parts: string[]) => JSON.stringify(parts);
async function guarded(
  db: D1Binding,
  statements: D1Statement[],
): Promise<void> {
  try {
    await db.batch([...statements, db.prepare("DELETE FROM d1_bundle_guard")]);
  } catch (error) {
    if (/D1 bundle conflict|unique constraint/i.test(String(error)))
      throw new ConflictError("Bundle conflict");
    throw error;
  }
}

export function bundleOperations(
  db: D1Binding,
): Pick<
  ReleaseRepo,
  | "beginBundle"
  | "putBundleDebugIds"
  | "verifyAndActivateBundle"
  | "claimPendingBundleCleanup"
  | "clearPendingBundleDebugIds"
  | "finishPendingBundleCleanup"
  | "deleteBundle"
> {
  return {
    async beginBundle(bundle, manifest) {
      if (
        bundle.state !== "pending" ||
        !bundle.pendingExpiresAt ||
        JSON.stringify(bundle.manifest) !== JSON.stringify(manifest)
      )
        throw new ConflictError("Invalid pending bundle");
      const data = JSON.stringify(bundle);
      const result = await db.batch([
        db
          .prepare(
            "INSERT INTO bundles(pk,project_id,scope,state,data) VALUES(?,?,?,'pending',?) ON CONFLICT(pk) DO NOTHING RETURNING pk",
          )
          .bind(
            pk(bundle.projectId, bundle.id),
            bundle.projectId,
            bundle.releaseId,
            data,
          ),
        db
          .prepare("SELECT data FROM bundles WHERE pk=?")
          .bind(pk(bundle.projectId, bundle.id)),
      ]);
      if (String(result[1]?.results[0]?.data) !== data)
        throw new ConflictError("Bundle already exists");
    },
    async putBundleDebugIds(projectId, bundleId, ids, manifestIds) {
      const digest = await bundleDebugIdsDigest(manifestIds);
      const expected = new Set(manifestIds);
      if (
        ids.length > 100 ||
        expected.size !== manifestIds.length ||
        ids.some((id) => !expected.has(id))
      )
        throw new ConflictError("Chunk does not match bundle manifest");
      const key = pk(projectId, bundleId);
      const chunk = JSON.stringify([...new Set(ids)]);
      await guarded(db, [
        db
          .prepare(
            `INSERT INTO d1_bundle_guard SELECT EXISTS(SELECT 1 FROM bundles b WHERE b.pk=? AND b.state='pending' AND coalesce(json_extract(b.data,'$.cleanupStarted'),0)=0 AND json_extract(b.data,'$.manifest.debugIdCount')=? AND json_extract(b.data,'$.manifest.digest')=? AND NOT EXISTS(SELECT 1 FROM bundle_debug_ids m JOIN json_each(?) j ON j.value=m.debug_id WHERE m.project_id=? AND m.bundle_pk<>?))`,
          )
          .bind(key, manifestIds.length, digest, chunk, projectId, key),
        db
          .prepare(
            "INSERT INTO bundle_debug_ids(project_id,debug_id,bundle_pk) SELECT ?,j.value,? FROM json_each(?) j WHERE 1 ON CONFLICT(project_id,debug_id) DO NOTHING",
          )
          .bind(projectId, key, chunk),
      ]);
    },
    async verifyAndActivateBundle(projectId, bundleId, ids) {
      if (new Set(ids).size !== ids.length)
        throw new ConflictError("Bundle manifest does not match markers");
      const digest = await bundleDebugIdsDigest(ids);
      const key = pk(projectId, bundleId),
        list = JSON.stringify(ids);
      const [result] = await db.batch([
        db
          .prepare(
            `UPDATE bundles SET state='active',data=json_remove(json_set(data,'$.state','active'),'$.pendingExpiresAt') WHERE pk=? AND coalesce(json_extract(data,'$.cleanupStarted'),0)=0 AND json_extract(data,'$.manifest.debugIdCount')=? AND json_extract(data,'$.manifest.digest')=? AND (SELECT count(*) FROM bundle_debug_ids WHERE bundle_pk=?)=? AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM bundle_debug_ids m WHERE m.bundle_pk=? AND m.debug_id=j.value)) RETURNING pk`,
          )
          .bind(key, ids.length, digest, key, ids.length, list, key),
      ]);
      if (!result?.results.length)
        throw new ConflictError("Bundle manifest does not match markers");
    },
    async claimPendingBundleCleanup(projectId, bundleId, before) {
      const [result] = await db.batch([
        db
          .prepare(
            `UPDATE bundles SET data=json_set(data,'$.cleanupStarted',json('true'),'$.cleanupId',coalesce(json_extract(data,'$.cleanupId'),?)) WHERE pk=? AND state='pending' AND json_extract(data,'$.pendingExpiresAt') IS NOT NULL AND json_extract(data,'$.pendingExpiresAt')<=? RETURNING data`,
          )
          .bind(crypto.randomUUID(), pk(projectId, bundleId), before),
      ]);
      return result?.results[0]
        ? JSON.parse(String(result.results[0].data))
        : null;
    },
    async clearPendingBundleDebugIds(projectId, bundleId, ids, cleanupId) {
      const digest = await bundleDebugIdsDigest(ids),
        key = pk(projectId, bundleId),
        list = JSON.stringify(ids);
      const valid = new Set(ids).size === ids.length;
      await guarded(db, [
        db
          .prepare(
            `INSERT INTO d1_bundle_guard SELECT EXISTS(SELECT 1 FROM bundles b WHERE b.pk=? AND b.state='pending' AND json_extract(b.data,'$.cleanupStarted')=1 AND json_extract(b.data,'$.cleanupId')=? AND (json_extract(b.data,'$.cleanupMarkersCleared')=1 OR (?=1 AND json_extract(b.data,'$.manifest.debugIdCount')=? AND json_extract(b.data,'$.manifest.digest')=? AND NOT EXISTS(SELECT 1 FROM bundle_debug_ids m WHERE m.bundle_pk=? AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE j.value=m.debug_id)))))`,
          )
          .bind(key, cleanupId, valid ? 1 : 0, ids.length, digest, key, list),
        db
          .prepare(
            "DELETE FROM bundle_debug_ids WHERE bundle_pk=? AND EXISTS(SELECT 1 FROM bundles WHERE pk=? AND coalesce(json_extract(data,'$.cleanupMarkersCleared'),0)=0)",
          )
          .bind(key, key),
        db
          .prepare(
            "UPDATE bundles SET data=json_set(data,'$.cleanupMarkersCleared',json('true')) WHERE pk=? AND coalesce(json_extract(data,'$.cleanupMarkersCleared'),0)=0",
          )
          .bind(key),
      ]);
    },
    async finishPendingBundleCleanup(projectId, bundleId, cleanupId) {
      const key = pk(projectId, bundleId);
      const result = await db.batch([
        db.prepare("SELECT data FROM bundles WHERE pk=?").bind(key),
        db
          .prepare(
            "DELETE FROM bundles WHERE pk=? AND state='pending' AND json_extract(data,'$.cleanupMarkersCleared')=1 AND json_extract(data,'$.cleanupId')=? RETURNING pk",
          )
          .bind(key, cleanupId),
      ]);
      if (result[0]?.results.length && !result[1]?.results.length)
        throw new ConflictError("Bundle cleanup claim changed");
    },
    async deleteBundle(projectId, bundleId) {
      const key = pk(projectId, bundleId);
      const result = await db.batch([
        db.prepare("SELECT state FROM bundles WHERE pk=?").bind(key),
        db
          .prepare(
            "DELETE FROM bundle_debug_ids WHERE bundle_pk=? AND NOT EXISTS(SELECT 1 FROM bundles WHERE pk=? AND state='pending')",
          )
          .bind(key, key),
        db
          .prepare("DELETE FROM bundles WHERE pk=? AND state<>'pending'")
          .bind(key),
      ]);
      if (result[0]?.results[0]?.state === "pending")
        throw new ConflictError("Pending bundles require the cleanup protocol");
    },
  };
}
