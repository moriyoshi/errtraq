import { describe, expect, it } from "vitest";
import {
  INLINE_LIMIT,
  inlinePolicies,
  probe,
  simulationParams,
} from "./iam.mjs";
import { MATRIX, resolveResource, rowKey, rowsFor } from "./iam-matrix.mjs";
import { runProbe } from "./lib.mjs";
import {
  ACCOUNT,
  awsRouter,
  BUCKET,
  members,
  REGION,
  STACK,
  tag,
  testContext,
  xml,
} from "./testing.mjs";

const FACTS = {
  region: REGION,
  account: ACCOUNT,
  storeTable: `${STACK}-store-v2`,
  kvTable: `${STACK}-kv`,
  bucket: BUCKET,
  secretName: "errtraq/bootstrap/x",
  tableBucketArn: `arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/${STACK}`,
  queues: {
    ingest: `${STACK}-ingest`,
    record: `${STACK}-record.fifo`,
    archive_project: `${STACK}-archive_project`,
  },
};
const ENV = {
  ERRTRAQ_STORE_TABLE: FACTS.storeTable,
  ERRTRAQ_KV_TABLE: FACTS.kvTable,
  ERRTRAQ_BLOB_BUCKET: BUCKET,
  ERRTRAQ_ARCHIVE_WAREHOUSE: FACTS.tableBucketArn,
};

describe("matrix", () => {
  it("never allows and denies the same request in one role", () => {
    for (const [role, all] of Object.entries(MATRIX))
      for (const variant of ["archive", "no-archive"]) {
        const rows = all.filter((r) => !r.stack || r.stack === variant);
        const allowed = new Set(
          rows.filter((r) => r.effect === "allow").map(rowKey),
        );
        for (const row of rows.filter((r) => r.effect === "deny"))
          expect(
            allowed.has(rowKey(row)),
            `${role} ${variant} ${row.action} ${row.resource}`,
          ).toBe(false);
      }
  });
  it("moves the cron role's purge grants to the archive role on an archive stack", () => {
    const purge = (archive) =>
      rowsFor(["cron"], { archive }).rows.find(
        (r) => r.action === "dynamodb:BatchWriteItem" && r.key === "IS|1",
      )?.effect;
    expect(purge(false)).toBe("allow");
    expect(purge(true)).toBe("deny");
    expect(
      rowsFor(["archive"], { archive: true }).rows.find(
        (r) => r.action === "dynamodb:BatchWriteItem" && r.key === "IS|1",
      )?.effect,
    ).toBe("allow");
  });
  it("cites a source for every row and resolves every resource", () => {
    const facts = { ...FACTS, signerKeyArn: "arn:aws:kms:x:y:key/z" };
    for (const [role, rows] of Object.entries(MATRIX))
      for (const row of rows) {
        expect(row.src, `${role} ${row.action}`).toBeTruthy();
        expect(
          resolveResource(row.resource, facts),
          `${role} ${row.resource}`,
        ).toMatch(/^arn:aws:/);
      }
  });
  it("resolves ARNs the way the modules name things", () => {
    expect(resolveResource("store:index:entity-list", FACTS)).toBe(
      `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${FACTS.storeTable}/index/entity-list`,
    );
    expect(resolveResource("object:cron/state", FACTS)).toBe(
      `arn:aws:s3:::${BUCKET}/cron/state`,
    );
    expect(resolveResource("queue:record", FACTS)).toMatch(
      /:sqs:.*record\.fifo$/,
    );
    expect(resolveResource("secret:bootstrap", FACTS)).toMatch(
      /:secret:errtraq\/bootstrap\/x-AbCdEf$/,
    );
    expect(resolveResource("table", FACTS)).toBe(
      `${FACTS.tableBucketArn}/table/verify`,
    );
    expect(
      resolveResource("tablebucket", { ...FACTS, tableBucketArn: undefined }),
    ).toBeUndefined();
    expect(resolveResource("kms:signer", FACTS)).toBeUndefined();
    expect(resolveResource("queue:nope", FACTS)).toBeUndefined();
  });
  it("merges roles of one function: a denial another hosted role allows is dropped", () => {
    const merged = rowsFor(["api", "ingest"]);
    const keys = new Set(
      merged.rows.filter((r) => r.effect === "deny").map(rowKey),
    );
    // ingest allows kv reads that api denies; api allows reads of payloads that ingest denies.
    expect(
      keys.has(rowKey({ action: "dynamodb:GetItem", resource: "kv" })),
    ).toBe(false);
    expect(
      keys.has(
        rowKey({ action: "s3:GetObject", resource: "object:payloads/1/x" }),
      ),
    ).toBe(false);
    expect(merged.unknown).toEqual([]);
    expect(rowsFor(["api", "nope"]).unknown).toEqual(["nope"]);
  });
  it("denies the bootstrap secret to every role but bootstrap", () => {
    const secretDeny = (roles) =>
      rowsFor(roles).rows.some(
        (r) =>
          r.effect === "deny" &&
          r.action === "secretsmanager:GetSecretValue" &&
          r.resource === "secret:bootstrap",
      );
    expect(secretDeny(["api"])).toBe(true);
    expect(secretDeny(["bootstrap"])).toBe(false);
  });
});

describe("simulation request", () => {
  it("carries the leading key and the S3 prefix as context entries", () => {
    const params = simulationParams("arn:role", ["a:b", "a:c"], "arn:res", {
      key: "EV|1",
      prefix: "payloads/",
    });
    expect(params).toMatchObject({
      PolicySourceArn: "arn:role",
      "ActionNames.member.1": "a:b",
      "ActionNames.member.2": "a:c",
      "ResourceArns.member.1": "arn:res",
      "ContextEntries.member.1.ContextKeyName": "dynamodb:LeadingKeys",
      "ContextEntries.member.1.ContextKeyType": "stringList",
      "ContextEntries.member.1.ContextKeyValues.member.1": "EV|1",
      "ContextEntries.member.2.ContextKeyName": "s3:prefix",
      "ContextEntries.member.2.ContextKeyType": "string",
    });
    expect(
      simulationParams("r", ["a:b"], "x", {})[
        "ContextEntries.member.1.ContextKeyName"
      ],
    ).toBeUndefined();
  });
});

/** A fake account: the matrix is the policy, with injectable mistakes. */
function account({
  extraAllow = [],
  missing = [],
  policyChars = 2000,
  managed = 0,
} = {}) {
  const decide = (role, action, resourceArn, ctx) => {
    const rows = rowsFor([role]).rows;
    const same = (row) => {
      const facts = { ...FACTS };
      return (
        row.action === action &&
        resolveResource(row.resource, facts) === resourceArn &&
        (row.key ?? null) === (ctx["dynamodb:LeadingKeys"] ?? null) &&
        (row.prefix ?? null) === (ctx["s3:prefix"] ?? null)
      );
    };
    const row = rows.find(same);
    if (extraAllow.includes(action)) return "allowed";
    if (missing.includes(action)) return "implicitDeny";
    return row?.effect === "allow" ? "allowed" : "implicitDeny";
  };
  const fetcher = awsRouter([
    {
      method: "GET",
      path: /\/configuration$/,
      handle: (request) => {
        const name = request.path.split("/")[3];
        return {
          Role: `arn:aws:iam::${ACCOUNT}:role/${name}`,
          Environment: { Variables: ENV },
        };
      },
    },
    {
      action: "SimulatePrincipalPolicy",
      handle: (request) => {
        const p = request.form;
        const role = p
          .get("PolicySourceArn")
          .split("/")
          .pop()
          .replace(`${STACK}-`, "");
        const ctx = {};
        for (let i = 1; p.get(`ContextEntries.member.${i}.ContextKeyName`); i++)
          ctx[p.get(`ContextEntries.member.${i}.ContextKeyName`)] = p.get(
            `ContextEntries.member.${i}.ContextKeyValues.member.1`,
          );
        const results = [];
        for (let i = 1; p.get(`ActionNames.member.${i}`); i++) {
          const action = p.get(`ActionNames.member.${i}`);
          results.push(
            tag("EvalActionName", action) +
              tag(
                "EvalDecision",
                decide(role, action, p.get("ResourceArns.member.1"), ctx),
              ) +
              "<MatchedStatements><member><SourcePolicyId>x</SourcePolicyId></member></MatchedStatements>",
          );
        }
        return xml(
          "SimulatePrincipalPolicy",
          `<EvaluationResults>${members(results)}</EvaluationResults><IsTruncated>false</IsTruncated>`,
        );
      },
    },
    {
      action: "ListRolePolicies",
      handle: () =>
        xml(
          "ListRolePolicies",
          `<PolicyNames>${members(["logs", "capability-0"])}</PolicyNames><IsTruncated>false</IsTruncated>`,
        ),
    },
    {
      action: "GetRolePolicy",
      handle: (request) => {
        const padding = "x".repeat(
          request.form.get("PolicyName") === "logs" ? 100 : policyChars,
        );
        const doc = JSON.stringify(
          {
            Version: "2012-10-17",
            Statement: [
              { Effect: "Allow", Action: "s3:GetObject", Resource: padding },
            ],
          },
          null,
          2,
        );
        return xml(
          "GetRolePolicy",
          tag("PolicyDocument", encodeURIComponent(doc)),
        );
      },
    },
    {
      action: "ListAttachedRolePolicies",
      handle: () =>
        xml(
          "ListAttachedRolePolicies",
          `<AttachedPolicies>${members(Array(managed).fill("<PolicyName>p</PolicyName>"))}</AttachedPolicies>`,
        ),
    },
  ]);
  return fetcher;
}

describe("iam probe", () => {
  it("passes when the roles hold exactly the matrix", async () => {
    const { ctx, output } = await testContext({
      deps: { awsFetch: account() },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary().fail, output()).toBe(0);
    // Four checks per function: allowed, denied, size, managed.
    expect(ctx.report.summary().pass).toBe(20);
    expect(output()).not.toContain(ACCOUNT);
    expect(output()).not.toContain(BUCKET);
  });
  it("fails a role that can do something the matrix denies, naming the request and its source", async () => {
    const { ctx, output } = await testContext({
      deps: { awsFetch: account({ extraAllow: ["dynamodb:Scan"] }) },
    });
    await runProbe(probe, ctx);
    expect(output()).toMatch(
      /FAIL iam api: expected-denied requests \(\d+\): \d+ wrong: dynamodb:Scan on store was allowed \[infra\/modules\/aws\/dynamodb\/main\.tf/,
    );
  });
  it("fails a role that lost a needed permission", async () => {
    const { ctx, output } = await testContext({
      deps: { awsFetch: account({ missing: ["sqs:SendMessage"] }) },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain("FAIL iam ingest: expected-allowed requests");
    expect(output()).toContain(
      "sqs:SendMessage on queue:ingest was implicitDeny",
    );
  });
  it("fails inline policies over the 10240 limit and attached managed policies", async () => {
    const { ctx, output } = await testContext({
      deps: { awsFetch: account({ policyChars: 11_000, managed: 1 }) },
    });
    await runProbe(probe, ctx);
    expect(output()).toMatch(
      /FAIL iam cron: inline policies fit 10240 characters: 11\d{3} of 10240/,
    );
    expect(output()).toContain("FAIL iam cron: no managed policy attached");
  });
  it("evaluates the release role's rows instead of skipping", async () => {
    const deployment = {
      name: STACK,
      functions: [{ id: "release", roles: ["release"], http: [] }],
      physicalQueues: {
        ingest: FACTS.queues.ingest,
        record: FACTS.queues.record,
      },
      outputs: {},
    };
    const { ctx, output } = await testContext({
      deps: { deployment: async () => deployment, awsFetch: account() },
    });
    await runProbe(probe, ctx);
    expect(output()).not.toContain("SKIP");
    expect(output()).not.toContain("FAIL");
    expect(ctx.report.summary().fail, output()).toBe(0);
    expect(ctx.report.summary().pass).toBeGreaterThanOrEqual(4);
  });
  it("evaluates the archive role's rows, queue included, instead of skipping", async () => {
    const deployment = {
      name: STACK,
      functions: [{ id: "archive", roles: ["archive"], http: [] }],
      physicalQueues: {
        ingest: FACTS.queues.ingest,
        record: FACTS.queues.record,
        archive_project: FACTS.queues.archive_project,
      },
      outputs: {},
    };
    const { ctx, output } = await testContext({
      deps: { deployment: async () => deployment, awsFetch: account() },
    });
    await runProbe(probe, ctx);
    expect(output()).not.toContain("SKIP");
    expect(output()).not.toContain("FAIL");
    expect(output()).not.toContain("rows skipped");
    expect(ctx.report.summary().fail, output()).toBe(0);
    expect(ctx.report.summary().pass).toBeGreaterThanOrEqual(4);
  });
  it("skips roles without a matrix", async () => {
    const deployment = {
      name: STACK,
      functions: [{ id: "x", roles: ["nope"], http: [] }],
      physicalQueues: {},
      outputs: {},
    };
    const { ctx, output } = await testContext({
      deps: { deployment: async () => deployment, awsFetch: account() },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain(
      "SKIP iam x: role nope: no matrix for this role",
    );
  });
});

describe("inline policy sizes", () => {
  it("counts compact JSON like IAM and the limit is the module's", async () => {
    const aws = await (
      await testContext({ deps: { awsFetch: account({ policyChars: 500 }) } })
    ).ctx.aws();
    const result = await inlinePolicies(aws, "r");
    expect(result.count).toBe(2);
    expect(result.size).toBeGreaterThan(600);
    expect(result.size).toBeLessThan(INLINE_LIMIT);
  });
});
