import { describe, expect, it } from "vitest";
import {
  createAuth,
  createHttp,
  createScrubber,
  loadConfig,
  loadOutputs,
  mintErrtraqToken,
  names,
  parseFlags,
  poll,
  pool,
} from "./lib.mjs";
import { PROJECT, REGION, routerFetch } from "./testing.mjs";

const config = { project: PROJECT, region: REGION };

describe("configuration", () => {
  it("derives distinct invoker accounts per stack and honors explicit ids", () => {
    const first = loadConfig({ ...config, stack: "first-stack" });
    const second = loadConfig({ ...config, stack: "second-stack" });
    expect(names(first).pushServiceAccount).toBe(
      `first-stack-push@${PROJECT}.iam.gserviceaccount.com`,
    );
    expect(names(first).schedulerServiceAccount).toBe(
      `first-stack-scheduler@${PROJECT}.iam.gserviceaccount.com`,
    );
    expect(names(first).pushServiceAccount).not.toBe(
      names(second).pushServiceAccount,
    );
    const custom = loadConfig({
      ...config,
      "push-service-account-id": "custom-push",
      "scheduler-service-account-id": "custom-scheduler",
    });
    expect(names(custom).pushServiceAccount).toBe(
      `custom-push@${PROJECT}.iam.gserviceaccount.com`,
    );
    expect(names(custom).schedulerServiceAccount).toBe(
      `custom-scheduler@${PROJECT}.iam.gserviceaccount.com`,
    );
  });
  it("has no default project or region", () => {
    expect(() => loadConfig({}, {})).toThrow("project");
    expect(() => loadConfig({ project: PROJECT }, {})).toThrow("region");
    const loaded = loadConfig(
      {},
      { ERRTRAQ_GCP_PROJECT: PROJECT, ERRTRAQ_GCP_REGION: REGION },
    );
    expect(loaded.stack).toBe("gcp-g8");
  });
  it("parses flags", () => {
    expect(parseFlags(["--a", "1", "--b", "--c=3", "x"])).toEqual({
      flags: { a: "1", b: true, c: "3" },
      positional: ["x"],
    });
  });
  it("reads terraform outputs", async () => {
    expect(
      await loadOutputs("o.json", async () =>
        JSON.stringify({ a: { value: "1" } }),
      ),
    ).toEqual({ a: "1" });
    await expect(loadOutputs("o.json", async () => "nope")).rejects.toThrow(
      "Terraform outputs",
    );
  });
});

describe("scrubbing", () => {
  it("removes project, region, e-mail, URLs and tokens", () => {
    const { scrub, addSecret } = createScrubber(config);
    addSecret("hunter2-key");
    const text = `${PROJECT} ${REGION} a@b.example https://x.run.app/p eyJhbGciOi.eyJzdWIi.sig ya29.abc hunter2-key`;
    expect(scrub(text)).toBe(
      "<project> <region> <email> <url> <token> <token> <secret>",
    );
  });
});

describe("helpers", () => {
  it("polls with an injected clock and times out", async () => {
    let time = 0;
    const clock = {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    };
    let calls = 0;
    expect(await poll(clock, "x", async () => ++calls === 3 && "done")).toBe(
      "done",
    );
    await expect(
      poll(clock, "never", async () => false, {
        timeoutMs: 5000,
        intervalMs: 1000,
      }),
    ).rejects.toThrow("timed out: never");
  });
  it("bounds concurrency and keeps order", async () => {
    let active = 0;
    let peak = 0;
    const out = await pool([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((done) => setTimeout(done, 1));
      active--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12]);
    expect(peak).toBe(2);
  });
  it("scrubs network errors and never throws on a status", async () => {
    const { scrub } = createScrubber(config);
    const auth = { accessToken: async () => "tok" };
    const failing = createHttp({
      fetch: async () => {
        throw new Error(`connect ${PROJECT}`);
      },
      auth,
      scrub,
    });
    expect((await failing("GET", "https://x")).error).toBe(
      "Error: connect <project>",
    );
    const log = [];
    const http = createHttp({
      fetch: routerFetch([["GET", /./, () => ({ status: 404 })]], log),
      auth,
      scrub,
    });
    expect((await http("GET", "https://x")).status).toBe(404);
    expect(log[0].init.headers.authorization).toBe("Bearer tok");
    await http("GET", "https://x", { token: "none" });
    expect(log[1].init.headers.authorization).toBeUndefined();
  });
  it("mints ID tokens by impersonation, never from nothing", async () => {
    const log = [];
    const fetch = routerFetch(
      [
        [
          "POST",
          /generateIdToken$/,
          (_u, init) => ({
            body: { token: `t-${JSON.parse(init.body).audience}` },
          }),
        ],
      ],
      log,
    );
    const auth = createAuth({
      env: {
        ERRTRAQ_GCP_ACCESS_TOKEN: "a",
        ERRTRAQ_GCP_IMPERSONATE_SA: "sa@p.iam.gserviceaccount.com",
      },
      fetch,
    });
    expect(await auth.idToken("aud")).toBe("t-aud");
    expect(log[0].url).toContain("sa%40p.iam.gserviceaccount.com");
    await expect(createAuth({ env: {} }).idToken("aud")).rejects.toThrow(
      "No ID token source",
    );
    await expect(createAuth({ env: {} }).accessToken()).rejects.toThrow(
      "ERRTRAQ_GCP_ACCESS_TOKEN",
    );
  });
});

describe("run 2 additions", () => {
  it("reruns the access token command after 40 minutes and never prints a token", async () => {
    let time = 0;
    let runs = 0;
    const auth = createAuth({
      env: { ERRTRAQ_GCP_ACCESS_TOKEN_CMD: "token-printer --flag" },
      now: () => time,
      run: async (command, args) => {
        runs++;
        expect(command).toBe("token-printer");
        expect(args).toEqual(["--flag"]);
        return `tok-${runs}\n`;
      },
    });
    expect(await auth.accessToken()).toBe("tok-1");
    time = 39 * 60_000;
    expect(await auth.accessToken()).toBe("tok-1");
    time = 41 * 60_000;
    expect(await auth.accessToken()).toBe("tok-2");
    const empty = createAuth({
      env: { ERRTRAQ_GCP_ACCESS_TOKEN_CMD: "x" },
      run: async () => "  ",
    });
    await expect(empty.accessToken()).rejects.toThrow("printed nothing");
  });
  it("names the bootstrap secret after the stack and scrubs the SQL resources", () => {
    const loaded = loadConfig(
      {
        project: PROJECT,
        region: REGION,
        stack: "gcp-g8sql",
        "sql-instance": "my-sql-instance",
        "vpc-network": "my-net",
      },
      {},
    );
    expect(loaded.bootstrapSecret).toBe("errtraq-bootstrap-gcp-g8sql");
    expect(
      loadConfig({ project: PROJECT, region: REGION }, {}).bootstrapSecret,
    ).toBe("errtraq-bootstrap-gcp-g8");
    const { scrub } = createScrubber(loaded);
    expect(scrub("my-sql-instance on my-net at 10.20.0.3")).toBe(
      "<instance> on <network> at <ip>",
    );
  });
});

describe("minting the probe JWT", () => {
  it("signs an errtraq JWT with the operator's key and needs a key file", async () => {
    const { generateKeyPairSync, verify } = await import("node:crypto");
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "errtraq-key-"));
    try {
      const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = { ...pair.privateKey.export({ format: "jwk" }), kid: "k1" };
      const file = join(dir, "key.jwk");
      await writeFile(file, JSON.stringify(jwk));
      const loaded = loadConfig(
        { project: PROJECT, region: REGION, "errtraq-key": file },
        {},
      );
      const token = await mintErrtraqToken(loaded, 1_700_000_000_000);
      const [head, body, signature] = token.split(".");
      expect(JSON.parse(Buffer.from(head, "base64url"))).toMatchObject({
        alg: "ES256",
        kid: "k1",
      });
      expect(JSON.parse(Buffer.from(body, "base64url"))).toMatchObject({
        iss: "errtraq:gcp-g8",
        org: "default",
        scope: "event:read event:write",
        iat: 1_700_000_000,
        exp: 1_700_003_600,
      });
      expect(
        verify(
          "sha256",
          Buffer.from(`${head}.${body}`),
          { key: pair.publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64url"),
        ),
      ).toBe(true);
      const erasure = await mintErrtraqToken(
        loaded,
        1_700_000_000_000,
        "event:read erasure:read erasure:write",
      );
      expect(
        JSON.parse(Buffer.from(erasure.split(".")[1], "base64url")).scope,
      ).toBe("event:read erasure:read erasure:write");
      await expect(
        mintErrtraqToken(loadConfig({ project: PROJECT, region: REGION }, {})),
      ).rejects.toThrow("--errtraq-key");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("archive tier names", () => {
  it("derives the catalog, the warehouse bucket and the archive queue from the stack name", () => {
    const config = loadConfig(
      { project: PROJECT, region: REGION, stack: "ga-run" },
      {},
    );
    expect(names(config)).toMatchObject({
      catalogService: "ga-run-catalog",
      catalogDatabaseId: "ga-run-catalog",
      archiveBucket: `ga-run-${PROJECT}-archive`,
      archiveTopic: "ga-run-archive_project",
      archiveJobs: [
        "ga-run-archive-planner",
        "ga-run-retention",
        "ga-run-erasure-worker",
      ],
    });
  });
});
