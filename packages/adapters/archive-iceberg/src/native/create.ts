import type { IcebergRestCatalog } from "../catalog/client.js";
import { CatalogAlreadyExistsError } from "../catalog/errors.js";
import type { LoadTableResult, Namespace } from "../catalog/types.js";
import { archiveTableRequest } from "./table.js";

/**
 * Create the namespace and the events table with explicit field ids (a no-op when the table
 * exists, then it is loaded as is: field ids are always read from the table, never assumed).
 */
export async function ensureArchiveTable(
  catalog: IcebergRestCatalog,
  namespace: Namespace,
  options: {
    formatVersion?: 2 | 3;
    table?: string;
    location?: string;
    metricsProperties?: boolean;
  } = {},
): Promise<LoadTableResult> {
  const name = options.table ?? "events";
  await catalog.createNamespace(namespace, {}, { ifNotExists: true });
  try {
    return await catalog.createTable(
      namespace,
      archiveTableRequest({
        name,
        ...(options.formatVersion
          ? { formatVersion: options.formatVersion }
          : {}),
        ...(options.location ? { location: options.location } : {}),
        ...(options.metricsProperties === false
          ? { metricsProperties: false }
          : {}),
      }),
    );
  } catch (error) {
    if (error instanceof CatalogAlreadyExistsError)
      return catalog.loadTable(namespace, name, { snapshots: "all" });
    throw error;
  }
}
