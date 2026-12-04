import {
  deriveDeployment,
  type QueueTriggerSettings,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import { resolveOperatorAwsEnvironment } from "./aws-credentials.js";
import { createCloudflareDeadLetterSource } from "./dlq-cloudflare.js";
import { createPubSubDeadLetterSource } from "./dlq-pubsub.js";
import {
  type DeadLetterSource,
  formatReplay,
  replayDeadLetters,
} from "./dlq-replay.js";
import { createSqsDeadLetterSource } from "./dlq-sqs.js";
import { resolveOperatorGcpCredentials } from "./gcp-credentials.js";

export const QUEUE_USAGE =
  "Usage: errtraq queue replay-dlq --stack <file> --queue <name> [--max <n>] [--execute]\n       (--queue is a topic (ingest, archive.project, notifications, record) or a physical queue of the stack; without --execute nothing is changed, and --max defaults to 1000)";

type Environment = Readonly<Record<string, string | undefined>>;
const DEFAULT_MAX = 1000;
const MAX_LIMIT = 1_000_000;

export interface ReplayArgs {
  stack: string;
  queue: string;
  max: number;
  execute: boolean;
}
/** Parse the flags of `errtraq queue replay-dlq`; every flag may be given once. */
export function parseReplayArgs(args: readonly string[]): ReplayArgs {
  const values = new Map<string, string>();
  let execute = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] as string;
    if (flag === "--execute") {
      if (execute) throw new Error(QUEUE_USAGE);
      execute = true;
      continue;
    }
    const value = args[i + 1];
    if (
      !["--stack", "--queue", "--max"].includes(flag) ||
      value === undefined ||
      value.startsWith("--") ||
      values.has(flag)
    )
      throw new Error(QUEUE_USAGE);
    values.set(flag, value);
    i++;
  }
  const stack = values.get("--stack");
  const queue = values.get("--queue");
  if (!stack || !queue)
    throw new Error("queue replay-dlq requires --stack and --queue");
  const raw = values.get("--max");
  const max = raw === undefined ? DEFAULT_MAX : Number(raw);
  if (!/^[0-9]+$/.test(raw ?? "1") || !(max >= 1 && max <= MAX_LIMIT))
    throw new Error(`--max must be an integer from 1 to ${MAX_LIMIT}`);
  return { stack, queue, max, execute };
}

/** The queue a command names, resolved against the stack. */
export interface ReplayTarget {
  /** The stack's queue adapter (`queue-sqs`, `queue-pubsub`, `queue-cf`, `queue-nats`, ...). */
  adapter: string;
  stackName: string;
  /** The physical queue key; the topics in `topics` all land here. */
  physical: string;
  topics: string[];
  /** The adapter selection's resolved config (never contains a secret: those are references). */
  config: Record<string, unknown>;
}
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/**
 * Find the physical queue `requested` names (a topic or a physical key) among the queues the
 * stack deploys, and require that it has a dead-letter queue.
 */
export function resolveReplayTarget(
  stack: StackConfig,
  requested: string,
): ReplayTarget {
  const routes = stack.queue.infra.topics?.routes ?? {};
  const settings = new Map<string, QueueTriggerSettings>();
  for (const trigger of deriveDeployment(stack).triggers)
    if (trigger.kind === "queue")
      settings.set(trigger.physical, trigger.settings);
  const topicRoute = Object.hasOwn(routes, requested)
    ? (routes as Record<string, { physical: string } | undefined>)[requested]
    : undefined;
  const physical = topicRoute?.physical ?? requested;
  const found = settings.get(physical);
  if (!found)
    throw new Error(
      `No queue ${requested} in this stack; the deployed queues are ${[...settings.keys()].sort().join(", ") || "none"}${
        topicRoute
          ? ` (topic ${requested} maps to ${physical}, which is not deployed)`
          : ""
      }`,
    );
  if (found.dlq?.enabled !== true)
    throw new Error(
      `Queue ${physical} has no dead-letter queue (dlq is off or the queue adapter keeps none)`,
    );
  const topics = Object.entries(routes).flatMap(([topic, route]) =>
    (route as { physical?: string } | undefined)?.physical === physical
      ? [topic]
      : [],
  );
  const config =
    stack.queue.config &&
    typeof stack.queue.config === "object" &&
    !Array.isArray(stack.queue.config)
      ? (stack.queue.config as Record<string, unknown>)
      : {};
  return {
    adapter: stack.queue.manifest.id,
    stackName: stack.name,
    physical,
    topics,
    config,
  };
}

/** The subset of `@moriyoshi/errtraq-queue-nats` the command uses (loaded only for a NATS stack). */
export interface NatsModule {
  connectJetStream(options: {
    servers: string[];
    auth: "none" | "token" | "userpass" | "creds";
    secret?: () => Promise<string>;
    name?: string;
  }): Promise<{ close(): Promise<void> } & object>;
  createNatsDeadLetterReplay(options: {
    transport: never;
    streamPrefix: string;
    physical: string;
    grouped: boolean;
    groupPartitions: number;
  }): DeadLetterSource<unknown>;
}
export interface QueueCommandDeps {
  /** Loads a stack file (the CLI entry's loader). */
  loadStack(file: string): Promise<{ stack: StackConfig }>;
  /** Replaces the platform clients (tests); returns the source and what to close afterwards. */
  createSource?: (
    target: ReplayTarget,
    environment: Environment,
  ) => Promise<{
    source: DeadLetterSource<unknown>;
    close?: () => Promise<void>;
  }>;
  fetch?: typeof fetch;
  loadNats?: () => Promise<NatsModule>;
}
export interface QueueCommandOutput {
  output: string;
  /** False when the run stopped early or could not start: the exit code is non-zero. */
  ok: boolean;
}

/** `sourceName` and `deadLetterName`, following the module naming contracts. */
export function sqsNames(target: ReplayTarget): {
  sourceName: string;
  deadLetterName: string;
} {
  // Only the `record` queue is FIFO (the module's `fifo` input), and its names end in `.fifo`.
  const suffix = target.physical === "record" ? ".fifo" : "";
  const base = `${target.stackName}-${target.physical}`;
  return {
    sourceName: `${base}${suffix}`,
    deadLetterName: `${base}-dlq${suffix}`,
  };
}
export function pubsubNames(target: ReplayTarget, projectId: string) {
  const base = `${target.stackName}-${target.physical}`;
  return {
    topic: `projects/${projectId}/topics/${base}`,
    subscription: `projects/${projectId}/subscriptions/${base}-dlq`,
  };
}
export function cloudflareNames(target: ReplayTarget) {
  // The queues module turns identifier underscores into hyphens.
  const base = `${target.stackName}-${target.physical.replaceAll("_", "-")}`;
  return { sourceName: base, deadLetterName: `${base}-dlq` };
}

async function defaultSource(
  target: ReplayTarget,
  environment: Environment,
  deps: QueueCommandDeps,
): Promise<{
  source: DeadLetterSource<unknown>;
  close?: () => Promise<void>;
}> {
  const config = target.config;
  if (target.adapter === "queue-sqs") {
    const resolved = await resolveOperatorAwsEnvironment(environment, {
      required: true,
    });
    const region = resolved.AWS_REGION ?? resolved.AWS_DEFAULT_REGION;
    if (!region)
      throw new Error(
        "Set AWS_REGION (or a region in the selected AWS profile)",
      );
    return {
      source: (await createSqsDeadLetterSource({
        region,
        credentials: () => ({
          accessKeyId: resolved.AWS_ACCESS_KEY_ID ?? "",
          secretAccessKey: resolved.AWS_SECRET_ACCESS_KEY ?? "",
          ...(resolved.AWS_SESSION_TOKEN
            ? { sessionToken: resolved.AWS_SESSION_TOKEN }
            : {}),
        }),
        ...sqsNames(target),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      })) as DeadLetterSource<unknown>,
    };
  }
  if (target.adapter === "queue-pubsub") {
    const projectId = text(config.projectId);
    const region = text(config.region);
    if (!projectId || !region)
      throw new Error("The queue selection has no projectId and region");
    const names = pubsubNames(target, projectId);
    const { tokens } = await resolveOperatorGcpCredentials(environment);
    return {
      source: createPubSubDeadLetterSource({
        tokens,
        ...names,
        region,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(text(config.endpoint) ? { endpoint: text(config.endpoint) } : {}),
      }) as DeadLetterSource<unknown>,
    };
  }
  if (target.adapter === "queue-cf") {
    const accountId = text(config.accountId);
    const token = environment.CLOUDFLARE_API_TOKEN;
    if (!accountId) throw new Error("The queue selection has no accountId");
    if (!token)
      throw new Error(
        "Set CLOUDFLARE_API_TOKEN to an API token with Queues Write (the one Terraform uses works)",
      );
    return {
      source: (await createCloudflareDeadLetterSource({
        accountId,
        token,
        ...cloudflareNames(target),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      })) as DeadLetterSource<unknown>,
    };
  }
  if (target.adapter === "queue-nats") {
    const nats = await (
      deps.loadNats ??
      (() =>
        import(
          "@moriyoshi/errtraq-queue-nats"
        ) as unknown as Promise<NatsModule>)
    )();
    const auth = text(config.auth) ?? "none";
    if (!["none", "token", "userpass", "creds"].includes(auth))
      throw new Error("The queue selection has an unknown NATS auth");
    const secret = environment.ERRTRAQ_NATS_CREDENTIALS;
    if (auth !== "none" && !secret)
      throw new Error(
        "Set ERRTRAQ_NATS_CREDENTIALS to the NATS credential (the token, user:password, or the .creds content)",
      );
    const servers = Array.isArray(config.servers)
      ? config.servers.filter((s): s is string => typeof s === "string")
      : [];
    if (!servers.length) throw new Error("The queue selection has no servers");
    const transport = await nats.connectJetStream({
      servers,
      auth: auth as "none" | "token" | "userpass" | "creds",
      ...(secret ? { secret: async () => secret } : {}),
      name: "errtraq-replay-dlq",
    });
    return {
      source: nats.createNatsDeadLetterReplay({
        transport: transport as never,
        streamPrefix: text(config.streamPrefix) ?? "errtraq",
        physical: target.physical,
        grouped: target.physical === "record",
        groupPartitions:
          typeof config.groupPartitions === "number"
            ? config.groupPartitions
            : 16,
      }) as DeadLetterSource<unknown>,
      close: () => transport.close(),
    };
  }
  throw new Error(
    `The queue adapter ${target.adapter} keeps no durable dead-letter queue to replay (in-process queues lose their messages on exit)`,
  );
}

/** `errtraq queue replay-dlq`: see {@link replayDeadLetters}. */
export async function runQueueCommand(
  args: readonly string[],
  environment: Environment,
  deps: QueueCommandDeps,
): Promise<QueueCommandOutput> {
  const [sub, ...rest] = args;
  if (sub !== "replay-dlq") throw new Error(QUEUE_USAGE);
  const parsed = parseReplayArgs(rest);
  const { stack } = await deps.loadStack(parsed.stack);
  const target = resolveReplayTarget(stack, parsed.queue);
  const opened = await (
    deps.createSource ?? ((t, e) => defaultSource(t, e, deps))
  )(target, environment);
  try {
    const report = await replayDeadLetters(opened.source, {
      max: parsed.max,
      execute: parsed.execute,
    });
    const topics = target.topics.length
      ? ` (carries ${target.topics.join(", ")})`
      : "";
    return {
      output: `Queue ${target.physical}${topics}\n${formatReplay(report)}`,
      ok: !report.failure,
    };
  } finally {
    await opened.close?.().catch(() => undefined);
  }
}
