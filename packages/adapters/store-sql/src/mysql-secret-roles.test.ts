import type { SecretSource } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { create } from "./mysql.js";

// Which credential a workload connects with in MySQL `secret` mode with per-role users. The pool
// connects lazily, so no server is needed; the provisioning SQL is covered in mysql-admin.test.ts
// and, on a real server, in mysql-secret-roles.integration.test.ts.

const URIS: Record<string, string> = {
  "owner-id": "mysql://owner:owner-pw@127.0.0.1:1/errtraq",
  "ingest-id": "mysql://errtraq_ingest:ingest-pw@127.0.0.1:1/errtraq",
  "api-id": "mysql://errtraq_api:api-pw@127.0.0.1:1/errtraq",
};
function source() {
  const reads: string[] = [];
  const secretSource = {
    read: async (identifier: string) => {
      reads.push(identifier);
      const value = URIS[identifier];
      if (!value) throw new Error("no such secret");
      return value;
    },
  } as unknown as SecretSource;
  return { secretSource, reads };
}
const build = (bindings: Record<string, unknown>) => {
  const { secretSource, reads } = source();
  return {
    reads,
    run: () =>
      create({
        config: { mode: "secret" },
        bindings,
        secretSource,
      } as never),
  };
};

describe("MySQL secret mode: which credential a workload uses", () => {
  it("connects with its own role credential alone when that is all it has", async () => {
    const { run, reads } = build({ ERRTRAQ_MYSQL_SECRET_INGEST: "ingest-id" });
    const store = await run();
    expect(reads).toEqual(["ingest-id"]);
    await store.close();
  });
  it("connects with the shared credential when it has it, the role ones are not read until it provisions", async () => {
    const { run, reads } = build({
      ERRTRAQ_MYSQL_SECRET: "owner-id",
      ERRTRAQ_MYSQL_SECRET_INGEST: "ingest-id",
      ERRTRAQ_MYSQL_SECRET_API: "api-id",
    });
    const store = await run();
    expect(reads).toEqual(["owner-id"]);
    await store.close();
  });
  it("keeps working with the shared credential alone, as before", async () => {
    const { run, reads } = build({ ERRTRAQ_MYSQL_SECRET: "owner-id" });
    const store = await run();
    expect(reads).toEqual(["owner-id"]);
    await store.close();
  });
  it("refuses a workload with no credential, or with several role credentials and no shared one", async () => {
    await expect(build({}).run()).rejects.toThrow(
      "MySQL secret binding is missing",
    );
    await expect(
      build({
        ERRTRAQ_MYSQL_SECRET_INGEST: "ingest-id",
        ERRTRAQ_MYSQL_SECRET_API: "api-id",
      }).run(),
    ).rejects.toThrow("MySQL secret binding is missing");
  });
});
