import { describe, expect, it } from "vitest";
import { canonicalPolicy, capabilityPolicy } from "./expected.mjs";

describe("derived capability policy expectations", () => {
  const resources = {
    store: "table",
    kv: "kv",
    blob: "bucket",
    queues: { ingest: "queue" },
  };
  it("scopes queue grants to the required physical queue", () => {
    const policy = capabilityPolicy(
      { selection: "queue", capability: "produce", purpose: "ingest" },
      resources,
    );
    expect(policy.Statement).toEqual([
      { Effect: "Allow", Action: ["sqs:SendMessage"], Resource: "queue" },
    ]);
    expect(() =>
      capabilityPolicy(
        { selection: "queue", capability: "produce", purpose: "other" },
        resources,
      ),
    ).toThrow();
  });
  it("scopes blob policies to the primary prefixes and keeps table indexes", () => {
    const blob = capabilityPolicy(
      { selection: "blob", capability: "write", purpose: "primary" },
      resources,
    );
    // The batch manifests belong to the `archive-overflow` purpose, not to the primary one.
    expect(blob.Statement[0].Resource).not.toContain(
      "bucket/archive-overflow/*",
    );
    // The cursor prefix belongs to the `cron` purpose, not to the primary one.
    expect(blob.Statement[0].Resource).not.toContain("bucket/cron/*");
    expect(() =>
      capabilityPolicy(
        { selection: "blob", capability: "write", purpose: "staging" },
        resources,
      ),
    ).toThrow();
    const index = capabilityPolicy(
      { selection: "blob", capability: "list", purpose: "subject-index" },
      resources,
    );
    expect(index.Statement[0].Condition.StringLike["s3:prefix"]).toEqual([
      "subject-index/*",
      "erasure/*",
    ]);
    const read = capabilityPolicy(
      { selection: "store", capability: "read", purpose: "primary" },
      resources,
    );
    expect(read.Statement[0].Resource).toContain(
      "table/index/event-issue-time",
    );
    expect(read.Statement[0].Resource).toHaveLength(14);
  });
  it("confines the cron blob purpose to the cursor prefix", () => {
    for (const capability of ["read", "write", "delete"]) {
      const policy = capabilityPolicy(
        { selection: "blob", capability, purpose: "cron" },
        resources,
      );
      expect(policy.Statement[0].Resource).toEqual(["bucket/cron/*"]);
    }
  });
  it("confines the archive-overflow blob purpose to the manifest prefix", () => {
    for (const capability of ["read", "write", "delete"]) {
      const policy = capabilityPolicy(
        { selection: "blob", capability, purpose: "archive-overflow" },
        resources,
      );
      expect(policy.Statement[0].Resource).toEqual([
        "bucket/archive-overflow/*",
      ]);
    }
  });
  it("gives bundle cleanup only the project, pending-bundle and marker access", () => {
    const policy = capabilityPolicy(
      { selection: "store", capability: "bundle-cleanup", purpose: "primary" },
      resources,
    );
    const actions = policy.Statement.flatMap((item) => item.Action).sort();
    expect(actions).toEqual([
      "dynamodb:BatchGetItem",
      "dynamodb:DeleteItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:Query",
    ]);
    // No UpdateItem, no BatchWriteItem, and every table statement is confined by leading keys.
    expect(actions).not.toContain("dynamodb:UpdateItem");
    expect(actions).not.toContain("dynamodb:BatchWriteItem");
    const [read, index, write] = policy.Statement;
    expect(
      read.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"],
    ).toEqual(["BUNDLE|*", "DEBUG|*", "PROJECT|*"]);
    expect(index.Resource).toEqual([
      "table/index/entity-list",
      "table/index/issue-id",
    ]);
    expect(
      write.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"],
    ).toEqual(["BUNDLE|*", "DEBUG|*"]);
  });
  it("limits ingest reads to project key rows", () => {
    expect(
      capabilityPolicy(
        { selection: "store", capability: "key-read", purpose: "primary" },
        resources,
      ).Statement,
    ).toEqual([
      {
        Effect: "Allow",
        Action: ["dynamodb:GetItem"],
        Resource: ["table"],
        Condition: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["KEY|*"] },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      },
    ]);
  });
  it("limits the grouped consumer to project records", () => {
    expect(
      capabilityPolicy(
        { selection: "store", capability: "project-read", purpose: "primary" },
        resources,
      ).Statement,
    ).toEqual([
      {
        Effect: "Allow",
        Action: ["dynamodb:GetItem"],
        Resource: ["table"],
        Condition: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["PROJECT|*"] },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      },
    ]);
  });
  it("limits event batch writes to event keys", () => {
    const policy = capabilityPolicy(
      { selection: "store", capability: "delete", purpose: "primary" },
      resources,
    );
    expect(policy.Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["dynamodb:BatchWriteItem"],
        Resource: ["table"],
        Condition: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["EV|*"] },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      },
    ]);
  });
  it("scopes metadata deletion to metadata keys", () => {
    const policy = capabilityPolicy(
      { selection: "store", capability: "metadata-delete", purpose: "primary" },
      resources,
    );
    expect(policy.Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["dynamodb:DeleteItem"],
        Resource: ["table"],
        Condition: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": [
              "ORGSLUG|*",
              "PROJECTSLUG|*",
              "TOKEN|*",
              "RELEASE|*",
              "KEY|*",
              "KEYID|*",
              "DEBUG|*",
              "BUNDLE|*",
            ],
          },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      },
    ]);
  });
  it("scopes project deletion to the namespaces a project owns", () => {
    const { Statement } = capabilityPolicy(
      { selection: "store", capability: "project-purge", purpose: "primary" },
      resources,
    );
    expect(Statement.map((s) => s.Action)).toEqual([
      ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"],
      ["dynamodb:Query"],
      ["dynamodb:BatchWriteItem"],
      ["dynamodb:PutItem"],
    ]);
    expect(Statement[1]?.Resource).toEqual([
      "table/index/entity-list",
      "table/index/issue-last",
      "table/index/issue-id",
      "table/index/erasure-project",
    ]);
    const deletes =
      Statement[2]?.Condition["ForAllValues:StringLike"][
        "dynamodb:LeadingKeys"
      ];
    expect(deletes).toContain("IS|*");
    expect(deletes).not.toContain("EV|*");
    expect(deletes).not.toContain("PROJECT|*");
  });
  it("scopes durable KV writes to the KV namespace alone", () => {
    const policy = capabilityPolicy(
      { selection: "store", capability: "kv-write", purpose: "primary" },
      resources,
    );
    expect(policy.Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
        Resource: ["table"],
        Condition: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["KV|*"] },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      },
    ]);
  });
  it("scopes durable KV deletion to the KV namespace alone", () => {
    const policy = capabilityPolicy(
      { selection: "store", capability: "kv-delete", purpose: "primary" },
      resources,
    );
    expect(policy.Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["dynamodb:DeleteItem"],
        Resource: ["table"],
        Condition: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["KV|*"] },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      },
    ]);
  });
  it("normalizes reordered policy fields without hiding missing actions", () => {
    expect(canonicalPolicy({ b: ["b", "a"], a: true })).toEqual({
      a: true,
      b: ["a", "b"],
    });
    expect(canonicalPolicy(["a"])).not.toEqual(canonicalPolicy(["a", "b"]));
  });
});
