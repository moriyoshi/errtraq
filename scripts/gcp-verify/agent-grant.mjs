import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main, ok } from "./lib.mjs";
import { buildEnvelope } from "./sdk-e2e.mjs";

/**
 * G8 run 2 experiment (G8_RUN1_PLAN 6.4a): is `roles/iam.serviceAccountTokenCreator` of the
 * Pub/Sub service agent on the push account still needed for OIDC push? The module grants it
 * because older documentation says so; newer service agents may not need it. Steps: remove the
 * agent's binding through the IAM API, wait for propagation, send an event through ingest, and see
 * whether it is recorded; always restore the binding in a `finally` (and `--only restore` repairs
 * from the saved state if the run was interrupted). Terraform stays the owner of the grant: it
 * would re-add it on the next apply anyway, the experiment never touches Terraform state.
 */
export const probe = {
  name: "agent-grant",
  description:
    "does OIDC push still work without the Pub/Sub service agent's token creator grant",
  run,
};

const ROLE = "roles/iam.serviceAccountTokenCreator";
const AGENT = /gcp-sa-pubsub\.iam\.gserviceaccount\.com$/;

const statePath = (ctx) => resolve(ctx.config.stateDir, "g8-agent-grant.json");
const iamUrl = (ctx, action) =>
  `https://iam.googleapis.com/v1/projects/${ctx.config.project}/serviceAccounts/${ctx.names.pushServiceAccount}:${action}`;

/** A copy of the policy without the agent members of the token creator role. */
export function withoutAgent(policy) {
  const removed = [];
  const bindings = [];
  for (const binding of policy.bindings ?? []) {
    if (binding.role !== ROLE || binding.condition) {
      bindings.push(binding);
      continue;
    }
    const keep = (binding.members ?? []).filter((member) => {
      const isAgent = AGENT.test(member);
      if (isAgent) removed.push(member);
      return !isAgent;
    });
    if (keep.length) bindings.push({ ...binding, members: keep });
  }
  return { policy: { ...policy, bindings }, removed };
}

/** A copy of the policy with `members` added to the unconditioned token creator binding. */
export function withMembers(policy, members) {
  const bindings = [...(policy.bindings ?? [])];
  const index = bindings.findIndex(
    (binding) => binding.role === ROLE && !binding.condition,
  );
  if (index < 0) bindings.push({ role: ROLE, members: [...members] });
  else
    bindings[index] = {
      ...bindings[index],
      members: [...new Set([...(bindings[index].members ?? []), ...members])],
    };
  return { ...policy, bindings };
}

async function getPolicy(ctx) {
  return ctx.http("POST", iamUrl(ctx, "getIamPolicy"), {
    json: { options: { requestedPolicyVersion: 3 } },
  });
}
const setPolicy = (ctx, policy) =>
  ctx.http("POST", iamUrl(ctx, "setIamPolicy"), { json: { policy } });

/** Re-add the removed members (from the saved state) and verify. Returns true when restored. */
export async function restore(ctx, members) {
  const { report } = ctx;
  let list = members;
  if (!list) {
    try {
      list = JSON.parse(
        await (ctx.deps.readState ?? ((path) => readFile(path, "utf8")))(
          statePath(ctx),
        ),
      ).removed;
    } catch {
      report.skip("restore", "no saved state, nothing was removed");
      return true;
    }
  }
  const current = await getPolicy(ctx);
  if (!ok(current)) {
    report.fail("restore: policy readable", `status ${current.status}`);
    return false;
  }
  const put = await setPolicy(ctx, withMembers(current.json, list));
  const after = await getPolicy(ctx);
  const back = (after.json?.bindings ?? []).some(
    (binding) =>
      binding.role === ROLE &&
      !binding.condition &&
      list.every((member) => (binding.members ?? []).includes(member)),
  );
  report.check(
    "the service agent's token creator grant is restored",
    ok(put) && back,
    () => `set ${put.status}, present ${back}`,
  );
  return ok(put) && back;
}

async function recorded(ctx, text, timeoutMs) {
  const boot = await ctx.bootstrap();
  const api = await ctx.url("api");
  try {
    return Boolean(
      await ctx.poll(
        "event recorded",
        async () =>
          (
            await ctx.http(
              "GET",
              `${api}/api/0/projects/${ctx.config.org}/${ctx.config.projectSlug}/issues/?limit=100`,
              { token: boot.token },
            )
          ).json?.find((item) => String(item.title).includes(text)),
        { timeoutMs, intervalMs: 5000 },
      ),
    );
  } catch {
    return false;
  }
}

export async function experiment(ctx) {
  const { report, clock } = ctx;
  const policy = await getPolicy(ctx);
  if (
    !report.check(
      "the push account policy is readable",
      ok(policy),
      `status ${policy.status}`,
    )
  )
    return;
  const { policy: reduced, removed } = withoutAgent(policy.json);
  if (removed.length === 0)
    return report.skip(
      "agent grant experiment",
      "the service agent holds no unconditioned token creator binding on the push account",
    );
  const write =
    ctx.deps.writeState ??
    (async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    });
  await write(statePath(ctx), JSON.stringify({ removed }));
  const boot = await ctx.bootstrap();
  const ingest = await ctx.url("ingest");
  let deliveredWhileRemoved = false;
  let deliveredAfterRestore = false;
  let restored = false;
  let changed = false;
  const text = `g8 agent grant ${ctx.config.runId}`;
  try {
    const put = await setPolicy(ctx, reduced);
    changed = ok(put);
    if (
      !report.check(
        "the agent's token creator binding is removed",
        ok(put),
        `status ${put.status}, ${removed.length} member(s)`,
      )
    )
      return;
    const settle = Number(ctx.flags.settle ?? 120);
    report.info("waiting for IAM propagation", `${settle} s`);
    await clock.sleep(settle * 1000);
    const sent = await ctx.http(
      "POST",
      `${ingest}/api/${boot.projectId}/envelope/?sentry_key=${boot.publicKey}`,
      {
        token: "none",
        body: buildEnvelope(randomBytes(16).toString("hex"), text),
      },
    );
    report.check(
      "ingest accepts the envelope",
      ok(sent),
      `status ${sent.status}`,
    );
    deliveredWhileRemoved = await recorded(
      ctx,
      text,
      Number(ctx.flags.timeout ?? 300) * 1000,
    );
  } finally {
    // A refused change left the policy as it was; there is nothing to put back.
    restored = changed ? await restore(ctx, removed) : false;
  }
  if (!restored) return;
  if (!deliveredWhileRemoved)
    deliveredAfterRestore = await recorded(
      ctx,
      text,
      Number(ctx.flags.recover ?? 600) * 1000,
    );
  if (deliveredWhileRemoved)
    report.info(
      "RESULT",
      "push delivery worked without the grant: it is not needed for this project's agent; the module may drop it (record the agent's creation date, older agents behave differently)",
    );
  else if (deliveredAfterRestore)
    report.info(
      "RESULT",
      "no delivery without the grant, the same message arrived after it was restored: the grant is needed; keep it",
    );
  else
    report.info(
      "RESULT",
      "no delivery without the grant and none after the restore: inconclusive (backoff or another fault); rerun after checking the dead-letter and consumer logs",
    );
}

async function run(ctx) {
  const steps = { experiment, restore: (c) => restore(c) };
  for (const name of String(ctx.flags.only ?? "experiment").split(","))
    if (steps[name]) await steps[name](ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
