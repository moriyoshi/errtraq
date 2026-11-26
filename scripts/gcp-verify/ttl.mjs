import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main, ok } from "./lib.mjs";

/**
 * Firestore TTL deletion lag (G8 run 1 could not measure it: the document was still there 48
 * minutes after expiry when the stack was destroyed). `plant` runs at the very start of run 2, as
 * soon as the KV database exists; `check` at teardown (or any time in between) records the bounds
 * of the lag, because the lag of a deletion nobody watched is only known between the last time the
 * document was seen and the first time it was missing. `watch` polls for `--minutes`.
 *
 * Only the KV database is used (the Cloud SQL stack has no Firestore store). Time comes from the
 * injectable clock, so the numbers are exactly what the operator machine observed.
 */
export const probe = {
  name: "ttl",
  description: "Firestore TTL deletion lag of a planted KV document",
  run,
};

const statePath = (ctx) => resolve(ctx.config.stateDir, "g8-ttl-lag.json");
const read = (ctx) =>
  (ctx.deps.readState ?? ((path) => readFile(path, "utf8")))(statePath(ctx));
const write = (ctx, state) =>
  (
    ctx.deps.writeState ??
    (async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    })
  )(statePath(ctx), JSON.stringify(state));

const database = (ctx) =>
  `https://firestore.googleapis.com/v1/${ctx.names.database("kv")}`;

export async function ttlPolicy(ctx) {
  const response = await ctx.http(
    "GET",
    `${database(ctx)}/collectionGroups/kv/fields/expireAt`,
  );
  ctx.report.check(
    "the KV expireAt field has an ACTIVE TTL policy",
    ok(response) && response.json?.ttlConfig?.state === "ACTIVE",
    () =>
      `ttl ${response.json?.ttlConfig?.state ?? "none"} (${response.status})`,
  );
}

export async function plant(ctx) {
  const key = `g8-ttl-lag-${ctx.config.runId}`;
  const now = ctx.clock.now();
  const expireAt = new Date(
    now + Number(ctx.flags["expire-in"] ?? 0) * 1000,
  ).toISOString();
  const response = await ctx.http(
    "PATCH",
    `${database(ctx)}/documents/kv/${key}`,
    {
      json: {
        fields: {
          v: { stringValue: "x" },
          expireAt: { timestampValue: expireAt },
        },
      },
    },
  );
  if (
    !ctx.report.check(
      "TTL document planted",
      ok(response),
      `status ${response.status}`,
    )
  )
    return;
  await write(ctx, { key, expireAt, plantedAt: now, lastSeenAt: now });
  ctx.report.info(
    "TTL",
    `planted, expiring at its creation; run \`--only check\` at teardown (Firestore documents TTL deletion as typically within 24 hours, so a long lag is not a failure)`,
  );
}

/** One look at the document. Returns true once it is gone. */
export async function check(ctx) {
  let state;
  try {
    state = JSON.parse(await read(ctx));
  } catch {
    ctx.report.skip("TTL deletion", "no planted document (run plant first)");
    return false;
  }
  const response = await ctx.http(
    "GET",
    `${database(ctx)}/documents/kv/${state.key}`,
  );
  const now = ctx.clock.now();
  const minutes = (ms) => Math.round(ms / 6000) / 10;
  const sinceExpiry = now - Date.parse(state.expireAt);
  if (response.status === 404) {
    const lower = Math.max(0, state.lastSeenAt - Date.parse(state.expireAt));
    ctx.report.pass(
      "TTL deleted the expired document",
      `lag between ${minutes(lower)} and ${minutes(sinceExpiry)} minutes after expiry`,
    );
    return true;
  }
  if (ok(response)) {
    await write(ctx, { ...state, lastSeenAt: now });
    ctx.report.skip(
      "TTL deletion",
      `the document still exists ${minutes(sinceExpiry)} minutes after expiry`,
    );
    return false;
  }
  ctx.report.fail("TTL deletion", `status ${response.status}`);
  return false;
}

export async function watch(ctx) {
  const minutes = Number(ctx.flags.minutes ?? 30);
  const interval = Number(ctx.flags.interval ?? 300) * 1000;
  const stop = ctx.clock.now() + minutes * 60_000;
  while (true) {
    // Only the last look is reported: intermediate absences would print a SKIP per round.
    const quiet = Object.create(ctx.report);
    quiet.skip = () => undefined;
    if (await check({ ...ctx, report: quiet })) return;
    if (ctx.clock.now() >= stop) break;
    await ctx.clock.sleep(interval);
  }
  await check(ctx);
}

async function run(ctx) {
  const steps = { policy: ttlPolicy, plant, check, watch };
  for (const name of String(ctx.flags.only ?? "policy,plant").split(","))
    if (steps[name]) await steps[name](ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
