import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildEnvelope, realSentry } from "../gcp-verify/sdk-e2e.mjs";
import { main, ok } from "./lib.mjs";

/**
 * The real Sentry SDK through the deployed ingest URL, read back through the API with a minted
 * token (the AWS counterpart of `scripts/gcp-verify/sdk-e2e.mjs`, and the M3h/r1215 e2e): wrong
 * ingest keys are refused, one error class groups into one issue (3, 1, 1), the latest event is
 * readable, a resolved issue reopens on a new event, and a duplicate envelope counts once.
 *
 * The DSN comes from the bootstrap secret in Secrets Manager (`SecretString` is JSON with a `dsn`
 * field, `packages/core/src/deployed-bootstrap.ts`) and is never printed. Expected outcomes:
 * ingest answers 401 or 403 to a missing or wrong key (`packages/http/src/ingest.ts`
 * `service.authenticate`); the API answers 200 on reads with `event:read` and on the issue PUT
 * with `event:write`.
 */
export const probe = {
  name: "sdk",
  description:
    "real Sentry SDK through ingest; grouping, resolve and regress, duplicate envelope",
  run,
};

const eventId = () => randomBytes(16).toString("hex");
/** An error class whose name is unique to this run, so its issue never merges with an earlier run's. */
export function uniqueError(tag, label, index) {
  const error = new Error(`aws ${label} ${index}`);
  Object.defineProperty(error, "name", { value: `${tag}${label}Error` });
  return error;
}

/** The DSN and ids from the bootstrap secret; the key and DSN are registered for scrubbing. */
export async function readBootstrap(ctx) {
  const aws = await ctx.aws();
  const name = await ctx.secretName();
  let value;
  try {
    const got = await aws.json(
      "secretsmanager",
      "secretsmanager.GetSecretValue",
      {
        SecretId: name,
      },
    );
    value = JSON.parse(got.SecretString);
  } catch (error) {
    throw new Error(
      `Cannot read the bootstrap secret (${error instanceof Error ? error.message : "error"}); run the bootstrap first or pass --secret-name`,
    );
  }
  const dsn = new URL(value.dsn);
  ctx.addSecret(value.dsn, "<dsn>");
  ctx.addSecret(dsn.username, "<dsn-key>");
  return {
    dsn: value.dsn,
    publicKey: dsn.username,
    projectId: dsn.pathname.replace(/^\//, ""),
  };
}

async function run(ctx) {
  const { report, config } = ctx;
  const boot = await readBootstrap(ctx);
  const ingest = await ctx.url("ingest");
  const api = await ctx.url("api");
  const base = `/api/0/projects/${config.org}/${config.projectSlug}`;
  const tag = `AWS${config.runId.replace(/[^A-Za-z0-9]/g, "")}`;
  const token = await ctx.mint({
    scopes: ["event:read", "event:write"],
    ttl: "30m",
  });
  const envelopeUrl = (key) =>
    `${ingest}/api/${boot.projectId}/envelope/${key === undefined ? "" : `?sentry_key=${key}`}`;
  const get = (path) => ctx.http("GET", `${api}${path}`, { token });

  // 1. Ingest authentication.
  const body = buildEnvelope(eventId(), `aws ${tag} rejected`);
  const missing = await ctx.http("POST", envelopeUrl(undefined), { body });
  const wrong = await ctx.http("POST", envelopeUrl("0".repeat(32)), { body });
  report.check(
    "ingest rejects a missing and a wrong key",
    [401, 403].includes(missing.status) && [401, 403].includes(wrong.status),
    `missing ${missing.status}, wrong ${wrong.status} [ingest.ts: service.authenticate]`,
  );

  // 2. Grouping through the SDK.
  const factory = ctx.deps.sentry ?? realSentry;
  const sdk = await factory({ dsn: boot.dsn, release: `aws-${tag}` });
  try {
    for (let i = 0; i < 3; i++)
      sdk.captureException(uniqueError(tag, "Alpha", i));
    sdk.captureException(uniqueError(tag, "Beta", 0));
    sdk.captureMessage(`aws ${tag} message`);
    report.check("SDK flushed every event", (await sdk.flush(20_000)) === true);
    const find = (issues, text) =>
      issues.find((issue) => String(issue.title).includes(text));
    let issues;
    try {
      issues = await ctx.poll(
        "issues grouped",
        async () => {
          const rows = (
            (await get(`${base}/issues?limit=100`)).json ?? []
          ).filter((issue) => String(issue.title).includes(tag));
          return rows.length >= 3 && find(rows, `${tag}Alpha`)?.count === "3"
            ? rows
            : undefined;
        },
        { timeoutMs: 120_000, intervalMs: 3000 },
      );
    } catch {
      issues = undefined;
    }
    const alpha = issues && find(issues, `${tag}Alpha`);
    const beta = issues && find(issues, `${tag}Beta`);
    const message = issues && find(issues, `${tag} message`);
    report.check(
      "same error groups into one issue (3, 1, 1)",
      alpha?.count === "3" && beta?.count === "1" && message?.count === "1",
      () =>
        `counts ${alpha?.count ?? "none"}, ${beta?.count ?? "none"}, ${message?.count ?? "none"}`,
    );
    if (!alpha) return;
    const latest = await get(`/api/0/issues/${alpha.id}/events/latest`);
    report.check(
      "latest event is readable",
      ok(latest) && typeof latest.json?.eventID === "string",
      `status ${latest.status}`,
    );

    // 3. Resolve, then a new event reopens the issue.
    const resolved = await ctx.http("PUT", `${api}/api/0/issues/${alpha.id}`, {
      token,
      json: { status: "resolved" },
    });
    report.check(
      "issue resolves through the API",
      ok(resolved) && resolved.json?.status === "resolved",
      `status ${resolved.status}`,
    );
    await ctx.clock.sleep(1500);
    sdk.captureException(uniqueError(tag, "Alpha", 3));
    await sdk.flush(20_000);
    let regressed;
    try {
      regressed = await ctx.poll(
        "regression",
        async () => {
          const issue = (await get(`/api/0/issues/${alpha.id}`)).json;
          return issue?.count === "4" && issue.status === "unresolved"
            ? issue
            : undefined;
        },
        { timeoutMs: 120_000, intervalMs: 3000 },
      );
    } catch {
      regressed = undefined;
    }
    report.check(
      "a new event after resolve reopens the issue (count 4)",
      regressed !== undefined,
    );
  } finally {
    await sdk.close(2000).catch(() => undefined);
  }

  // 4. The same envelope posted twice counts once (EventRepo.put is idempotent on the event id).
  const duplicateId = eventId();
  const text = `aws ${tag} duplicate`;
  const first = await ctx.http("POST", envelopeUrl(boot.publicKey), {
    body: buildEnvelope(duplicateId, text),
  });
  const second = await ctx.http("POST", envelopeUrl(boot.publicKey), {
    body: buildEnvelope(duplicateId, text),
  });
  report.check(
    "a duplicate envelope is accepted",
    ok(first) && ok(second),
    `${first.status}, ${second.status}`,
  );
  const lookup = async () =>
    ((await get(`${base}/issues?limit=100`)).json ?? []).find((issue) =>
      String(issue.title).includes(text),
    );
  let duplicate;
  try {
    await ctx.poll("duplicate recorded", lookup, {
      timeoutMs: 120_000,
      intervalMs: 3000,
    });
    await ctx.clock.sleep(10_000);
    duplicate = await lookup();
  } catch {
    duplicate = undefined;
  }
  report.check(
    "a duplicate envelope is counted once",
    duplicate?.count === "1",
    () => `count ${duplicate?.count ?? "none"}`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
