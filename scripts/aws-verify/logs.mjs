import { fileURLToPath } from "node:url";
import { main } from "./lib.mjs";

/**
 * Scans each function's CloudWatch log group over the run window for access-denied lines, ERROR
 * lines and unhandled failures, and reports counts only (a log line can carry request data, so no
 * message is ever printed; open the log group for the text). The window starts at `--since` (an
 * ISO time; default three hours ago). The functions log in JSON format: the platform logger
 * (`packages/platforms/aws-lambda/src/log.ts`) writes records with `"level":"ERROR"`, which the
 * ERROR class matches as before; Lambda also writes `Runtime.*` /
 * `Task timed out` lines for failures outside the handler. `--logs-ignore <regex>` drops
 * known-benign lines from the three classes (they are counted as ignored). Needs
 * `logs:FilterLogEvents` on the groups.
 */
export const probe = {
  name: "logs",
  description:
    "CloudWatch log scan: AccessDenied, ERROR and unhandled errors per function",
  run,
};

const DEFAULT_WINDOW_MS = 3 * 3_600_000;
const MAX_PAGES = 20;
const SETTLE_MS = 20_000;

/** The classes, in the order they are reported. */
export const CLASSES = [
  [
    "AccessDenied",
    /AccessDenied|not authorized to perform|UnauthorizedOperation/,
  ],
  ["ERROR", /\bERROR\b|\[ERROR\]|"level":\s*"error"/],
  [
    "unhandled",
    /Unhandled|Uncaught|Runtime\.[A-Za-z]+|Task timed out|errorType/,
  ],
];

/** CloudWatch filter pattern covering every class (an OR of terms). */
export const FILTER_PATTERN =
  '?AccessDenied ?"not authorized" ?UnauthorizedOperation ?ERROR ?Unhandled ?Uncaught ?"Runtime." ?"Task timed out" ?errorType';

/** Counts per class for `messages`; a line is counted in every class it matches. */
export function classify(messages, ignore) {
  const counts = { ignored: 0 };
  for (const [name] of CLASSES) counts[name] = 0;
  for (const message of messages) {
    const hits = CLASSES.filter(([, pattern]) => pattern.test(message));
    if (!hits.length) continue;
    if (ignore?.test(message)) {
      counts.ignored++;
      continue;
    }
    for (const [name] of hits) counts[name]++;
  }
  return counts;
}

async function scan(ctx, aws, group, startTime, endTime) {
  const messages = [];
  let nextToken;
  for (let page = 0; page < MAX_PAGES; page++) {
    let got;
    for (let attempt = 0; ; attempt++) {
      try {
        got = await aws.json("logs", "Logs_20140328.FilterLogEvents", {
          logGroupName: group,
          startTime,
          endTime,
          filterPattern: FILTER_PATTERN,
          ...(nextToken ? { nextToken } : {}),
        });
        break;
      } catch (error) {
        if (error?.code === "ThrottlingException" && attempt < 4) {
          await ctx.clock.sleep(2000 * 2 ** attempt);
          continue;
        }
        throw error;
      }
    }
    for (const event of got.events ?? []) messages.push(String(event.message));
    nextToken = got.nextToken;
    if (!nextToken) return { messages, truncated: false };
  }
  return { messages, truncated: true };
}

async function run(ctx) {
  const { report, flags } = ctx;
  const aws = await ctx.aws();
  const deployment = await ctx.deployment();
  const settle =
    flags["logs-settle"] === undefined
      ? SETTLE_MS
      : Number(flags["logs-settle"]) * 1000;
  let ignore;
  if (typeof flags["logs-ignore"] === "string")
    ignore = new RegExp(flags["logs-ignore"]);
  const start =
    typeof ctx.config.since === "string"
      ? Date.parse(ctx.config.since)
      : ctx.clock.now() - DEFAULT_WINDOW_MS;
  if (!Number.isFinite(start)) throw new Error("--since must be an ISO time");
  // Log delivery lags the invocation by a few seconds.
  await ctx.clock.sleep(settle);
  const end = ctx.clock.now();
  for (const fn of deployment.functions) {
    const group = `/aws/lambda/${deployment.name}-${fn.id}`;
    let result;
    try {
      result = await scan(ctx, aws, group, start, end);
    } catch (error) {
      if (error?.code === "ResourceNotFoundException") {
        report.fail(
          `logs ${fn.id}: log group exists`,
          "not found (the group is created by Terraform with the function)",
        );
        continue;
      }
      throw error;
    }
    const counts = classify(result.messages, ignore);
    const total = CLASSES.reduce((sum, [name]) => sum + counts[name], 0);
    report.check(
      `logs ${fn.id}: no AccessDenied, ERROR or unhandled lines`,
      total === 0 && !result.truncated,
      () =>
        `${CLASSES.map(([name]) => `${name} ${counts[name]}`).join(", ")}${counts.ignored ? `, ${counts.ignored} ignored` : ""}${result.truncated ? `, scan stopped after ${MAX_PAGES} pages` : ""}`,
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
