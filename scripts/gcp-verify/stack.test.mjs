import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  renderRunStack,
  renderSqlRunStack,
  writeRunStack,
  writeSqlRunStack,
} from "./stack.mjs";

describe("run stack derivation", () => {
  it("reads project, region and operator from the environment only", () => {
    const text = renderRunStack({});
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_PROJECT")');
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER")');
    expect(text).toContain('protection: "disposable"');
    expect(text).toContain('recordMode: "grouped"');
    expect(text).not.toContain("ingress");
  });
  it("can put the push and Scheduler callees behind internal ingress and set the rate limit", () => {
    const text = renderRunStack({ ingressInternal: true, rateLimit: null });
    expect(text).toContain('consumer: { ingress: "internal" }');
    expect(text).toContain("rateLimit: null");
  });
  it("rejects names that would not fit the service account ids", () => {
    expect(() =>
      renderRunStack({ stackName: "this-name-is-way-too-long-for-us" }),
    ).toThrow("20");
    expect(() => renderRunStack({ rateLimit: 0 })).toThrow("rateLimit");
  });
  it("copies the example stacks with .ts specifiers beside the stack", async () => {
    mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
    const directory = mkdtempSync(
      join(resolve(".agents-workspace/tmp"), "g8-stack-"),
    );
    await writeRunStack(resolve("."), directory);
    expect(readFileSync(join(directory, "gcp-firestore.ts"), "utf8")).toContain(
      'from "./gcp-env.ts"',
    );
    expect(readFileSync(join(directory, "stack.ts"), "utf8")).toContain(
      'from "./gcp-firestore.ts"',
    );
  });
});

describe("Cloud SQL run stack (run 2)", () => {
  it("variant socket attaches to the instance by environment and keeps the default socket", () => {
    const text = renderSqlRunStack({ variant: "socket" });
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_SQL_INSTANCE")');
    expect(text).toContain('mode: "cloudsql-iam"');
    expect(text).toContain("adminSecret: variable(SQL_ADMIN_VARIABLE)");
    expect(text).toContain('name: "gcp-g8sql"');
    expect(text).toContain('"errtraq-bootstrap-gcp-g8sql"');
    expect(text).toContain('protection: "disposable"');
    expect(text).not.toContain("tcp");
    expect(text).not.toContain("vpc");
    // The errtraq issuer's public key set is read from a file the operator generated.
    expect(text).toContain('preset: "errtraq"');
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_ERRTRAQ_JWKS_FILE")');
    expect(text).not.toContain("serverCa");
  });
  it("variant private-ip pins the server CA from a file and uses Direct VPC egress", () => {
    const text = renderSqlRunStack({ variant: "private-ip", rateLimit: 5 });
    expect(text).toContain('kind: "tcp"');
    expect(text).toContain("readFileSync");
    expect(text).toContain('requiredEnv("ERRTRAQ_GCP_SQL_SERVER_CA_FILE")');
    expect(text).toContain("vpc: { network, subnetwork }");
    expect(text).toContain("serverName ? { serverName } : {}");
    expect(text).toContain("rateLimit: 5");
  });
  it("both run stacks trust the operator's errtraq key and name the issuer after the stack", () => {
    expect(renderRunStack({ stackName: "g8-x" })).toContain(
      'issuer: "errtraq:g8-x"',
    );
    expect(
      renderSqlRunStack({ variant: "socket", stackName: "g8-x" }),
    ).toContain('issuer: "errtraq:g8-x"');
  });
  it("embeds no environment value and rejects bad options", () => {
    for (const variant of ["socket", "private-ip"])
      expect(renderSqlRunStack({ variant })).not.toMatch(
        /\d+\.\d+\.\d+\.\d+|@[a-z0-9-]+\.iam/,
      );
    expect(() => renderSqlRunStack({ variant: "nope" })).toThrow("variant");
    expect(() => renderSqlRunStack({ stackName: "x" })).toThrow("20");
  });
  it("writes the stack beside the env helper", async () => {
    mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
    const directory = mkdtempSync(
      join(resolve(".agents-workspace/tmp"), "g8-sql-stack-"),
    );
    const file = await writeSqlRunStack(resolve("."), directory, {
      variant: "private-ip",
    });
    expect(readFileSync(file, "utf8")).toContain('from "./gcp-env.ts"');
    expect(readFileSync(join(directory, "gcp-env.ts"), "utf8")).toContain(
      "requiredEnv",
    );
  });
});
