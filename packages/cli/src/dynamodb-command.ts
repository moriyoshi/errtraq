import { readFile } from "node:fs/promises";
import {
  type ActiveStore,
  type BlobStore,
  type Cursor,
  type Page,
  type Project,
  type StackConfig,
  subjectIndexPrefix,
} from "@moriyoshi/errtraq-core";
import { resolveOperatorAwsEnvironment } from "./aws-credentials.js";
import { openDeployedStack } from "./deployed-bootstrap.js";

export const DYNAMODB_USAGE =
  'Usage: errtraq dynamodb backfill-purge-index --stack <file> [--manifests] [--bundles <inventory.json>] [--execute]\n       (DynamoDB stacks that archived before project deletion existed: re-puts the sparse index entries that project deletion reads. --manifests lists each project\'s subject-index days from the blob store; --bundles reads a JSON array of {"projectId", "bundleId"} for bundles left in the deleting state. At least one is required; without --execute nothing is changed)';

type Environment = Readonly<Record<string, string | undefined>>;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What the store adapter's two backfills return (`purge-backfill.ts` of the DynamoDB store). */
export interface PurgeBackfillCounts {
  missingIndex: number;
  updated: number;
  unchanged: number;
  missing: number;
  notDeleting: number;
}
interface PurgeBackfillStore {
  backfillSubjectManifestIndexes(
    inventory: readonly { projectId: string; day: string }[],
    options: { execute: boolean },
  ): Promise<PurgeBackfillCounts>;
  backfillDeletingBundleIndexes(
    inventory: readonly { projectId: string; bundleId: string }[],
    options: { execute: boolean },
  ): Promise<PurgeBackfillCounts>;
}
const hasBackfill = (
  store: ActiveStore,
): store is ActiveStore & PurgeBackfillStore =>
  typeof (store as Partial<PurgeBackfillStore>)
    .backfillSubjectManifestIndexes === "function" &&
  typeof (store as Partial<PurgeBackfillStore>)
    .backfillDeletingBundleIndexes === "function";

export interface BackfillArgs {
  stack: string;
  manifests: boolean;
  bundles?: string;
  execute: boolean;
}
/** Parse the flags of `errtraq dynamodb backfill-purge-index`; every flag may be given once. */
export function parseBackfillArgs(args: readonly string[]): BackfillArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] as string;
    if (flag === "--execute" || flag === "--manifests") {
      if (switches.has(flag)) throw new Error(DYNAMODB_USAGE);
      switches.add(flag);
      continue;
    }
    const value = args[i + 1];
    if (
      !["--stack", "--bundles"].includes(flag) ||
      value === undefined ||
      value.startsWith("--") ||
      values.has(flag)
    )
      throw new Error(DYNAMODB_USAGE);
    values.set(flag, value);
    i++;
  }
  const stack = values.get("--stack");
  if (!stack) throw new Error("dynamodb backfill-purge-index requires --stack");
  const bundles = values.get("--bundles");
  if (!switches.has("--manifests") && bundles === undefined)
    throw new Error(
      "dynamodb backfill-purge-index requires --manifests, --bundles <file>, or both",
    );
  return {
    stack,
    manifests: switches.has("--manifests"),
    ...(bundles === undefined ? {} : { bundles }),
    execute: switches.has("--execute"),
  };
}

/** Parse a bundle inventory file: a JSON array of `{ projectId, bundleId }` strings. */
export function parseBundleInventory(
  text: string,
): { projectId: string; bundleId: string }[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The bundle inventory is not valid JSON");
  }
  if (!Array.isArray(value))
    throw new Error(
      'The bundle inventory must be a JSON array of {"projectId", "bundleId"}',
    );
  return value.map((entry, i) => {
    const { projectId, bundleId } = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof projectId !== "string" ||
      !projectId ||
      typeof bundleId !== "string" ||
      !bundleId
    )
      throw new Error(
        `Bundle inventory entry ${i} needs a string projectId and bundleId`,
      );
    return { projectId, bundleId };
  });
}

async function* pages(
  list: (cursor?: Cursor, limit?: number) => Promise<Page<Project>>,
): AsyncGenerator<Project> {
  let cursor: Cursor | undefined;
  do {
    const page = await list(cursor, 100);
    yield* page.items;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

/** Every project the store knows: the visible ones, then those pending deletion. */
export async function listAllProjects(store: ActiveStore): Promise<Project[]> {
  const found = new Map<string, Project>();
  for await (const project of pages((c, l) => store.projects.list(c, l)))
    found.set(project.id, project);
  for await (const project of pages((c, l) =>
    store.projects.listPendingDeletion(c, l),
  ))
    found.set(project.id, project);
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** The UTC days a project's subject index holds files for, from one prefix listing. */
export async function subjectIndexDays(
  blob: BlobStore,
  projectId: string,
): Promise<string[]> {
  const prefix = `${subjectIndexPrefix(projectId as never)}d/`;
  const days = new Set<string>();
  let cursor: Cursor | undefined;
  do {
    const page = await blob.list(prefix, cursor, 1000);
    for (const key of page.items) {
      const day = key.slice(prefix.length).split("/")[0] ?? "";
      if (DAY.test(day)) days.add(day);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return [...days].sort();
}

export interface BackfillReport {
  execute: boolean;
  lines: string[];
  totals: PurgeBackfillCounts;
}
const describeCounts = (inventory: number, c: PurgeBackfillCounts) =>
  `${inventory} listed, ${c.missingIndex} without the index entry, ${c.updated} updated, ${c.unchanged} already indexed, ${c.missing} absent${c.notDeleting ? `, ${c.notDeleting} not deleting` : ""}`;

/**
 * Run the backfill against an opened store: one project at a time, manifests from the blob
 * listing, bundles from the inventory (entries for a project the store does not list are
 * reported and skipped).
 */
export async function backfillPurgeIndexes(input: {
  store: ActiveStore;
  blob?: BlobStore;
  manifests: boolean;
  bundles?: readonly { projectId: string; bundleId: string }[];
  execute: boolean;
}): Promise<BackfillReport> {
  const { store, execute } = input;
  if (!hasBackfill(store))
    throw new Error(
      "dynamodb backfill-purge-index needs a DynamoDB store (other stores index these items when they are written)",
    );
  if (input.manifests && !input.blob)
    throw new Error("--manifests needs the stack's blob store");
  const totals: PurgeBackfillCounts = {
    missingIndex: 0,
    updated: 0,
    unchanged: 0,
    missing: 0,
    notDeleting: 0,
  };
  const add = (c: PurgeBackfillCounts) => {
    for (const key of Object.keys(totals) as (keyof PurgeBackfillCounts)[])
      totals[key] += c[key];
  };
  const lines: string[] = [];
  const projects = await listAllProjects(store);
  const known = new Set(projects.map((project) => project.id as string));
  for (const project of projects) {
    const label = `project ${project.id} (${project.slug}${project.deletion ? `, deletion ${project.deletion.state}` : ""})`;
    if (input.manifests && input.blob) {
      const days = await subjectIndexDays(input.blob, project.id);
      const counts = await store.backfillSubjectManifestIndexes(
        days.map((day) => ({ projectId: project.id, day })),
        { execute },
      );
      add(counts);
      lines.push(`${label} manifests: ${describeCounts(days.length, counts)}`);
    }
    const ids = input.bundles?.filter((e) => e.projectId === project.id);
    if (ids?.length) {
      const counts = await store.backfillDeletingBundleIndexes(ids, {
        execute,
      });
      add(counts);
      lines.push(`${label} bundles: ${describeCounts(ids.length, counts)}`);
    }
  }
  const unknown = (input.bundles ?? []).filter((e) => !known.has(e.projectId));
  if (unknown.length)
    lines.push(
      `Skipped ${unknown.length} bundle inventory entr${unknown.length === 1 ? "y" : "ies"} for projects the store does not list`,
    );
  if (!lines.length) lines.push("No projects to examine.");
  lines.push(
    execute
      ? `Wrote the index entry on ${totals.updated} item(s).`
      : `Dry run: ${totals.missingIndex} item(s) lack the index entry. Run again with --execute to write it.`,
  );
  return { execute, lines, totals };
}

export interface DynamodbCommandDeps {
  loadStack(file: string): Promise<{ stack: StackConfig }>;
  readFile?: (path: string) => Promise<string>;
  /** Opens the stack's store and blob store (default: the deployed stack with operator credentials). */
  open?: (
    stack: StackConfig,
    environment: Environment,
  ) => Promise<{
    store: ActiveStore;
    blob?: BlobStore;
    close(): Promise<void>;
  }>;
}
export interface DynamodbCommandOutput {
  output: string;
  ok: boolean;
}

export async function runDynamodbCommand(
  args: readonly string[],
  environment: Environment,
  deps: DynamodbCommandDeps,
): Promise<DynamodbCommandOutput> {
  const [sub, ...rest] = args;
  if (sub !== "backfill-purge-index") throw new Error(DYNAMODB_USAGE);
  const parsed = parseBackfillArgs(rest);
  const { stack } = await deps.loadStack(parsed.stack);
  const bundles =
    parsed.bundles === undefined
      ? undefined
      : parseBundleInventory(
          await (deps.readFile ?? ((p) => readFile(p, "utf8")))(parsed.bundles),
        );
  const open =
    deps.open ??
    (async (target, env) => {
      const resolved =
        target.platform.manifest.id === "aws-lambda"
          ? await resolveOperatorAwsEnvironment(env, { required: false })
          : env;
      return openDeployedStack(target, resolved, undefined, {
        blob: parsed.manifests,
      });
    });
  const opened = await open(stack, environment);
  try {
    const report = await backfillPurgeIndexes({
      store: opened.store,
      ...(opened.blob ? { blob: opened.blob } : {}),
      manifests: parsed.manifests,
      ...(bundles ? { bundles } : {}),
      execute: parsed.execute,
    });
    return { output: report.lines.join("\n"), ok: true };
  } finally {
    await opened.close();
  }
}
