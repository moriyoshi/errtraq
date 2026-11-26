import { describe, expect, it } from "vitest";
import {
  experiment,
  restore,
  withMembers,
  withoutAgent,
} from "./agent-grant.mjs";
import { dataOf, routerFetch, testContext } from "./testing.mjs";

const agent =
  "serviceAccount:service-123@gcp-sa-pubsub.iam.gserviceaccount.com";
const other = "user:someone@example.test";
const base = () => ({
  etag: "e1",
  bindings: [
    { role: "roles/iam.serviceAccountTokenCreator", members: [agent, other] },
    { role: "roles/iam.serviceAccountUser", members: [other] },
  ],
});

describe("policy helpers", () => {
  it("removes only the agent and adds it back", () => {
    const { policy, removed } = withoutAgent(base());
    expect(removed).toEqual([agent]);
    expect(policy.bindings[0].members).toEqual([other]);
    expect(policy.etag).toBe("e1");
    const back = withMembers(policy, removed);
    expect(back.bindings[0].members).toEqual([other, agent]);
    const emptied = withoutAgent({
      bindings: [
        { role: "roles/iam.serviceAccountTokenCreator", members: [agent] },
      ],
    });
    expect(emptied.policy.bindings).toEqual([]);
    expect(withMembers(emptied.policy, [agent]).bindings).toEqual([
      { role: "roles/iam.serviceAccountTokenCreator", members: [agent] },
    ]);
  });
  it("leaves conditioned bindings alone", () => {
    const policy = {
      bindings: [
        {
          role: "roles/iam.serviceAccountTokenCreator",
          members: [agent],
          condition: { expression: "true" },
        },
      ],
    };
    expect(withoutAgent(policy).removed).toEqual([]);
  });
});

function world({ needed, failSet = false }) {
  let policy = base();
  const sets = [];
  const events = [];
  let pending = [];
  const fetch = routerFetch([
    ["POST", /:getIamPolicy$/, () => ({ body: structuredClone(policy) })],
    [
      "POST",
      /:setIamPolicy$/,
      (_u, init) => {
        if (failSet) return { status: 403 };
        policy = JSON.parse(init.body).policy;
        sets.push(policy);
        // Messages held back while the grant is missing are delivered once it is back.
        const has = policy.bindings.some((b) =>
          (b.members ?? []).includes(agent),
        );
        if (has) {
          events.push(...pending);
          pending = [];
        }
        return { body: policy };
      },
    ],
    [
      "GET",
      /secretmanager/,
      () => ({
        body: {
          payload: { data: dataOf({ dsn: "https://pk@x.test/7", token: "t" }) },
        },
      }),
    ],
    [
      "GET",
      /services\/gcp-g8-(\w+)$/,
      (_u, _i, m) => ({
        body: { uri: `https://${m[1]}.run.test` },
      }),
    ],
    [
      "POST",
      /ingest\.run\.test/,
      (_u, init) => {
        const title = String(init.body).match(/"message":"([^"]+)"/)?.[1];
        const has = policy.bindings.some((b) =>
          (b.members ?? []).includes(agent),
        );
        if (has || !needed) events.push(title);
        else pending.push(title);
        return { status: 200 };
      },
    ],
    [
      "GET",
      /api\.run\.test/,
      () => ({
        body: events.map((title) => ({ title, count: "1" })),
      }),
    ],
  ]);
  return { fetch, sets, policy: () => policy };
}

describe("agent grant experiment", () => {
  const run = async (w) => {
    const state = new Map();
    const t = await testContext({
      fetch: w.fetch,
      flags: { settle: "10", timeout: "30", recover: "30" },
      deps: {
        writeState: async (p, text) => state.set(p, text),
        readState: async () => [...state.values()][0],
      },
    });
    await experiment(t.ctx);
    return t;
  };
  it("records that the grant is not needed when delivery works without it, and restores it", async () => {
    const w = world({ needed: false });
    const t = await run(w);
    expect(t.output()).toContain(
      "RESULT: push delivery worked without the grant",
    );
    expect(w.policy().bindings[0].members).toContain(agent);
    expect(t.ctx.report.summary().fail).toBe(0);
  });
  it("records that the grant is needed when the message only arrives after the restore", async () => {
    const w = world({ needed: true });
    const t = await run(w);
    expect(t.output()).toContain("the grant is needed; keep it");
    expect(w.policy().bindings[0].members).toContain(agent);
    expect(w.sets.length).toBe(2);
  });
  it("skips when there is no grant and fails without changing anything when the set is refused", async () => {
    const empty = world({ needed: false });
    const policy = { bindings: [] };
    empty.fetch.log.length = 0;
    const t = await testContext({
      fetch: routerFetch([
        ["POST", /:getIamPolicy$/, () => ({ body: policy })],
      ]),
    });
    await experiment(t.ctx);
    expect(t.output()).toContain("SKIP agent grant experiment");
    const refused = await run(world({ needed: false, failSet: true }));
    expect(refused.output()).toContain(
      "FAIL the agent's token creator binding is removed",
    );
  });
  it("restores from the saved list and reports a missing state", async () => {
    const w = world({ needed: false });
    const t = await testContext({ fetch: w.fetch });
    expect(await restore(t.ctx, [agent])).toBe(true);
    const none = await testContext({
      fetch: w.fetch,
      deps: {
        readState: async () => {
          throw new Error("x");
        },
      },
    });
    expect(await restore(none.ctx)).toBe(true);
    expect(none.output()).toContain("SKIP restore");
  });
});
