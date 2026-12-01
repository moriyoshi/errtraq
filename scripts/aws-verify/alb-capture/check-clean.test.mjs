import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkText, runValues, secretTokens } from "./check-clean.mjs";

const script = fileURLToPath(new URL("./check-clean.mjs", import.meta.url));
const clean = JSON.stringify(
  {
    redacted: {
      headers: {
        host: "example.com",
        "x-forwarded-for": "203.0.113.10",
        cookie: "AWSELBAuthSessionCookie-0=<redacted:30>",
      },
      requestContext: {
        elb: {
          targetGroupArn:
            "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/example/0000000000000000",
        },
      },
    },
    derived: { assertion: { present: true, headerKey: "x-amzn-oidc-data" } },
  },
  null,
  2,
);
const rules = (text, options) => [
  ...new Set(checkText(text, options).map((hit) => hit.rule)),
];
const JWT = `eyJhbGciOiJFUzI1NiJ9.${"a".repeat(20)}.${"b".repeat(20)}`;

describe("checkText: the deny patterns", () => {
  it("passes a clean capture", () => {
    expect(checkText(clean)).toEqual([]);
  });
  it.each([
    ["a JWT header prefix", "eyJhbGciOi", "jwt-header-prefix"],
    [
      "three dotted segments",
      `${"x".repeat(10)}.${"y".repeat(10)}.${"z".repeat(10)}`,
      "jwt-three-segments",
    ],
    ["an ARN", "arn:aws:iam::123456789012:role/x", "arn"],
    ["a 12-digit run", "id 210987654321 here", "twelve-digit-run"],
    ["amazonaws.com", "https://x.us-east-2.amazonaws.com/", "amazonaws.com"],
    ["cognito", "Cognito-IDP", "cognito"],
    ["elb.", "public-keys.auth.elb.us-east-2", "elb."],
    ["an email", "alice@example.com", "at-sign"],
    ["another IPv4 address", "10.0.0.12", "ipv4"],
    ["an IPv6 address", "fe80::1", "ipv6"],
    ["a full IPv6 address", "2001:db8:0:0:0:0:0:1", "ipv6"],
    [
      "a cookie value",
      "AWSELBAuthSessionCookie-0=abcDEF123",
      "session-cookie-value",
    ],
    ["a Bearer token", "Bearer abc", "bearer"],
    [
      "an oidc header value",
      '"x-amzn-oidc-identity": "user-1"',
      "oidc-header-value",
    ],
    [
      "an oidc header value in an array",
      '"x-amzn-oidc-data": ["abc"]',
      "oidc-header-value",
    ],
  ])("flags %s", (_name, text, rule) => {
    expect(rules(text)).toContain(rule);
  });
  it("allows the placeholders and nothing near them", () => {
    expect(
      checkText("203.0.113.10 and Root=1-00000000-000000000000000000000000"),
    ).toEqual([]);
    expect(rules("203.0.113.11")).toContain("ipv4");
    expect(
      rules(
        "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/example/0000000000000001",
      ),
    ).toContain("arn");
    expect(
      checkText(
        '"AWSELBAuthSessionCookie-1=<redacted:12>"; "x-amzn-oidc-data": "<derived:5>"',
      ),
    ).toEqual([]);
  });
  it("reports positions and rules, never the matched text", () => {
    const hits = checkText(`line one\nBearer ${JWT}\n`);
    expect(hits.map((hit) => hit.line)).toContain(2);
    expect(JSON.stringify(hits)).not.toContain("eyJ");
  });
});

describe("checkText: the run's own values", () => {
  it("finds the run values and secret tokens, case-insensitively, without echoing them", () => {
    const { values } = runValues({
      ALB_HOST: "errtraq.run.example.net",
      POOL_DOMAIN: "auth-run",
      ALB_PRIORITY: "1",
      AWS_REGION: "eu-central-9",
      UNRELATED: "x".repeat(10),
      GRANT_SUB: "sub-1234-abcd",
    });
    expect(values.map((v) => v.name).sort()).toEqual([
      "ALB_HOST",
      "AWS_REGION",
      "GRANT_SUB",
      "POOL_DOMAIN",
    ]);
    expect(runValues({ ALB_PRIORITY: "1" }).skipped).toEqual(["ALB_PRIORITY"]);
    expect(rules("host ERRTRAQ.run.example.net here", { values })).toEqual([
      "run-value:ALB_HOST",
    ]);
    expect(rules("in eu-central-9", { values })).toEqual([
      "run-value:AWS_REGION",
    ]);
    expect(rules("nothing here", { values })).toEqual([]);
    expect(
      JSON.stringify(checkText("sub-1234-abcd", { values })),
    ).not.toContain("1234");
  });
  it("takes the value column of a cookie file and the part after = of a name=value line, not the names", () => {
    const netscape =
      "# Netscape HTTP Cookie File\n#HttpOnly_errtraq.example.com\tFALSE\t/\tTRUE\t0\tAWSELBAuthSessionCookie-0\tVALUE0123456789abcdef";
    expect(secretTokens(netscape)).toEqual(["VALUE0123456789abcdef"]);
    expect(
      secretTokens(
        "AWSELBAuthSessionCookie-0=SECRETVALUE9876; other=second-value-1",
      ),
    ).toContain("SECRETVALUE9876");
    expect(
      secretTokens("AWSELBAuthSessionCookie-0=SECRETVALUE9876"),
    ).not.toContain("AWSELBAuthSessionCookie-0");
    expect(secretTokens("user-sub-1234")).toEqual(["user-sub-1234"]);
    const secrets = secretTokens("name=SECRETVALUE9876");
    expect(
      rules('{"cookie": "AWSELBAuthSessionCookie-0=<redacted:13>"}', {
        secrets,
      }),
    ).toEqual([]);
    expect(rules("see SECRETVALUE9876", { secrets })).toEqual([
      "secret-file-token:0",
    ]);
  });
});

describe("the command line", () => {
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });
  it("exits 0 for a clean file and 1 with rule and line only for a dirty one", () => {
    const dir = mkdtempSync(join(tmpdir(), "alb-capture-"));
    try {
      const good = join(dir, "good.json");
      const bad = join(dir, "bad.json");
      const secret = join(dir, "cookies.txt");
      writeFileSync(good, clean);
      writeFileSync(
        bad,
        `{\n"a": "${JWT}",\n"b": "errtraq.run.example.net"\n}\n`,
      );
      writeFileSync(
        secret,
        "AWSELBAuthSessionCookie-0=COOKIEVALUE-0123456789\n",
      );
      const ok = run([good, "--secret-file", secret], {
        ALB_HOST: "errtraq.run.example.net",
      });
      expect(ok.status).toBe(0);
      const dirty = run([bad], { ALB_HOST: "errtraq.run.example.net" });
      expect(dirty.status).toBe(1);
      expect(dirty.stdout).toContain("bad.json:2: jwt-header-prefix");
      expect(dirty.stdout).toContain("run-value:ALB_HOST");
      expect(dirty.stdout + dirty.stderr).not.toContain(
        "errtraq.run.example.net",
      );
      expect(dirty.stdout + dirty.stderr).not.toContain("eyJ");
      expect(run([]).status).toBe(2);
      expect(run([join(dir, "missing.json")]).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
