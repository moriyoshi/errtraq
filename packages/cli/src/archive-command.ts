import {
  ARCHIVE_WAREHOUSE_BINDING,
  S3_TABLES_MAINTENANCE_DEFAULTS,
} from "@moriyoshi/errtraq-archive-iceberg/stack";
import { AwsRequestError, awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type { StackConfig } from "@moriyoshi/errtraq-core";
import { resolveOperatorAwsEnvironment } from "./aws-credentials.js";

export const ARCHIVE_USAGE =
  "Usage: errtraq archive apply-table-maintenance --stack <file> [--table-bucket-arn <arn>] [--namespace <ns>] [--table <name>] [--compaction] [--execute]\n       (S3 Tables archives only; the table bucket ARN defaults to ERRTRAQ_ARCHIVE_WAREHOUSE; snapshot management is applied, compaction only with --compaction; without --execute nothing is changed)";

type Environment = Readonly<Record<string, string | undefined>>;
const VALUE_FLAGS = [
  "--stack",
  "--table-bucket-arn",
  "--namespace",
  "--table",
] as const;
const SWITCHES = ["--compaction", "--execute"] as const;
const IDENTIFIER = /^[a-z][a-z0-9_]{0,254}$/;
const TABLE_BUCKET_ARN =
  /^arn:(aws[a-z-]*):s3tables:([a-z0-9-]+):([0-9]{12}):bucket\/[a-z0-9][a-z0-9-]{2,62}$/;

export interface ApplyMaintenanceArgs {
  stack: string;
  tableBucketArn?: string;
  namespace?: string;
  table: string;
  compaction: boolean;
  execute: boolean;
}
/** Parse the flags of `errtraq archive apply-table-maintenance`; every flag may be given once. */
export function parseApplyMaintenanceArgs(
  args: readonly string[],
): ApplyMaintenanceArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] as string;
    if ((SWITCHES as readonly string[]).includes(flag)) {
      if (switches.has(flag)) throw new Error(ARCHIVE_USAGE);
      switches.add(flag);
      continue;
    }
    const value = args[i + 1];
    if (
      !(VALUE_FLAGS as readonly string[]).includes(flag) ||
      value === undefined ||
      value.startsWith("--") ||
      values.has(flag)
    )
      throw new Error(ARCHIVE_USAGE);
    values.set(flag, value);
    i++;
  }
  const stack = values.get("--stack");
  if (!stack)
    throw new Error("archive apply-table-maintenance requires --stack");
  const namespace = values.get("--namespace");
  const table = values.get("--table") ?? "events";
  if (namespace !== undefined && !IDENTIFIER.test(namespace))
    throw new Error(
      "--namespace must be lowercase letters, digits and underscores, starting with a letter",
    );
  if (!IDENTIFIER.test(table))
    throw new Error(
      "--table must be lowercase letters, digits and underscores, starting with a letter",
    );
  const arn = values.get("--table-bucket-arn");
  return {
    stack,
    ...(arn === undefined ? {} : { tableBucketArn: arn }),
    ...(namespace === undefined ? {} : { namespace }),
    table,
    compaction: switches.has("--compaction"),
    execute: switches.has("--execute"),
  };
}

/** The values one maintenance type should have. */
export interface SnapshotSettings {
  minSnapshotsToKeep: number;
  maxSnapshotAgeHours: number;
}
export interface CompactionSettings {
  targetFileSizeMB: number;
  strategy: string;
}
export interface DesiredMaintenance {
  namespace: string;
  snapshots: SnapshotSettings;
  compaction: CompactionSettings;
}

/**
 * The archive's S3 Tables settings of a stack, over the module defaults. Refuses any other
 * archive: only an `archive-iceberg` selection on the `s3_tables` catalog has S3 Tables to maintain.
 */
export function resolveDesiredMaintenance(
  stack: StackConfig,
): DesiredMaintenance {
  const archive = stack.archive;
  const config = (archive?.config ?? {}) as {
    namespace?: string;
    s3Tables?: {
      compaction?: { targetFileSizeMb?: number; strategy?: string };
      snapshots?: { maxAgeHours?: number; minToKeep?: number };
    };
    engine?: { catalogType?: string };
  };
  if (
    archive?.manifest.id !== "archive-iceberg" ||
    config.engine?.catalogType !== "s3_tables"
  )
    throw new Error(
      `This stack's archive is ${archive?.manifest.id ?? "not configured"}${
        archive?.manifest.id === "archive-iceberg"
          ? " on a catalog other than S3 Tables"
          : ""
      }; table maintenance applies only to an archive-iceberg archive on AWS S3 Tables (s3TablesArchive)`,
    );
  const defaults = S3_TABLES_MAINTENANCE_DEFAULTS;
  const p = config.s3Tables;
  return {
    namespace: config.namespace ?? "errtraq",
    snapshots: {
      minSnapshotsToKeep:
        p?.snapshots?.minToKeep ?? defaults.snapshots.minToKeep,
      maxSnapshotAgeHours:
        p?.snapshots?.maxAgeHours ?? defaults.snapshots.maxAgeHours,
    },
    compaction: {
      targetFileSizeMB:
        p?.compaction?.targetFileSizeMb ?? defaults.compaction.targetFileSizeMb,
      strategy: p?.compaction?.strategy ?? defaults.compaction.strategy,
    },
  };
}

type MaintenanceType = "icebergSnapshotManagement" | "icebergCompaction";
interface Current {
  status?: string;
  settings?: Record<string, unknown>;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Whether the table already has `type` enabled with every desired setting. */
export function matches(
  current: Current | undefined,
  desired: object,
): boolean {
  if (current?.status !== "enabled" || !current.settings) return false;
  const have = current.settings;
  return Object.entries(desired).every(([k, v]) => have[k] === v);
}

export interface ArchiveCommandDeps {
  /** Loads a stack file (the CLI entry's loader). */
  loadStack(file: string): Promise<{ stack: StackConfig }>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}
export interface ArchiveCommandOutput {
  output: string;
  ok: boolean;
}

/**
 * The S3 Tables REST API (verified 2026-12-09 against the AWS SDK service model, botocore
 * `s3tables/2018-05-10/service-2.json`, and the API reference):
 *   GET https://docs.aws.amazon.com/AmazonS3/latest/API/API_s3TableBuckets_GetTableMaintenanceConfiguration.html
 *     /tables/{tableBucketARN}/{namespace}/{name}/maintenance
 *     -> 200 { tableARN, configuration: { <type>: { status, settings: { <type>: {...} } } } }
 *   PUT https://docs.aws.amazon.com/AmazonS3/latest/API/API_s3TableBuckets_PutTableMaintenanceConfiguration.html
 *     /tables/{tableBucketARN}/{namespace}/{name}/maintenance/{type}   (type: icebergCompaction |
 *     icebergSnapshotManagement) body { value: { status, settings: { <type>: {...} } } } -> 204
 *   icebergCompaction: { targetFileSizeMB, strategy: auto|binpack|sort|z-order }
 *   icebergSnapshotManagement: { minSnapshotsToKeep, maxSnapshotAgeHours }
 * A missing table answers 404 NotFoundException. Signing name `s3tables`, JSON protocol.
 * Operator IAM: s3tables:GetTableMaintenanceConfiguration and s3tables:PutTableMaintenanceConfiguration
 * (never granted to the function roles).
 */
export async function runArchiveCommand(
  args: readonly string[],
  environment: Environment,
  deps: ArchiveCommandDeps,
): Promise<ArchiveCommandOutput> {
  const [sub, ...rest] = args;
  if (sub !== "apply-table-maintenance") throw new Error(ARCHIVE_USAGE);
  const parsed = parseApplyMaintenanceArgs(rest);
  const { stack } = await deps.loadStack(parsed.stack);
  const desired = resolveDesiredMaintenance(stack);
  const arn =
    parsed.tableBucketArn ?? environment[ARCHIVE_WAREHOUSE_BINDING] ?? "";
  if (!arn)
    throw new Error(
      `Pass --table-bucket-arn <arn> or set ${ARCHIVE_WAREHOUSE_BINDING} (the s3tables module's table_bucket_arn output)`,
    );
  const arnMatch = TABLE_BUCKET_ARN.exec(arn);
  if (!arnMatch)
    throw new Error(
      `Not a table bucket ARN (arn:aws:s3tables:<region>:<account>:bucket/<name>): ${arn}`,
    );
  const namespace = parsed.namespace ?? desired.namespace;
  const region = arnMatch[2] as string;
  const resolved = await resolveOperatorAwsEnvironment(environment, {
    required: true,
  });
  const credentials = () => ({
    accessKeyId: resolved.AWS_ACCESS_KEY_ID ?? "",
    secretAccessKey: resolved.AWS_SECRET_ACCESS_KEY ?? "",
    ...(resolved.AWS_SESSION_TOKEN
      ? { sessionToken: resolved.AWS_SESSION_TOKEN }
      : {}),
  });
  const domain = (arnMatch[1] as string).startsWith("aws-cn")
    ? "amazonaws.com.cn"
    : "amazonaws.com";
  const base = `https://s3tables.${region}.${domain}/tables/${encodeURIComponent(arn)}/${namespace}/${parsed.table}/maintenance`;
  const call = (method: string, url: string, body?: unknown) =>
    awsRequest({
      service: "s3tables",
      region,
      url,
      method,
      // The PUT answers 204 with no body, which the `json` protocol would reject.
      protocol: method === "GET" ? "json" : "s3",
      credentials,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
  const label = `${namespace}.${parsed.table} in ${arn}`;
  let configuration: Record<string, unknown>;
  try {
    const response = await call("GET", base);
    configuration = object(object(await response.json())?.configuration) ?? {};
  } catch (error) {
    if (error instanceof AwsRequestError && error.status === 404)
      throw new Error(
        `The table ${label} does not exist (or the table bucket does). The archive engine creates it on the first archive run; run the archive function once, then apply the maintenance`,
      );
    throw error;
  }
  const plan: {
    type: MaintenanceType;
    desired: SnapshotSettings | CompactionSettings;
    current: Current | undefined;
  }[] = [
    {
      type: "icebergSnapshotManagement",
      desired: desired.snapshots,
      current: object(configuration.icebergSnapshotManagement) as Current,
    },
    ...(parsed.compaction
      ? [
          {
            type: "icebergCompaction" as const,
            desired: desired.compaction,
            current: object(configuration.icebergCompaction) as Current,
          },
        ]
      : []),
  ];
  const lines = [`Table ${label}`];
  let failed = false;
  for (const item of plan) {
    const have = object(item.current?.settings?.[item.type]);
    const show = (value: unknown) => (value ? JSON.stringify(value) : "unset");
    const header = `${item.type}: current ${item.current?.status ?? "unset"} ${show(have)}; desired enabled ${JSON.stringify(item.desired)}`;
    if (
      matches(item.current && { ...item.current, settings: have }, item.desired)
    ) {
      lines.push(`${header}\n  already matches, skipped`);
      continue;
    }
    if (!parsed.execute) {
      lines.push(`${header}\n  would apply`);
      continue;
    }
    try {
      await call("PUT", `${base}/${item.type}`, {
        value: {
          status: "enabled",
          settings: { [item.type]: item.desired },
        },
      });
      lines.push(`${header}\n  applied`);
    } catch (error) {
      failed = true;
      lines.push(
        `${header}\n  failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      break;
    }
  }
  if (!parsed.compaction)
    lines.push(
      "Compaction left alone (pass --compaction to apply it; see the CLI reference for why it is opt-in).",
    );
  if (!parsed.execute)
    lines.push("Dry run: nothing was changed (pass --execute to apply).");
  return { output: lines.join("\n"), ok: !failed };
}
