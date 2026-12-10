import {
  type BootstrapVault,
  bootstrapDeployed,
  requestProjectDeletion,
} from "@moriyoshi/errtraq-core";
import { MemoryActiveStore, MemoryKV } from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import stack from "../../../stacks/aws-dynamodb.js";
import { awsBootstrapVault, bootstrapAwsStack } from "./deployed-bootstrap.js";

const arn =
  "arn:aws:secretsmanager:us-east-1:123456789012:secret:bootstrap-ABC123";
function fixture() {
  const store = new MemoryActiveStore(),
    kv = new MemoryKV();
  let value: string | undefined;
  const vault: BootstrapVault = {
    async claim(_name, candidate) {
      value ??= candidate;
      return { identifier: arn, value };
    },
    async replace(_name, expected, candidate) {
      if (value === expected) {
        value = candidate;
        return { identifier: arn, value, replaced: true };
      }
      return { identifier: arn, value: value ?? "", replaced: false };
    },
  };
  const options = {
    stackName: "stack",
    store,
    kv,
    vault,
    secretName: "bootstrap",
    ingestUrl: "https://ingest.example/",
    orgSlug: "org",
    projectSlug: "project",
  };
  return { store, options, getSecret: () => value };
}
describe("deployed bootstrap", () => {
  it("keeps no API token: the secret holds the DSN and identity only", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    const secret = JSON.parse(f.getSecret() ?? "null");
    expect(Object.keys(secret).sort()).toEqual([
      "dsn",
      "orgId",
      "projectId",
      "stack",
      "version",
    ]);
  });
  it("accepts a secret written before API tokens were removed and leaves it as it is", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    const legacy = {
      ...JSON.parse(f.getSecret() ?? "null"),
      token: `errtraq_${"a".repeat(64)}`,
    };
    const options = {
      ...f.options,
      vault: {
        async claim() {
          return { identifier: arn, value: JSON.stringify(legacy) };
        },
      },
    };
    expect(await bootstrapDeployed(options)).toBe(arn);
  });
  it("creates the project within the stack's maximum retention and rejects a longer existing one", async () => {
    const f = fixture();
    await bootstrapDeployed({
      ...f.options,
      retentionDays: 7,
      maxRetentionDays: 7,
    });
    const org = (await f.store.projects.getOrgBySlug("org"))?.id;
    if (!org) throw new Error("missing org");
    const project = await f.store.projects.getProjectBySlug(org, "project");
    expect(project?.retentionDays).toBe(7);
    await expect(
      bootstrapDeployed({ ...f.options, maxRetentionDays: 3 }),
    ).rejects.toThrow("exceeds the stack maximum");
    await expect(
      bootstrapDeployed({
        ...fixture().options,
        retentionDays: 90,
        maxRetentionDays: 30,
      }),
    ).rejects.toThrow("exceeds the stack maximum");
  });
  it("creates a project with tighter limits, rejects looser or disabled ones and differing reruns", async () => {
    const rateRejection = {
      issueRateLimit: { events: 10, windowSec: 60 },
      newIssueCap: { issues: 5, windowSec: 60 },
    };
    const f = fixture();
    const options = { ...f.options, rateRejection };
    await bootstrapDeployed({
      ...options,
      rateLimits: { issueEvents: 4, newIssues: 2 },
    });
    const org = (await f.store.projects.getOrgBySlug("org"))?.id;
    if (!org) throw new Error("missing org");
    expect(
      (await f.store.projects.getProjectBySlug(org, "project"))?.rateLimits,
    ).toEqual({ issueEvents: 4, newIssues: 2 });
    // Idempotent with the same limits (or none); a different value is a conflict.
    await bootstrapDeployed({
      ...options,
      rateLimits: { issueEvents: 4, newIssues: 2 },
    });
    await expect(
      bootstrapDeployed({ ...options, rateLimits: { issueEvents: 3 } }),
    ).rejects.toThrow(/different rate limits/);
    await expect(
      bootstrapDeployed({
        ...fixture().options,
        rateRejection,
        rateLimits: { issueEvents: 11 },
      }),
    ).rejects.toThrow(/exceeds the stack limit/);
    await expect(
      bootstrapDeployed({
        ...fixture().options,
        rateRejection: { issueRateLimit: rateRejection.issueRateLimit },
        rateLimits: { newIssues: 1 },
      }),
    ).rejects.toThrow(/does not enable/);
    const none = fixture();
    await bootstrapDeployed({ ...none.options, rateRejection });
    const noneOrg = (await none.store.projects.getOrgBySlug("org"))?.id;
    if (!noneOrg) throw new Error("missing org");
    const created = await none.store.projects.getProjectBySlug(
      noneOrg,
      "project",
    );
    expect(created).not.toBeNull();
    expect(created?.rateLimits).toBeUndefined();
  });
  it("constructs only the deployed store: its KV facet holds the durable group", async () => {
    const f = fixture();
    const seen: string[] = [];
    const result = await bootstrapAwsStack(
      stack,
      { ERRTRAQ_STORE_TABLE: "store-table", ERRTRAQ_KV_TABLE: "kv-table" },
      {
        secretName: "bootstrap",
        ingestUrl: "https://ingest.example/",
        orgSlug: "org",
        projectSlug: "project",
      },
      {
        vault: f.options.vault,
        secretSource: {
          read: async () => {
            throw new Error("Unexpected secret read");
          },
        },
        loadModule: async (name) => ({
          create: (context: { bindings: Record<string, string> }) => {
            seen.push(name);
            if (name.includes("store-dynamodb")) {
              expect(context.bindings.ERRTRAQ_STORE_TABLE).toBe("store-table");
              return f.store;
            }
            throw new Error(`Unexpected module ${name}`);
          },
        }),
      },
    );
    expect(result).toBe(arn);
    expect(seen).toEqual(["@moriyoshi/errtraq-store-dynamodb/runtime"]);
  });
  it("reads the bindings the operator did not export from the deployed function", async () => {
    const f = fixture();
    const reads: string[] = [];
    const reports: string[] = [];
    const result = await bootstrapAwsStack(
      stack,
      { ERRTRAQ_KV_TABLE: "kv-table" },
      {
        secretName: "bootstrap",
        ingestUrl: "https://ingest.example/",
        orgSlug: "org",
        projectSlug: "project",
      },
      {
        vault: f.options.vault,
        secretSource: {
          read: async () => {
            throw new Error("Unexpected secret read");
          },
        },
        lambdaEnvironment: async (name) => {
          reads.push(name);
          return { ERRTRAQ_STORE_TABLE: "deployed-store", OTHER: "ignored" };
        },
        report: (message) => reports.push(message),
        loadModule: async () => ({
          create: (context: { bindings: Record<string, string> }) => {
            expect(context.bindings.ERRTRAQ_STORE_TABLE).toBe("deployed-store");
            return f.store;
          },
        }),
      },
    );
    expect(result).toBe(arn);
    expect(reads).toEqual([`${stack.name}-ingest`]);
    expect(reports).toEqual([
      `Read ERRTRAQ_STORE_TABLE from the configuration of ${stack.name}-ingest`,
    ]);
  });
  it("says how to supply a binding it cannot read from the deployment", async () => {
    const f = fixture();
    await expect(
      bootstrapAwsStack(
        stack,
        {},
        {
          secretName: "bootstrap",
          ingestUrl: "https://ingest.example/",
          orgSlug: "org",
          projectSlug: "project",
        },
        {
          vault: f.options.vault,
          secretSource: { read: async () => "" },
          lambdaEnvironment: async () => {
            throw new Error("GetFunctionConfiguration failed (403)");
          },
          loadModule: async () => ({ create: () => f.store }),
        },
      ),
    ).rejects.toThrow(
      `Missing deployed binding ERRTRAQ_STORE_TABLE: export it, or allow lambda:GetFunctionConfiguration on ${stack.name}-ingest`,
    );
  });
  it("converges concurrent and repeated calls on one stored DSN", async () => {
    const f = fixture();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => bootstrapDeployed(f.options)),
    );
    expect(results).toEqual(Array(8).fill(arn));
    const secret = JSON.parse(f.getSecret() ?? "null");
    expect(secret.dsn).toMatch(/^https:\/\/[a-f0-9]+@ingest\.example\/\d+$/);
    expect(secret).not.toHaveProperty("token");
    expect(await bootstrapDeployed(f.options)).toBe(arn);
    expect(JSON.parse(f.getSecret() ?? "null")).toEqual(secret);
  });
  it("does not create credentials when migration fails", async () => {
    const f = fixture();
    vi.spyOn(f.store, "migrate").mockRejectedValueOnce(
      new Error("migration failed"),
    );
    await expect(bootstrapDeployed(f.options)).rejects.toThrow(
      "migration failed",
    );
    expect(f.getSecret()).toBeUndefined();
  });
  it("rejects another deployment's secret without disclosing its contents", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    const error = await bootstrapDeployed({
      ...f.options,
      stackName: "other",
    }).catch((value: unknown) => value);
    expect(String(error)).toContain("does not match");
    expect(String(error)).not.toContain(
      JSON.parse(f.getSecret() ?? "null").dsn,
    );
  });
  async function deleteBootstrapProject(f: ReturnType<typeof fixture>) {
    const { projectId } = JSON.parse(f.getSecret() ?? "null");
    const project = await f.store.projects.getAny(projectId);
    expect(project).toBeDefined();
    await requestProjectDeletion(
      f.store,
      project as NonNullable<typeof project>,
      undefined,
      "2026-12-10T00:00:00.000Z" as never,
    );
    return project as NonNullable<typeof project>;
  }
  it("replaces the document of a deleted bootstrap project and publishes the new DSN (Q9)", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    const old = JSON.parse(f.getSecret() ?? "null");
    const project = await deleteBootstrapProject(f);
    const info = vi.fn();
    expect(await bootstrapDeployed({ ...f.options, logger: { info } })).toBe(
      arn,
    );
    const fresh = await f.store.projects.getProjectBySlug(
      project.orgId,
      "project",
    );
    expect(fresh?.id).not.toBe(old.projectId);
    const saved = JSON.parse(f.getSecret() ?? "null");
    expect(saved.projectId).toBe(fresh?.id);
    expect(saved.dsn).not.toBe(old.dsn);
    expect(info).toHaveBeenCalledTimes(1);
    const [, fields] = info.mock.calls[0] as [string, Record<string, string>];
    expect(fields).toEqual({
      oldProjectId: old.projectId,
      newProjectId: fresh?.id,
      location: arn,
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain(saved.dsn);
    // A rerun is idempotent: no further replacement.
    await bootstrapDeployed({ ...f.options, logger: { info } });
    expect(info).toHaveBeenCalledTimes(1);
  });
  it("converges concurrent runs after the bootstrap project is deleted", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    await deleteBootstrapProject(f);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => bootstrapDeployed(f.options)),
    );
    expect(results).toEqual(Array(6).fill(arn));
    const saved = JSON.parse(f.getSecret() ?? "null");
    const org = (await f.store.projects.getOrgBySlug("org"))?.id;
    expect(
      (await f.store.projects.getProjectBySlug(org as never, "project"))?.id,
    ).toBe(saved.projectId);
  });
  it("does not replace when another writer won the compare-and-swap, and fails closed on a stranger", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    await deleteBootstrapProject(f);
    const stranger = JSON.stringify({
      ...JSON.parse(f.getSecret() ?? "null"),
      projectId: "someone-else",
    });
    const vault: BootstrapVault = {
      claim: f.options.vault.claim,
      async replace() {
        return { identifier: arn, value: stranger, replaced: false };
      },
    };
    await expect(bootstrapDeployed({ ...f.options, vault })).rejects.toThrow(
      "Bootstrap secret does not match this deployment",
    );
  });
  it("keeps failing closed when the stored project is unknown to the store", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    const stored = JSON.parse(f.getSecret() ?? "null");
    const replace = vi.spyOn(
      f.options.vault as Required<BootstrapVault>,
      "replace",
    );
    // Another deployment's secret: same stack and org id, but this store has never seen the project.
    const foreign = JSON.stringify({ ...stored, projectId: "9999999" });
    const vault: BootstrapVault = {
      claim: async () => ({ identifier: arn, value: foreign }),
      replace,
    };
    await expect(bootstrapDeployed({ ...f.options, vault })).rejects.toThrow(
      "Bootstrap secret does not match this deployment",
    );
    expect(replace).not.toHaveBeenCalled();
  });
  it("keeps failing closed for a deleted project of another stack or org, or an unreadable document", async () => {
    const f = fixture();
    await bootstrapDeployed(f.options);
    const stored = JSON.parse(f.getSecret() ?? "null");
    await deleteBootstrapProject(f);
    const replace = vi.fn();
    for (const value of [
      JSON.stringify({ ...stored, stack: "other" }),
      JSON.stringify({ ...stored, orgId: "other-org" }),
      "not json",
    ]) {
      const vault: BootstrapVault = {
        claim: async () => ({ identifier: arn, value }),
        replace,
      };
      await expect(bootstrapDeployed({ ...f.options, vault })).rejects.toThrow(
        /^Bootstrap secret (does not match this deployment|has an invalid format)$/,
      );
    }
    expect(replace).not.toHaveBeenCalled();
  });
  it("uses Secrets Manager create-or-read and never exposes provider messages", async () => {
    const calls: string[] = [];
    let describes = 0;
    const fetcher: typeof fetch = async (_url, init) => {
      const action = new Headers(init?.headers).get("x-amz-target") ?? "";
      calls.push(action);
      if (action.endsWith("CreateSecret"))
        return Response.json(
          {
            __type: "ResourceExistsException",
            message: "do not log this secret",
          },
          { status: 400 },
        );
      if (action.endsWith("DescribeSecret"))
        return ++describes === 1
          ? Response.json(
              { __type: "ResourceNotFoundException" },
              { status: 400 },
            )
          : Response.json({ ARN: arn });
      if (action.endsWith("GetSecretValue"))
        return Response.json({ SecretString: "authoritative" });
      throw new Error("Unexpected request");
    };
    const vault = awsBootstrapVault(
      {
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "id",
        AWS_SECRET_ACCESS_KEY: "key",
      },
      fetcher,
    );
    expect(await vault.claim("bootstrap", "candidate")).toEqual({
      identifier: arn,
      value: "authoritative",
    });
    expect(calls).toEqual([
      "secretsmanager.CreateSecret",
      "secretsmanager.DescribeSecret",
      "secretsmanager.DescribeSecret",
      "secretsmanager.GetSecretValue",
    ]);
  });
  it("does not expose a secret candidate when Secrets Manager rejects creation", async () => {
    const candidate = "secret-bootstrap-token-and-dsn";
    const vault = awsBootstrapVault(
      {
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "id",
        AWS_SECRET_ACCESS_KEY: "key",
      },
      async () =>
        Response.json(
          { __type: "AccessDeniedException", message: candidate },
          { status: 400 },
        ),
    );
    const error = await vault
      .claim("bootstrap", candidate)
      .catch((value: unknown) => value);
    expect(String(error)).not.toContain(candidate);
    expect(JSON.stringify(error)).not.toContain(candidate);
  });
  it("creates the secret with an idempotency token and keeps credentials out of errors", async () => {
    const candidate = "private-bootstrap-payload";
    const vault = awsBootstrapVault(
      {
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "id",
        AWS_SECRET_ACCESS_KEY: "key",
        AWS_SESSION_TOKEN: "session",
      },
      async (_url, init) => {
        expect(new Headers(init?.headers).get("x-amz-security-token")).toBe(
          "session",
        );
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({
          Name: "bootstrap",
          SecretString: candidate,
        });
        expect(body.ClientRequestToken).toMatch(/^[0-9a-f-]{36}$/);
        return Response.json({ ARN: arn });
      },
    );
    expect(await vault.claim("bootstrap", candidate)).toEqual({
      identifier: arn,
      value: candidate,
      created: true,
    });
  });
  describe("Secrets Manager replace", () => {
    const env = {
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE0000000",
      AWS_SECRET_ACCESS_KEY: "example-secret-0000000000",
    };
    /** A one-secret Secrets Manager with version stages and the precondition on stage moves. */
    function fakeSecret(onPut?: () => void) {
      const versions = new Map<string, string>([["v1", "old"]]);
      const stages = new Map<string, string>([["AWSCURRENT", "v1"]]);
      const calls: Record<string, unknown>[] = [];
      const fetcher: typeof fetch = async (_url, init) => {
        const action = (
          new Headers(init?.headers).get("x-amz-target") ?? ""
        ).replace("secretsmanager.", "");
        const body = JSON.parse(String(init?.body));
        calls.push({ action, ...body });
        if (action === "GetSecretValue") {
          const id = stages.get("AWSCURRENT") ?? "";
          return Response.json({
            ARN: arn,
            VersionId: id,
            SecretString: versions.get(id),
          });
        }
        if (action === "PutSecretValue") {
          onPut?.();
          const id = `v${versions.size + 1}`;
          versions.set(id, body.SecretString);
          for (const stage of body.VersionStages) stages.set(stage, id);
          return Response.json({ VersionId: id });
        }
        if (action === "UpdateSecretVersionStage") {
          if (stages.get(body.VersionStage) !== body.RemoveFromVersionId)
            return Response.json(
              { __type: "InvalidParameterException", message: "not attached" },
              { status: 400 },
            );
          if (body.MoveToVersionId)
            stages.set(body.VersionStage, body.MoveToVersionId);
          else stages.delete(body.VersionStage);
          return Response.json({ ARN: arn });
        }
        throw new Error(`Unexpected ${action}`);
      };
      return { versions, stages, calls, fetcher };
    }
    it("moves AWSCURRENT to the new version only while the expected version holds it", async () => {
      const sm = fakeSecret();
      const vault = awsBootstrapVault(
        env,
        sm.fetcher,
      ) as Required<BootstrapVault>;
      expect(await vault.replace("bootstrap", "old", "new")).toEqual({
        identifier: arn,
        value: "new",
        replaced: true,
      });
      expect(sm.stages.get("AWSCURRENT")).toBe("v2");
      expect([...sm.stages.keys()]).toEqual(["AWSCURRENT"]);
      const move = sm.calls.find(
        (c) => c.action === "UpdateSecretVersionStage" && c.MoveToVersionId,
      );
      expect(move).toMatchObject({
        VersionStage: "AWSCURRENT",
        MoveToVersionId: "v2",
        RemoveFromVersionId: "v1",
      });
    });
    it("returns the current document without writing when it is not the expected one", async () => {
      const sm = fakeSecret();
      const vault = awsBootstrapVault(
        env,
        sm.fetcher,
      ) as Required<BootstrapVault>;
      expect(await vault.replace("bootstrap", "stale", "new")).toEqual({
        identifier: arn,
        value: "old",
        replaced: false,
      });
      expect(sm.calls.map((c) => c.action)).toEqual(["GetSecretValue"]);
    });
    it("loses the swap to a writer that moved AWSCURRENT first and reports its document", async () => {
      const sm = fakeSecret(() => {
        // The other writer completes its whole swap while ours is between put and move.
        sm.versions.set("vw", "winner");
        sm.stages.set("AWSCURRENT", "vw");
      });
      const vault = awsBootstrapVault(
        env,
        sm.fetcher,
      ) as Required<BootstrapVault>;
      expect(await vault.replace("bootstrap", "old", "late")).toEqual({
        identifier: arn,
        value: "winner",
        replaced: false,
      });
      expect(sm.stages.get("AWSCURRENT")).toBe("vw");
      // Our private staging label was dropped again.
      expect([...sm.stages.keys()]).toEqual(["AWSCURRENT"]);
    });
    it("keeps provider messages and the candidate out of its errors", async () => {
      const vault = awsBootstrapVault(env, async () =>
        Response.json(
          { __type: "AccessDeniedException", message: "secret-candidate" },
          { status: 400 },
        ),
      ) as Required<BootstrapVault>;
      const error = await vault
        .replace("bootstrap", "old", "secret-candidate")
        .catch((value: unknown) => value);
      expect(String(error)).toBe("Error: Unable to read bootstrap secret");
    });
  });
});
