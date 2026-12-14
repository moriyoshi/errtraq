import {
  type AdapterSelection,
  deriveAccess,
  deriveDeployment,
  output,
  type ResolvedStack,
  resolveStack,
  type StackConfig,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What the `cron` role holds on every platform that derives it. The cron jobs and their minimum
 * (ARCHITECTURE.md, "Cron role grants"):
 *
 * - `staged-recovery`: blob read and list of `envelopes/`, and a produce on the ingest queue.
 * - `bundle-cleanup`: the project listing and the pending-bundle claim, marker and row transitions
 *   (store), blob delete of the bundle and manifest under `artifacts/`, and the cursor
 *   (`cron/bundle-cleanup-cursor`: read, write, delete).
 * - `retention` without an archive: store read and delete (events, statistics), blob delete of the
 *   overflow payloads under `payloads/`.
 * - `erasure-worker` without an archive: the generic store write (ledger, issue repair, metadata),
 *   the `subject-index` blob purpose and the durable KV.
 */
const grants = (
  stack: StackConfig | ResolvedStack,
  id = "cron",
  derive: typeof deriveDeployment = deriveDeployment,
) =>
  (derive(stack).functions.find((fn) => fn.id === id)?.policies ?? [])
    .map((grant) => `${grant.selection}:${grant.capability}:${grant.purpose}`)
    .sort();
const only = (list: string[], prefix: string) =>
  list.filter((item) => item.startsWith(prefix));
const raw = (stack: object) => Object.fromEntries(Object.entries(stack));

/**
 * The same blob selection without the `cron` purpose, as an adapter that cannot scope a grant to a
 * key prefix (or has not declared the purpose) presents itself.
 */
function withoutCronPurpose(blob: AdapterSelection): AdapterSelection {
  const { cron: _resource, ...resources } = blob.infra.resources;
  return {
    ...blob,
    infra: {
      ...blob.infra,
      resources,
      capabilities: Object.fromEntries(
        Object.entries(blob.infra.capabilities).map(
          ([capability, { cron: _policy, ...byPurpose }]) => [
            capability,
            byPurpose,
          ],
        ),
      ),
    },
  };
}

describe("cron role: AWS Lambda with DynamoDB", () => {
  const load = async () => {
    const { awsLambda } = await import(
      "@moriyoshi/errtraq-platform-aws-lambda/stack"
    );
    const per = (await import("./aws-dynamodb-per-topic.js")).default;
    const archive = (await import("./aws-dynamodb-archive.js")).default;
    return { awsLambda, per, archive };
  };
  const direct = async (cronBlob: boolean) => {
    const { awsLambda, per } = await load();
    const base = raw(per) as StackConfig;
    return resolveStack({
      ...base,
      recordMode: "direct",
      platform: awsLambda(),
      ...(cronBlob ? {} : { blob: withoutCronPurpose(base.blob) }),
    });
  };

  it("holds the bundle-cleanup store policy, not the generic write or metadata-delete", async () => {
    const stack = await direct(false);
    expect(validateStack(stack)).toEqual([]);
    const store = only(grants(stack), "store:");
    // Read and delete serve the retention sweep (project listing, event scan and delete); the
    // project purge holds its own policy.
    expect(store).toEqual([
      "store:bundle-cleanup:primary",
      "store:delete:primary",
      "store:project-purge:primary",
      "store:read:primary",
    ]);
    expect(store).not.toContain("store:write:primary");
    expect(store).not.toContain("store:metadata-delete:primary");
  });
  it("holds no grant on the archive-overflow purpose without an archive", async () => {
    const stack = await direct(true);
    expect(validateStack(stack)).toEqual([]);
    expect(
      grants(stack).filter((item) => item.endsWith(":archive-overflow")),
    ).toEqual([]);
  });
  it("keeps the generic write for the erasure worker's ledger and metadata", async () => {
    const { default: base } = await import("./aws-dynamodb-per-topic.js");
    const { awsLambda } = await load();
    const section = {
      suppressionSecretId:
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/erasure-AbCdEf",
      peppers: [
        {
          id: "p1",
          secretId:
            "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/pepper-1-AbCdEf",
        },
      ],
      writePepper: "p1",
    };
    const stack = resolveStack({
      ...(raw(base) as StackConfig),
      recordMode: "direct",
      platform: awsLambda(),
      subjectIndex: section,
    });
    expect(validateStack(stack)).toEqual([]);
    expect(only(grants(stack), "store:")).toEqual([
      "store:bundle-cleanup:primary",
      "store:delete:primary",
      // The durable KV delete of the erasure drain markers, scoped to the `KV|*` items.
      "store:kv-delete:primary",
      "store:project-purge:primary",
      "store:read:primary",
      "store:write:primary",
    ]);
    // Still no metadata-delete: nothing the worker does deletes metadata.
    expect(grants(stack)).not.toContain("store:metadata-delete:primary");
  });
  it("an existing table keeps the generic grants until its policy set names bundle-cleanup", async () => {
    const { awsLambda, per } = await load();
    const base = raw(per) as StackConfig;
    const policy = JSON.stringify({ Version: "2012-10-17", Statement: [] });
    const generic = ["delete", "metadata-delete", "read", "write", "key-read"];
    const existing = (extra: string[]) =>
      resolveStack({
        ...base,
        recordMode: "direct",
        platform: awsLambda(),
        store: {
          ...base.store,
          existing: {
            table_name: "existing-store",
            table_arn: "arn:aws:dynamodb:us-east-1:123456789012:table/existing",
            policies: Object.fromEntries(
              [...generic, ...extra].map((capability) => [
                capability,
                { primary: policy },
              ]),
            ),
          },
        },
      });
    // A stack written before the capability existed: still valid, cron unchanged.
    const before = existing([]);
    expect(validateStack(before)).toEqual([]);
    expect(only(grants(before), "store:")).toEqual([
      "store:delete:primary",
      "store:metadata-delete:primary",
      "store:read:primary",
      "store:write:primary",
    ]);
    // `project-delete` keeps its generic rows until the policy set names `project-purge` too.
    const after = existing(["bundle-cleanup"]);
    expect(validateStack(after)).toEqual([]);
    expect(only(grants(after), "store:")).toEqual([
      "store:bundle-cleanup:primary",
      "store:delete:primary",
      "store:metadata-delete:primary",
      "store:read:primary",
      "store:write:primary",
    ]);
    const both = existing(["bundle-cleanup", "project-purge"]);
    expect(validateStack(both)).toEqual([]);
    expect(only(grants(both), "store:")).toEqual([
      "store:bundle-cleanup:primary",
      "store:delete:primary",
      "store:project-purge:primary",
      "store:read:primary",
    ]);
  });
  it("with an archive, cron keeps only bundle cleanup and the staged-envelope recovery", async () => {
    const { archive } = await load();
    const stack = resolveStack(raw(archive) as StackConfig);
    expect(validateStack(stack)).toEqual([]);
    expect(only(grants(stack), "store:")).toEqual([
      "store:bundle-cleanup:primary",
    ]);
    // The function still receives the table name: any store grant delivers the binding.
    const cron = deriveDeployment(stack).functions.find(
      (fn) => fn.id === "cron",
    );
    expect(cron?.envBindings.map((item) => item.binding.name)).toContain(
      "ERRTRAQ_STORE_TABLE",
    );
  });
  it("keeps the cursor on the primary purpose when the blob adapter declares no cron purpose", async () => {
    const stack = await direct(false);
    expect(only(grants(stack), "blob:")).toEqual([
      "blob:delete:primary",
      "blob:delete:subject-index",
      "blob:list:primary",
      "blob:list:subject-index",
      "blob:read:primary",
      "blob:write:primary",
    ]);
  });
  it("confines the cursor to the cron purpose and drops the primary blob write", async () => {
    const stack = await direct(true);
    expect(validateStack(stack)).toEqual([]);
    const blob = only(grants(stack), "blob:");
    expect(blob).toEqual([
      "blob:delete:cron",
      "blob:delete:primary",
      "blob:delete:subject-index",
      "blob:list:primary",
      "blob:list:subject-index",
      "blob:read:cron",
      "blob:read:primary",
      "blob:write:cron",
    ]);
    // Nothing the role holds can write an envelope, a payload or an artifact.
    expect(blob).not.toContain("blob:write:primary");
    // No other role changes: the consumer and ingest still write the primary purpose.
    expect(grants(stack, "ingest")).toContain("blob:write:primary");
    expect(grants(stack, "consumer")).toContain("blob:write:primary");
    expect(grants(stack, "api")).not.toContain("blob:write:cron");
  });
  it("only roles with a cron job hold the cron purpose", async () => {
    const stack = await direct(true);
    for (const fn of deriveDeployment(stack).functions)
      if (fn.id !== "cron")
        expect(only(grants(stack, fn.id), "blob:")).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/:cron$/)]),
        );
  });
  it("routes each cron policy to its own module output", async () => {
    const stack = await direct(true);
    const cron = deriveDeployment(stack).functions.find(
      (fn) => fn.id === "cron",
    );
    const outputs = (cron?.policies ?? []).map((grant) =>
      JSON.stringify(grant.policyOutput),
    );
    expect(outputs).toContain(
      JSON.stringify(output("store", "policies", "bundle-cleanup", "primary")),
    );
    expect(outputs).toContain(
      JSON.stringify(output("blob", "policies", "write", "cron")),
    );
  });
});

describe("cron role: platforms that cannot scope by prefix", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("Cloudflare (R2 binding, D1) keeps the primary grants: a binding is the whole bucket", async () => {
    const stack = (await import("./cloudflare.js")).default as ResolvedStack;
    expect(validateStack(stack)).toEqual([]);
    // A binding-presence platform has no policy documents and a `cron` purpose would only add a
    // second binding to the same bucket, so r2 does not declare one.
    const keys = deriveAccess(stack)
      .grants.filter((grant) => grant.functionId === "cron")
      .map(
        (grant) => `${grant.selection}:${grant.capability}:${grant.purpose}`,
      );
    expect(keys).toContain("blob:write:primary");
    expect(keys).toContain("store:metadata-delete:primary");
    expect(keys.some((item) => item.endsWith(":cron"))).toBe(false);
    expect(keys.some((item) => item.startsWith("store:bundle-cleanup"))).toBe(
      false,
    );
  });
  it("Kubernetes (one S3 key pair for every workload) keeps the primary grants", async () => {
    const stack = (await import("./kubernetes.js")).default as ResolvedStack;
    expect(validateStack(stack)).toEqual([]);
    // Access is the operator's: the rows still derive, and the blob adapter declares no `cron`
    // purpose, so the cursor stays on the primary purpose and SQL keeps its generic capabilities.
    const cron = deriveAccess(stack).grants.filter(
      (grant) => grant.functionId === "cron",
    );
    const keys = cron.map(
      (grant) => `${grant.selection}:${grant.capability}:${grant.purpose}`,
    );
    expect(keys).toContain("blob:write:primary");
    expect(keys).toContain("store:metadata-delete:primary");
    expect(
      keys.some((item) => item.startsWith("blob:") && item.endsWith(":cron")),
    ).toBe(false);
    expect(keys.some((item) => item.startsWith("store:bundle-cleanup"))).toBe(
      false,
    );
  });
});

describe("cron role: Cloud Run with GCS", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("holds the cursor under the cron purpose (an object-name prefix condition) and no primary write", async () => {
    vi.resetModules();
    vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
    vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
    vi.stubEnv("ERRTRAQ_GCP_OPERATOR_MEMBER", "user:operator@example.com");
    const core = await import("@moriyoshi/errtraq-core");
    const stack = (await import("./gcp-firestore.js")).default as ResolvedStack;
    expect(core.validateStack(stack)).toEqual([]);
    const derive = core.deriveDeployment;
    const cron = only(grants(stack, "cron", derive), "blob:");
    expect(cron).toEqual([
      "blob:delete:cron",
      "blob:delete:primary",
      "blob:delete:subject-index",
      "blob:list:primary",
      "blob:list:subject-index",
      "blob:read:cron",
      "blob:read:primary",
      "blob:write:cron",
    ]);
    // Firestore has no key-prefix narrowing: the generic store grants stay (documented loss).
    expect(only(grants(stack, "cron", derive), "store:")).toContain(
      "store:metadata-delete:primary",
    );
  });
});
