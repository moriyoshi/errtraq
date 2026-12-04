import { describe, expect, it } from "vitest";
import { CloudSqlAdminError, createCloudSqlAdmin } from "./cloudsql-admin.js";

const TOKEN = "ya29.secret-access-token";
interface Call {
  method: string;
  url: string;
  authorization: string | undefined;
}
function client(
  respond: (call: Call, index: number) => Response,
  extra: { now?: () => number } = {},
) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = {
      method: init?.method ?? "GET",
      url: String(url),
      authorization: (init?.headers as Record<string, string> | undefined)
        ?.authorization,
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  }) as typeof fetch;
  const admin = createCloudSqlAdmin({
    tokens: { getAccessToken: async () => TOKEN },
    fetch: fetcher,
    sleep: async () => {},
    pollIntervalMs: 1,
    ...extra,
  });
  return { admin, calls };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("Cloud SQL Admin API client", () => {
  it("reads an instance with the bearer token", async () => {
    const { admin, calls } = client(() =>
      json({
        connectionName: "p:r:i",
        state: "RUNNABLE",
        databaseVersion: "POSTGRES_16",
        ipAddresses: [{ ipAddress: "10.0.0.5", type: "PRIVATE" }],
        dnsName: "x.sql.goog.",
      }),
    );
    expect(await admin.getInstance("p", "i")).toEqual({
      connectionName: "p:r:i",
      state: "RUNNABLE",
      databaseVersion: "POSTGRES_16",
      ipAddresses: ["10.0.0.5"],
      dnsName: "x.sql.goog",
    });
    expect(calls[0]).toEqual({
      method: "GET",
      url: "https://sqladmin.googleapis.com/v1/projects/p/instances/i",
      authorization: `Bearer ${TOKEN}`,
    });
  });
  it("returns null for a missing instance and lists users", async () => {
    const missing = client(() => json({}, 404));
    expect(await missing.admin.getInstance("p", "i")).toBeNull();
    const users = client(() =>
      json({
        items: [
          { name: "a@p.iam", type: "CLOUD_IAM_SERVICE_ACCOUNT" },
          { name: "postgres" },
        ],
      }),
    );
    expect(await users.admin.listUsers("p", "i")).toEqual([
      { name: "a@p.iam", type: "CLOUD_IAM_SERVICE_ACCOUNT" },
      { name: "postgres", type: undefined },
    ]);
  });
  it("deletes a user and waits for the operation", async () => {
    const { admin, calls } = client((_call, index) => {
      if (index === 0) return json({ name: "op-1", status: "PENDING" });
      return json({ name: "op-1", status: index < 2 ? "RUNNING" : "DONE" });
    });
    await admin.deleteUser("p", "i", "a@p.iam");
    expect(calls.map((c) => `${c.method} ${c.url.split(".com")[1]}`)).toEqual([
      "DELETE /v1/projects/p/instances/i/users?name=a%40p.iam",
      "GET /v1/projects/p/operations/op-1",
      "GET /v1/projects/p/operations/op-1",
    ]);
  });
  it("fails with a fixed message that carries no response body or token", async () => {
    const { admin } = client(() =>
      json(
        { error: { status: "PERMISSION_DENIED", message: `token ${TOKEN}` } },
        403,
      ),
    );
    const error = (await admin
      .listUsers("p", "i")
      .catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(CloudSqlAdminError);
    expect(error.message).toBe(
      "Cloud SQL Admin API users.list failed (HTTP 403 PERMISSION_DENIED)",
    );
    expect(error.message).not.toContain(TOKEN);
  });
  it("fails when the delete operation reports an error or never finishes", async () => {
    const failed = client((_c, index) =>
      json(
        index === 0
          ? { name: "op", status: "PENDING" }
          : { name: "op", status: "DONE", error: { errors: [{ code: "x" }] } },
      ),
    );
    await expect(failed.admin.deleteUser("p", "i", "a@p.iam")).rejects.toThrow(
      "users.delete failed",
    );
    let clock = 0;
    const stuck = client(() => json({ name: "op", status: "RUNNING" }), {
      now: () => (clock += 200_000),
    });
    await expect(stuck.admin.deleteUser("p", "i", "a@p.iam")).rejects.toThrow(
      "users.delete failed",
    );
  });
  it("hides a network failure behind the fixed message", async () => {
    const { admin } = client(() => {
      throw new Error(`connect ECONNREFUSED with ${TOKEN}`);
    });
    await expect(admin.getInstance("p", "i")).rejects.toThrow(
      /^Cloud SQL Admin API instances\.get failed$/,
    );
  });
});
