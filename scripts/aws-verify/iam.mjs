import { fileURLToPath } from "node:url";
import { child, children, textOf } from "./aws.mjs";
import { resolveResource, rowsFor } from "./iam-matrix.mjs";
import { main } from "./lib.mjs";

/**
 * Effective permissions of each generated Lambda role, by `iam:SimulatePrincipalPolicy` on the
 * stack's own resources, against the data-driven matrix in `iam-matrix.mjs` (grants derived from
 * `infra/modules/aws/*`). Per function: one check that every expected-allowed request is allowed,
 * one that every expected-denied request is not, and one for the inline-policy size against the
 * 10240-character IAM limit (the `lambda-app` module's own precondition) plus that no managed
 * policy is attached. The simulator evaluates the role's identity policies only: bucket policies
 * (the TLS deny) and service control policies are out of its reach. Needs `iam:SimulatePrincipalPolicy`,
 * `iam:ListRolePolicies`, `iam:GetRolePolicy`, `iam:ListAttachedRolePolicies` and
 * `lambda:GetFunctionConfiguration`.
 */
export const probe = {
  name: "iam",
  description:
    "effective permissions of the Lambda roles (SimulatePrincipalPolicy) and inline policy sizes",
  run,
};

export const INLINE_LIMIT = 10240;

/** The simulation request for one resource and context: a flat Query-protocol parameter map. */
export function simulationParams(roleArn, actions, resource, row) {
  const params = { PolicySourceArn: roleArn };
  actions.forEach((action, i) => {
    params[`ActionNames.member.${i + 1}`] = action;
  });
  params["ResourceArns.member.1"] = resource;
  const entries = [];
  if (row.key !== undefined)
    entries.push(["dynamodb:LeadingKeys", "stringList", row.key]);
  if (row.prefix !== undefined)
    entries.push(["s3:prefix", "string", row.prefix]);
  entries.forEach(([name, type, value], i) => {
    params[`ContextEntries.member.${i + 1}.ContextKeyName`] = name;
    params[`ContextEntries.member.${i + 1}.ContextKeyType`] = type;
    params[`ContextEntries.member.${i + 1}.ContextKeyValues.member.1`] = value;
  });
  return params;
}

/** `{ action: decision }` for one simulation call, following pagination. */
async function simulate(aws, params) {
  const decisions = {};
  let marker;
  do {
    const tree = await aws.query("iam", "SimulatePrincipalPolicy", {
      ...params,
      ...(marker ? { Marker: marker } : {}),
    });
    const result = child(
      tree,
      "SimulatePrincipalPolicyResponse/SimulatePrincipalPolicyResult",
    );
    for (const item of children(child(result, "EvaluationResults"), "member"))
      decisions[textOf(item, "EvalActionName")] = textOf(item, "EvalDecision");
    marker =
      textOf(result, "IsTruncated") === "true"
        ? textOf(result, "Marker")
        : undefined;
  } while (marker);
  return decisions;
}

/** Inline policy sizes (compact JSON, the way IAM counts) and attached managed policy count. */
export async function inlinePolicies(aws, roleName) {
  const names = [];
  let marker;
  do {
    const tree = await aws.query("iam", "ListRolePolicies", {
      RoleName: roleName,
      ...(marker ? { Marker: marker } : {}),
    });
    const result = child(
      tree,
      "ListRolePoliciesResponse/ListRolePoliciesResult",
    );
    for (const item of children(child(result, "PolicyNames"), "member"))
      names.push(item.text.trim());
    marker =
      textOf(result, "IsTruncated") === "true"
        ? textOf(result, "Marker")
        : undefined;
  } while (marker);
  let size = 0;
  for (const name of names) {
    const tree = await aws.query("iam", "GetRolePolicy", {
      RoleName: roleName,
      PolicyName: name,
    });
    const document = textOf(
      tree,
      "GetRolePolicyResponse/GetRolePolicyResult/PolicyDocument",
    );
    size += JSON.stringify(
      JSON.parse(decodeURIComponent(document ?? "{}")),
    ).length;
  }
  const attached = await aws.query("iam", "ListAttachedRolePolicies", {
    RoleName: roleName,
  });
  const managed = children(
    child(
      attached,
      "ListAttachedRolePoliciesResponse/ListAttachedRolePoliciesResult/AttachedPolicies",
    ),
    "member",
  ).length;
  return { count: names.length, size, managed };
}

const arnParts = (arn) => {
  const [, partition, , , account, resource] = String(arn).split(":");
  return { partition, account, roleName: resource?.split("/").pop() };
};

async function run(ctx) {
  const { report, config } = ctx;
  const aws = await ctx.aws();
  const deployment = await ctx.deployment();
  const stack = deployment.name;

  // 1. Facts of the deployed functions: role ARNs and the bindings that name the resources.
  const functions = [];
  const env = {};
  for (const fn of deployment.functions) {
    const name = `${stack}-${fn.id}`;
    const got = await aws.rest(
      "lambda",
      "GET",
      `/2015-03-31/functions/${name}/configuration`,
    );
    Object.assign(env, got.Environment?.Variables ?? {});
    functions.push({
      ...fn,
      name,
      roleArn: got.Role,
      env: got.Environment?.Variables ?? {},
    });
  }
  const { partition, account } = arnParts(functions[0]?.roleArn);
  const queueName = (topic) => {
    const keys = deployment.physicalQueues;
    const key = keys[topic] ? topic : topic === "ingest" ? "shared" : undefined;
    return key && keys[key]
      ? `${stack}-${key}${keys[key].fifo ? ".fifo" : ""}`
      : undefined;
  };
  // Some jobs move to the archive role when the stack has one (see `stack` in iam-matrix.mjs).
  const archive = deployment.functions.some((fn) =>
    fn.roles.includes("archive"),
  );
  const facts = {
    partition,
    account,
    region: config.region,
    storeTable: env.ERRTRAQ_STORE_TABLE,
    kvTable: env.ERRTRAQ_KV_TABLE,
    bucket: env.ERRTRAQ_BLOB_BUCKET,
    signerKeyArn: env.ERRTRAQ_SIGNER_KEY_ID,
    // The archive warehouse is the table bucket ARN on S3 Tables (r1216); other catalogs name no ARN.
    tableBucketArn: /^arn:[^:]+:s3tables:/.test(
      env.ERRTRAQ_ARCHIVE_WAREHOUSE ?? "",
    )
      ? env.ERRTRAQ_ARCHIVE_WAREHOUSE
      : undefined,
    secretName: env.ERRTRAQ_BOOTSTRAP_SECRET_NAME ?? (await ctx.secretName()),
    queues: {
      ingest: queueName("ingest"),
      record: queueName("record"),
      archive_project: queueName("archive_project"),
    },
  };
  if (account) ctx.addSecret(account, "<account>");
  if (facts.bucket) ctx.addSecret(facts.bucket, "<bucket>");

  for (const fn of functions) {
    const { roleName } = arnParts(fn.roleArn);
    const { rows, unknown } = rowsFor(fn.roles, { archive });
    for (const role of unknown)
      report.skip(
        `iam ${fn.id}: role ${role}`,
        "no matrix for this role (extend iam-matrix.mjs)",
      );
    if (!rows.length) continue;

    // 2. Resolve resources and group the requests that share a resource and a context.
    const groups = new Map();
    let unresolved = 0;
    for (const row of rows) {
      const resource = resolveResource(row.resource, facts);
      if (!resource) {
        unresolved++;
        continue;
      }
      const id = JSON.stringify([
        resource,
        row.key ?? null,
        row.prefix ?? null,
      ]);
      if (!groups.has(id)) groups.set(id, { resource, sample: row, rows: [] });
      groups.get(id).rows.push(row);
    }
    const decisions = new Map();
    for (const group of groups.values()) {
      const actions = [...new Set(group.rows.map((row) => row.action))];
      const result = await simulate(
        aws,
        simulationParams(fn.roleArn, actions, group.resource, group.sample),
      );
      for (const row of group.rows)
        decisions.set(row, result[row.action] ?? "missing");
    }
    const describe = (row) =>
      `${row.action} on ${row.resource}${row.key ? ` [${row.key}]` : ""}${row.prefix ? ` [prefix ${row.prefix}]` : ""}${row.inferred ? " (inferred)" : ""}`;
    for (const effect of ["allow", "deny"]) {
      const mine = rows.filter(
        (row) => row.effect === effect && decisions.has(row),
      );
      const bad = mine.filter((row) =>
        effect === "allow"
          ? decisions.get(row) !== "allowed"
          : decisions.get(row) === "allowed",
      );
      report.check(
        `iam ${fn.id}: ${effect === "allow" ? "expected-allowed" : "expected-denied"} requests (${mine.length})`,
        bad.length === 0,
        () =>
          `${bad.length} wrong: ${bad
            .slice(0, 8)
            .map(
              (row) =>
                `${describe(row)} was ${decisions.get(row)} [${row.src}]`,
            )
            .join("; ")}`,
      );
    }
    if (unresolved)
      report.info(
        `iam ${fn.id}`,
        `${unresolved} rows skipped: the stack has no such resource`,
      );

    // 3. Inline policy size and managed policies.
    const inline = await inlinePolicies(aws, roleName);
    report.check(
      `iam ${fn.id}: inline policies fit ${INLINE_LIMIT} characters`,
      inline.size <= INLINE_LIMIT,
      `${inline.size} of ${INLINE_LIMIT} in ${inline.count} policies [lambda-app main.tf precondition]`,
    );
    report.check(
      `iam ${fn.id}: no managed policy attached`,
      inline.managed === 0,
      `${inline.managed} attached [lambda-app main.tf attaches inline policies only]`,
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
