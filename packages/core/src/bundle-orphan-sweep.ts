import type {
  ArtifactBundleId,
  Cursor,
  ProjectId,
  Timestamp,
} from "./domain.js";
import { redactLogText } from "./log-redaction.js";
import type { BlobStore, Logger, ReleaseRepo } from "./ports.js";

/** Blob key holding the resumable position of the orphan sweep (a sibling of the project cursor). */
export const BUNDLE_ORPHAN_SWEEP_CURSOR_KEY = "cron/bundle-orphan-sweep-cursor";
const MANIFESTS = "artifacts/manifests/";
const BUNDLES = "artifacts/bundles/";

/**
 * How long past its embedded pending expiry a manifest file must be before it can be an orphan.
 * A manifest is written a few seconds before its row begins, and the attempt that wrote it
 * lives at most one pending TTL beyond the expiry the key embeds (cleanup claims it only after
 * that). One more TTL on top absorbs clock skew and a slow cleanup, at no cost: an orphan
 * waits a couple of hours for deletion.
 */
export const ORPHAN_MANIFEST_MARGIN_MS = 60 * 60 * 1000; // PENDING_BUNDLE_TTL_MS; not imported (import cycle)
const SHA1 = /^[0-9a-f]{40}$/;
const isSha1 = (value: unknown): boolean =>
  typeof value === "string" && SHA1.test(value);

/** Bounds of one sweep run. */
export interface BundleOrphanSweepLimits {
  /** Blob keys examined per run (both prefixes together). */
  maxKeys: number;
  /** Blobs deleted per run. */
  maxDeletes: number;
  pageSize: number;
}
export const DEFAULT_BUNDLE_ORPHAN_SWEEP_LIMITS: BundleOrphanSweepLimits = {
  maxKeys: 500,
  maxDeletes: 100,
  pageSize: 100,
};

/** What one sweep run did. */
export interface BundleOrphanSweepResult {
  examined: number;
  deletedManifests: number;
  deletedBundles: number;
  /** Keys that did not parse as bundle or manifest keys; never deleted. */
  skipped: number;
  /** The sweep stopped at a bound; the next run resumes. */
  stopped: boolean;
}

type Phase = "manifests" | "bundles";
interface Position {
  phase: Phase;
  cursor?: Cursor;
}

function parsePosition(raw: string | null): Position | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return undefined;
    const { p, c } = value as Record<string, unknown>;
    if (
      (p !== "manifests" && p !== "bundles") ||
      (c !== undefined && typeof c !== "string")
    )
      return undefined;
    return { phase: p, cursor: c as Cursor | undefined };
  } catch {
    return undefined;
  }
}

/** `<projectId>/<checksum>` pieces of a key below `prefix`, or null when it is not well formed. */
function split(key: string, prefix: string, depth: number): string[] | null {
  if (!key.startsWith(prefix)) return null;
  const parts = key.slice(prefix.length).split("/");
  if (parts.length !== depth || parts.some((part) => !part)) return null;
  if (!isSha1(parts[1])) return null;
  return parts;
}

/**
 * Sweep blob files that no bundle row references: what a failed blob delete in
 * `deleteBundle`, or a crash between the steps of an upload, leaves behind (the keys are not
 * derivable once the row is gone, so only a listing finds them).
 *
 * - A manifest `artifacts/manifests/<p>/<checksum>/<exp>` is an orphan when `exp` plus
 *   `ORPHAN_MANIFEST_MARGIN_MS` is past and the current row for `(p, checksum)` is absent or
 *   names another manifest key. An active bundle keeps naming its manifest, so it is never
 *   touched; a manifest an upload wrote before `beginBundle` is protected by the margin.
 * - A bundle file `artifacts/bundles/<p>/<checksum>` is an orphan when there is no row for
 *   `(p, checksum)` and no manifest key under `artifacts/manifests/<p>/<checksum>/`. Uploads write
 *   the manifest first, then the row, then the bundle file, so the row is read first and the
 *   manifest listing second; both are checked twice, the second time right before the delete.
 *   A file whose manifest still exists waits; the manifest becomes eligible first.
 * - Keys that do not parse are counted and left alone.
 *
 * Residual race: an upload of the same checksum (the key is content addressed) that writes its
 * manifest, begins its row and puts the bundle file, all between the sweep's second check and
 * its delete, loses the bundle file. `register` verifies the file after activation and puts it
 * again, so the window shrinks to the gap between that verification and the sweep's delete
 * (both inside one upload tail and one delete call); a bundle in that state answers 404 when
 * symbolicating and is repaired by uploading it again.
 *
 * Bounded by `limits`; with the persisted position (a blob cursor and the phase) each run
 * resumes where the last stopped and a finished lap starts over.
 */
export async function sweepOrphanBundleBlobs(
  deps: {
    releases: Pick<ReleaseRepo, "getBundle">;
    blobs: BlobStore;
    logger: Pick<Logger, "info" | "warn" | "error">;
  },
  now: Timestamp,
  limits: BundleOrphanSweepLimits = DEFAULT_BUNDLE_ORPHAN_SWEEP_LIMITS,
): Promise<BundleOrphanSweepResult> {
  const { blobs, releases, logger } = deps;
  const result: BundleOrphanSweepResult = {
    examined: 0,
    deletedManifests: 0,
    deletedBundles: 0,
    skipped: 0,
    stopped: false,
  };
  const nowMs = Date.parse(now);

  const referenced = async (projectId: string, checksum: string) => {
    const row = await releases.getBundle(
      projectId as ProjectId,
      checksum as ArtifactBundleId,
    );
    if (row) return true;
    const manifests = await blobs.list(
      `${MANIFESTS}${projectId}/${checksum}/`,
      undefined,
      1,
    );
    return manifests.items.length > 0;
  };
  const sweepManifest = async (key: string) => {
    const parts = split(key, MANIFESTS, 3);
    let expiry = Number.NaN;
    try {
      expiry = Date.parse(decodeURIComponent(parts?.[2] ?? ""));
    } catch {
      // not a timestamp
    }
    if (!parts || Number.isNaN(expiry)) {
      result.skipped++;
      return;
    }
    if (expiry + ORPHAN_MANIFEST_MARGIN_MS >= nowMs) return;
    const row = await releases.getBundle(
      parts[0] as ProjectId,
      parts[1] as ArtifactBundleId,
    );
    if (row?.manifest.blobKey === key) return;
    await blobs.delete(key);
    result.deletedManifests++;
  };
  const sweepBundle = async (key: string) => {
    const parts = split(key, BUNDLES, 2);
    if (!parts) {
      result.skipped++;
      return;
    }
    const [projectId, checksum] = parts as [string, string];
    if (await referenced(projectId, checksum)) return;
    // Second look right before the delete: shrinks the race with a re-upload.
    if (await referenced(projectId, checksum)) return;
    await blobs.delete(key);
    result.deletedBundles++;
  };

  let position: Position = { phase: "manifests" };
  let hadCursor = false;
  try {
    const body = await blobs.get(BUNDLE_ORPHAN_SWEEP_CURSOR_KEY);
    position =
      parsePosition(body ? await new Response(body).text() : null) ?? position;
    hadCursor = body !== null;
  } catch (error) {
    hadCursor = true;
    logger.warn("Bundle orphan sweep cursor unreadable; starting over", {
      error: redactLogText(String(error)),
    });
  }
  const save = async (next: Position | null) => {
    try {
      if (next)
        await blobs.put(
          BUNDLE_ORPHAN_SWEEP_CURSOR_KEY,
          new TextEncoder().encode(
            JSON.stringify({
              p: next.phase,
              ...(next.cursor ? { c: next.cursor } : {}),
            }),
          ),
          { contentType: "application/json" },
        );
      else await blobs.delete(BUNDLE_ORPHAN_SWEEP_CURSOR_KEY);
    } catch (error) {
      logger.error("Bundle orphan sweep cursor save failed", {
        error: redactLogText(String(error)),
      });
    }
  };

  const phases: Phase[] = ["manifests", "bundles"];
  for (const phase of phases.slice(phases.indexOf(position.phase))) {
    let cursor = phase === position.phase ? position.cursor : undefined;
    for (;;) {
      const keyBudget = limits.maxKeys - result.examined;
      const deleteBudget =
        limits.maxDeletes - result.deletedManifests - result.deletedBundles;
      if (keyBudget <= 0 || deleteBudget <= 0) {
        result.stopped = true;
        await save({ phase, cursor });
        return result;
      }
      // A page is processed whole (the list cursor cannot resume inside it), so cap it by both
      // budgets: it can neither examine nor delete more than what is left.
      const size = Math.max(
        1,
        Math.min(limits.pageSize, keyBudget, deleteBudget),
      );
      const prefix = phase === "manifests" ? MANIFESTS : BUNDLES;
      let page: Awaited<ReturnType<BlobStore["list"]>>;
      try {
        page = await blobs.list(prefix, cursor, size);
      } catch (error) {
        if (!cursor) throw error;
        logger.warn("Bundle orphan sweep cursor is stale; starting over", {
          error: redactLogText(String(error)),
        });
        cursor = undefined;
        continue;
      }
      for (const key of page.items) {
        result.examined++;
        try {
          if (phase === "manifests") await sweepManifest(key);
          else await sweepBundle(key);
        } catch (error) {
          logger.error("Bundle orphan sweep failed for a blob", {
            key,
            error: redactLogText(String(error)),
          });
        }
      }
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
  }
  if (hadCursor) await save(null);
  return result;
}
