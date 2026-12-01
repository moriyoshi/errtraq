/**
 * The archive `events` table as the native committer creates it: the same columns, partition spec,
 * sort order and properties the DuckDB engine bootstraps (`duckdb/sql.ts`), but with explicit
 * Iceberg field ids so a later DuckDB attach sees an ordinary table. Workers-safe.
 *
 * Iceberg table spec "Schemas and Data Types", "Partition Transforms", "Sorting":
 * https://iceberg.apache.org/spec/ . REST create: `CreateTableRequest` in
 * https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml
 */
import type { CreateTableRequest } from "../catalog/types.js";

/** Columns that carry (or contain) subject data: no metrics at all are written for them. */
export const UNINDEXED_COLUMNS = [
  "user_id",
  "user_email",
  "user_name",
  "user_ip",
  "event",
] as const;

/** Column name, Iceberg type, field id. Ids are only used when this module creates the table. */
export const ARCHIVE_COLUMNS = [
  { id: 1, name: "project_id", type: "string" },
  { id: 2, name: "event_id", type: "string" },
  { id: 3, name: "issue_id", type: "string" },
  { id: 4, name: "timestamp", type: "timestamptz" },
  { id: 5, name: "received_at", type: "timestamptz" },
  { id: 6, name: "level", type: "string" },
  { id: 7, name: "release", type: "string" },
  { id: 8, name: "environment", type: "string" },
  {
    id: 9,
    name: "tags",
    type: {
      type: "map",
      "key-id": 16,
      key: "string",
      "value-id": 17,
      value: "string",
      "value-required": true,
    },
  },
  { id: 10, name: "user_id", type: "string" },
  { id: 11, name: "user_email", type: "string" },
  { id: 12, name: "user_name", type: "string" },
  { id: 13, name: "user_ip", type: "string" },
  { id: 14, name: "event", type: "string" },
  { id: 15, name: "archive_batch", type: "string" },
] as const;

export const PARTITION_FIELD_ID = 1000;
export const PARTITION_FIELD_NAME = "received_at_day";
/** D13: files are sorted so project and issue reads prune well. */
export const SORT_COLUMNS = ["project_id", "issue_id", "received_at"] as const;

/** The `CreateTableRequest` for the events table (explicit field ids, day partition, sort order). */
export function archiveTableRequest(
  options: {
    name?: string;
    formatVersion?: 2 | 3;
    location?: string;
    /**
     * Declare `write.metadata.metrics.column.<col> = none` for UNINDEXED_COLUMNS (default true).
     * R2 Data Catalog refuses every `write.metadata.metrics.*` property (409
     * FailedToSetProperties, run 1 on 2026-12-01), so the R2 archive passes false; the native
     * writer omits those bounds either way, the property only tells other writers to.
     */
    metricsProperties?: boolean;
  } = {},
): CreateTableRequest {
  const columnId = (name: string): number => {
    const column = ARCHIVE_COLUMNS.find((c) => c.name === name);
    if (!column) throw new Error(`Unknown archive column ${name}`);
    return column.id;
  };
  const properties: Record<string, string> = {
    "format-version": String(options.formatVersion ?? 3),
    "write.delete.mode": "merge-on-read",
  };
  if (options.metricsProperties !== false)
    for (const name of UNINDEXED_COLUMNS)
      properties[`write.metadata.metrics.column.${name}`] = "none";
  return {
    name: options.name ?? "events",
    schema: {
      type: "struct",
      "schema-id": 0,
      fields: ARCHIVE_COLUMNS.map((c) => ({
        id: c.id,
        name: c.name,
        required: false,
        type: c.type,
      })),
    },
    "partition-spec": {
      "spec-id": 0,
      fields: [
        {
          "source-id": columnId("received_at"),
          "field-id": PARTITION_FIELD_ID,
          name: PARTITION_FIELD_NAME,
          transform: "day",
        },
      ],
    },
    "write-order": {
      "order-id": 1,
      fields: SORT_COLUMNS.map((name) => ({
        "source-id": columnId(name),
        transform: "identity",
        direction: "asc",
        "null-order": "nulls-first",
      })),
    },
    properties,
    ...(options.location ? { location: options.location } : {}),
  };
}
