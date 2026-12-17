import { describe, expect, it } from "vitest";
import {
  createScrubber,
  forgeToken,
  loadConfig,
  loadDeployment,
  runProbe,
  throwawayJwk,
} from "./lib.mjs";
import { DEPLOYMENT, testContext } from "./testing.mjs";

const flags = {
  stack: "s.ts",
  "tf-dir": "d",
  key: "k.jwk",
  org: "acme",
  project: "web",
  region: "eu-west-1",
};
const decode = (token, index) =>
  JSON.parse(Buffer.from(token.split(".")[index], "base64url").toString());

describe("configuration", () => {
  it("requires every flag that names the deployment", () => {
    for (const name of Object.keys(flags)) {
      const { [name]: _removed, ...rest } = flags;
      expect(() => loadConfig(rest, {})).toThrow(/--/);
    }
  });
  it("takes the region from the environment and rejects odd values", () => {
    const { region: _region, ...rest } = flags;
    expect(loadConfig(rest, { AWS_REGION: "us-east-1" }).region).toBe(
      "us-east-1",
    );
    expect(() => loadConfig({ ...flags, region: "nowhere" }, {})).toThrow(
      "--region",
    );
    expect(() => loadConfig({ ...flags, org: "Bad Org" }, {})).toThrow("slugs");
  });
});

describe("scrubber", () => {
  it("hides tokens, ARNs, account ids, keys and registered secrets", () => {
    const { scrub, addSecret } = createScrubber({ profile: "my-profile" });
    addSecret("dsn-secret-value", "<dsn>");
    const text = scrub(
      "https://x.example/a eyJhbGciOi.eyJzdWIi.sig arn:aws:iam::123456789012:role/r 123456789012 AKIAABCDEFGHIJKLMNOP dsn-secret-value my-profile a@b.example",
    );
    expect(text).toBe(
      "<url> <token> <arn> <account> <access-key> <dsn> <profile> <email>",
    );
  });
});

describe("tokens", () => {
  it("forges an ES256 token shaped like the CLI's", () => {
    const jwk = { ...throwawayJwk(), kid: "k1" };
    const token = forgeToken({
      privateJwk: jwk,
      claims: { iss: "errtraq:x", org: "o", scope: "event:read" },
      now: 1_000_000,
    });
    expect(decode(token, 0)).toEqual({ alg: "ES256", typ: "JWT", kid: "k1" });
    expect(decode(token, 1)).toMatchObject({
      iss: "errtraq:x",
      aud: "errtraq",
      org: "o",
      scope: "event:read",
      iat: 1000,
      exp: 4600,
    });
  });
  it("mints through the CLI with the key, stack, org, scopes and ttl, and scrubs the result", async () => {
    const calls = [];
    const { ctx } = await testContext({
      deps: {
        mintToken: undefined,
        runCommand: async (_command, args) => {
          calls.push(args);
          return "aaa.bbb.ccc\n";
        },
      },
    });
    const token = await ctx.mint({
      scopes: ["event:read", "project:admin"],
      ttl: "5m",
      org: "other",
    });
    expect(token).toBe("aaa.bbb.ccc");
    const args = calls[0];
    expect(args.slice(1, 3)).toEqual(["token", "mint"]);
    expect(args).toEqual(
      expect.arrayContaining([
        "--org",
        "other",
        "--ttl",
        "5m",
        "--scope",
        "project:admin",
      ]),
    );
    expect(args.join(" ")).toMatch(
      /--key \S+test\.jwk --stack \S+stacks\/test\.ts/,
    );
    expect(ctx.scrub(`Bearer ${token}`)).not.toContain("aaa.bbb.ccc");
  });
  it("refuses CLI output that is not a token", async () => {
    const { ctx } = await testContext({
      deps: { mintToken: undefined, runCommand: async () => "Error: nope" },
    });
    await expect(ctx.mint()).rejects.toThrow("did not print a token");
  });
  it("forges with the operator key, a foreign key or a chosen time", async () => {
    const { ctx, privateJwk } = await testContext();
    const own = await ctx.forge();
    expect(decode(own, 0).kid).toBe(privateJwk.kid);
    expect(decode(own, 1)).toMatchObject({
      iss: "errtraq:errtraq-t1",
      org: "acme",
    });
    const foreign = await ctx.forge({ key: "foreign" });
    expect(decode(foreign, 0).kid).toBe(privateJwk.kid);
    const old = await ctx.forge({ now: 0 });
    expect(decode(old, 1).exp).toBe(3600);
  });
});

describe("deployment", () => {
  const files = {
    "main.tf.json": JSON.stringify({
      module: {
        platform: {
          name: "errtraq-x",
          functions: { api: { roles: ["api"], http: ["api"] } },
        },
        queue: { physical_queues: { ingest: {}, record: { fifo: true } } },
      },
    }),
    "terraform.tfstate": JSON.stringify({
      outputs: { api_url: { value: "https://a/" } },
    }),
  };
  const read = async (path) => {
    const name = path.split("/").pop();
    if (!files[name]) throw new Error("missing");
    return files[name];
  };
  it("reads names, functions, queues and state outputs", async () => {
    expect(await loadDeployment("d", read)).toEqual({
      name: "errtraq-x",
      functions: [{ id: "api", roles: ["api"], http: ["api"] }],
      physicalQueues: { ingest: { fifo: false }, record: { fifo: true } },
      outputs: { api_url: "https://a/" },
    });
  });
  it("tolerates a remote state and rejects a missing module", async () => {
    const { "terraform.tfstate": _state, ...noState } = files;
    expect(
      (
        await loadDeployment(
          "d",
          async (p) =>
            noState[p.split("/").pop()] ?? Promise.reject(new Error("x")),
        )
      ).outputs,
    ).toEqual({});
    await expect(loadDeployment("d", async () => "{}")).rejects.toThrow(
      "no platform module",
    );
  });
  it("takes URLs from the outputs or from flags", async () => {
    const { ctx } = await testContext();
    expect(await ctx.url("api")).toBe("https://api.example.test");
    const { ctx: flagged } = await testContext({
      flags: { "api-url": "https://override.test/" },
    });
    expect(await flagged.url("api")).toBe("https://override.test");
    const { ctx: bare } = await testContext({
      deps: { deployment: async () => ({ ...DEPLOYMENT, outputs: {} }) },
    });
    await expect(bare.url("ingest")).rejects.toThrow("--ingest-url");
  });
  it("names the bootstrap secret after the stack unless told otherwise", async () => {
    const { ctx } = await testContext();
    expect(await ctx.secretName()).toBe("errtraq/bootstrap/errtraq-t1");
    const { ctx: named } = await testContext({
      flags: { "secret-name": "mine" },
    });
    expect(await named.secretName()).toBe("mine");
  });
});

describe("runProbe", () => {
  it("turns a thrown error into a scrubbed FAIL", async () => {
    const { ctx, output } = await testContext();
    await runProbe(
      {
        name: "x",
        description: "d",
        run: async () => {
          throw new Error("failed at https://a.example/path");
        },
      },
      ctx,
    );
    expect(output()).toContain("FAIL x: aborted: failed at <url>");
  });
});
