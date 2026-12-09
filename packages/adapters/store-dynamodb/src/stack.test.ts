import { out } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { configSchema, infra } from "./stack.js";

describe("DynamoDB store deployment configuration", () => {
  it("accepts one through four integral index shards", () => {
    for (const indexShards of [1, 2, 3, 4])
      expect(configSchema.safeParse({ indexShards }).success).toBe(true);
    for (const indexShards of [0, 5, 1.5])
      expect(configSchema.safeParse({ indexShards }).success).toBe(false);
  });
  it("declares separate metadata and event deletion capabilities", () => {
    expect(infra.capabilities["metadata-delete"]?.primary).not.toEqual(
      infra.capabilities.delete?.primary,
    );
  });
  it("scopes durable KV deletion to its own policy output", () => {
    expect(infra.capabilities["kv-delete"]?.primary).toEqual(
      out("policies", "kv-delete", "primary"),
    );
    for (const other of ["metadata-delete", "delete", "write"])
      expect(infra.capabilities["kv-delete"]?.primary).not.toEqual(
        infra.capabilities[other]?.primary,
      );
  });
  it("scopes durable KV writes to their own policy output", () => {
    expect(infra.capabilities["kv-write"]?.primary).toEqual(
      out("policies", "kv-write", "primary"),
    );
    for (const other of ["metadata-delete", "delete", "write", "kv-delete"])
      expect(infra.capabilities["kv-write"]?.primary).not.toEqual(
        infra.capabilities[other]?.primary,
      );
  });
  it("scopes cron bundle cleanup to its own policy output, apart from every generic one", () => {
    expect(infra.capabilities["bundle-cleanup"]?.primary).toEqual(
      out("policies", "bundle-cleanup", "primary"),
    );
    for (const other of [
      "read",
      "write",
      "delete",
      "metadata-delete",
      "release-read",
      "kv-delete",
      "kv-write",
    ])
      expect(infra.capabilities["bundle-cleanup"]?.primary).not.toEqual(
        infra.capabilities[other]?.primary,
      );
  });
  it("scopes project deletion to its own policy output, apart from every generic one", () => {
    expect(infra.capabilities["project-purge"]?.primary).toEqual(
      out("policies", "project-purge", "primary"),
    );
    for (const other of [
      "read",
      "write",
      "delete",
      "metadata-delete",
      "bundle-cleanup",
      "project-read",
      "kv-delete",
      "kv-write",
    ])
      expect(infra.capabilities["project-purge"]?.primary).not.toEqual(
        infra.capabilities[other]?.primary,
      );
  });
  it("scopes grouped-consumer project reads to a distinct policy output", () => {
    expect(infra.capabilities["project-read"]?.primary).toEqual(
      out("policies", "project-read", "primary"),
    );
    for (const other of ["read", "write", "key-read"])
      expect(infra.capabilities["project-read"]?.primary).not.toEqual(
        infra.capabilities[other]?.primary,
      );
  });
});
