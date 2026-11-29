import { type ActiveStore, NotFoundError } from "@moriyoshi/errtraq-core";

/** What a store's adapter-specific `purgeLegacyTokens` returns (DynamoDB and Firestore). */
interface StorePurge {
  tokenIds: string[];
  deleted: number;
}
interface LegacyTokenPurger {
  purgeLegacyTokens(
    orgId: string,
    options: { execute: boolean },
  ): Promise<StorePurge>;
}
const hasPurger = (
  store: ActiveStore,
): store is ActiveStore & LegacyTokenPurger =>
  typeof (store as Partial<LegacyTokenPurger>).purgeLegacyTokens === "function";

export interface LegacyTokenReport {
  orgSlug: string;
  execute: boolean;
  /** False for stores that never kept (SQL: dropped by schema version 7) or no longer keep tokens. */
  supported: boolean;
  tokenIds: string[];
  deleted: number;
}

/**
 * List, or with `execute` delete, the inert API-token records that stores kept from before
 * AUTH-a (JWT-only API). Reports ids only, never hashes. Idempotent.
 */
export async function purgeLegacyTokens(
  store: ActiveStore,
  options: { orgSlug: string; execute: boolean },
): Promise<LegacyTokenReport> {
  const org = await store.projects.getOrgBySlug(options.orgSlug);
  if (!org)
    throw new NotFoundError(`Organization "${options.orgSlug}" does not exist`);
  if (!hasPurger(store))
    return {
      orgSlug: options.orgSlug,
      execute: options.execute,
      supported: false,
      tokenIds: [],
      deleted: 0,
    };
  const result = await store.purgeLegacyTokens(org.id, {
    execute: options.execute,
  });
  return {
    orgSlug: options.orgSlug,
    execute: options.execute,
    supported: true,
    tokenIds: result.tokenIds,
    deleted: result.deleted,
  };
}

export function formatLegacyTokenReport(report: LegacyTokenReport): string {
  if (!report.supported)
    return "Nothing to purge: this store keeps no legacy API token records (SQL stores dropped them in schema version 7).";
  if (!report.tokenIds.length)
    return `Nothing to purge: no legacy API token records for organization "${report.orgSlug}".`;
  const lines = [
    `Legacy API token records for organization "${report.orgSlug}": ${report.tokenIds.length}`,
    ...report.tokenIds.map((id) => `  ${id}`),
  ];
  lines.push(
    report.execute
      ? `Deleted ${report.deleted} legacy API token record(s) and their markers.`
      : "Nothing deleted. Run again with --execute to delete them.",
  );
  return lines.join("\n");
}
