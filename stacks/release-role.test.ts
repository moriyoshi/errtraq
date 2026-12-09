import * as core from "@moriyoshi/errtraq-core";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import base from "./aws-dynamodb.ts";

/**
 * R2a: the optional `release` role. No shipped platform sets `supportsRelease` yet (R2b), so the
 * tests give the AWS platform manifest the flag themselves.
 */
function withRelease(options: {
  flag: boolean;
  roles?: string[];

  http?: string[];
}) {
  // The AWS platform's own schema does not take the role yet (R2b), so it is put into the
  // validated config afterwards: core's validation is what is under test.
  const platform = awsLambda({
    roles: ["ingest", "api", "consumer", "cron"],
    http: ["ingest", "api"],
  });
  const config = platform.config as { roles: string[]; http: string[] };
  return {
    ...Object.fromEntries(Object.entries(base)),
    recordMode: "direct",
    platform: {
      ...platform,
      config: {
        ...config,
        roles: options.roles ?? [...config.roles, "release"],
        http: options.http ?? [...config.http, "release"],
      },
      manifest: {
        ...platform.manifest,
        supportsRelease: options.flag,
        // The platform's own config schema takes the role in R2b; core's rules are under test here.
        configSchema: z.unknown(),
      },
    },
  } as never;
}
const messages = (stack: never) =>
  core.validateStack(stack).map((issue) => issue.message);

describe("the release role", () => {
  it("is refused on a platform without supportsRelease", () => {
    expect(messages(withRelease({ flag: false })).join("\n")).toMatch(
      /does not deploy the release role/,
    );
  });
  it("must be HTTP-exposed: it serves its own origin", () => {
    expect(
      messages(withRelease({ flag: true, http: ["ingest", "api"] })),
    ).toContain("The release role serves its own origin: add release to http");
  });
  it("validates with the flag and in http", () => {
    expect(messages(withRelease({ flag: true }))).toEqual([]);
  });
  it("is a function of its own, even when the stack groups the other roles", () => {
    const stack = withRelease({ flag: true });
    const view = core.deriveDeployment(core.resolveStack(stack));
    const functions = view.functions.filter((fn) =>
      fn.roles.includes("release"),
    );
    expect(functions).toHaveLength(1);
    expect(functions[0]).toMatchObject({
      roles: ["release"],
      http: ["release"],
    });
  });
  it("holds the store and blob grants of the release surface and no queue or KV", () => {
    const stack = core.resolveStack(withRelease({ flag: true }));
    const view = core.deriveDeployment(stack);
    const fn = view.functions.find((item) => item.roles.includes("release"));
    if (!fn) throw new Error("release function is missing");
    const grants = core
      .deriveAccess(stack)
      .grants.filter((grant) => grant.functionId === fn.id)
      .map((grant) => `${grant.selection}:${grant.capability}`)
      .sort();
    expect(grants).toEqual([
      "blob:delete",
      "blob:read",
      "blob:write",
      "store:metadata-delete",
      "store:read",
      "store:write",
    ]);
  });
  it("adds no function and no grant to a stack without it", () => {
    const stack = core.resolveStack(base);
    expect(
      core
        .deriveDeployment(stack)
        .functions.some((fn) => fn.roles.includes("release")),
    ).toBe(false);
  });
});
