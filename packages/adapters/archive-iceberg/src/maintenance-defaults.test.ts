import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { S3_TABLES_MAINTENANCE_DEFAULTS } from "./stack.js";

const variables = readFileSync(
  fileURLToPath(
    new URL(
      "../../../../infra/modules/aws/s3tables/variables.tf",
      import.meta.url,
    ),
  ),
  "utf8",
);
/** The `default = ...` of one `variable "<name>"` block. */
function hclDefault(name: string): string {
  const block = new RegExp(
    `variable "${name}" \\{[\\s\\S]*?\\n  default\\s*=\\s*("[^"]*"|[0-9]+)`,
  ).exec(variables);
  if (!block) throw new Error(`no default for ${name}`);
  return (block[1] as string).replaceAll('"', "");
}

describe("S3_TABLES_MAINTENANCE_DEFAULTS", () => {
  it("equals the defaults of the s3tables module variables", () => {
    const d = S3_TABLES_MAINTENANCE_DEFAULTS;
    expect({
      targetFileSizeMb: Number(hclDefault("compaction_target_file_size_mb")),
      strategy: hclDefault("compaction_strategy"),
      maxAgeHours: Number(hclDefault("snapshot_max_age_hours")),
      minToKeep: Number(hclDefault("snapshot_min_to_keep")),
    }).toEqual({
      targetFileSizeMb: d.compaction.targetFileSizeMb,
      strategy: d.compaction.strategy,
      maxAgeHours: d.snapshots.maxAgeHours,
      minToKeep: d.snapshots.minToKeep,
    });
  });
});
