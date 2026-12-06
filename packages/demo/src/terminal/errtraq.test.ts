import { beforeAll, describe, expect, it } from "vitest";
import type { DemoBackend } from "../backend";
import { createStubBackend } from "../dev/stub-backend";
import { PRIVATE_KEY_FILE, PUBLIC_KEYS_FILE, USAGE } from "./errtraq";
import { ShellSession } from "./session";

const KEY = "~/.errtraq/keys/errtraq-private.jwk";
let backend: DemoBackend;
beforeAll(async () => {
  backend = await createStubBackend({ baseUrl: "https://errtraq.test/demo" });
});
const decode = (part: string) =>
  JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/")));

describe("errtraq", () => {
  it("prints the usage text without arguments", async () => {
    const result = await new ShellSession(backend).run("errtraq");
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: `${USAGE}\n`,
    });
  });

  it("answers for commands that need the real CLI", async () => {
    const session = new ShellSession(backend);
    for (const [line, name] of [
      ["errtraq build --stack ~/stack.ts", "build"],
      ["errtraq dev --stack ~/stack.ts", "dev"],
      ["errtraq infra generate --stack ~/stack.ts", "infra"],
      ["errtraq token fetch --token-url x", "token fetch"],
      ["errtraq whatever", "whatever"],
    ] as const) {
      const result = await session.run(line);
      expect(result.exitCode, line).toBe(1);
      expect(result.stderr).toBe(
        `errtraq ${name} is not available in the browser demo; see https://errtraq.dev/docs/cli\n`,
      );
    }
  });

  it("mints a token the demo backend accepts the claims of", async () => {
    const session = new ShellSession(backend, { now: () => 1_800_000_000 });
    const result = await session.run(
      `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default --scope event:read --scope "alerts:read,alerts:write" --ttl 2h --subject alice`,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("Expires 2027-01-15T10:00:00.000Z\n");
    const [header, payload] = result.stdout.trim().split(".") as [
      string,
      string,
    ];
    expect(decode(header)).toMatchObject({
      alg: "ES256",
      kid: (backend.privateJwk as { kid: string }).kid,
    });
    expect(decode(payload)).toMatchObject({
      iss: "errtraq:demo",
      aud: "errtraq",
      sub: "alice",
      iat: 1_800_000_000,
      exp: 1_800_007_200,
    });
  });

  it("rejects bad token mint input like the CLI", async () => {
    const session = new ShellSession(backend);
    const run = (line: string) => session.run(line);
    expect((await run("errtraq token mint --org default")).stderr).toBe(
      "token mint requires --stack and --org\n",
    );
    expect(
      (await run("errtraq token mint --stack ~/stack.ts --org default")).stderr,
    ).toBe(
      "token mint requires --key <private.jwk> or --signer aws-kms:<key ARN> | gcp-kms:<key version name>\n",
    );
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default --scope nope`,
        )
      ).stderr,
    ).toMatch(/^Unknown scope nope; use one of event:read/);
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default --ttl 10s`,
        )
      ).stderr,
    ).toBe("The lifetime must be at least 60 seconds\n");
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default --ttl 2d`,
        )
      ).stderr,
    ).toContain("exceeds the issuer's maxLifetimeSec of 86400");
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default --ttl 1x`,
        )
      ).stderr,
    ).toBe('Invalid duration "1x" (examples: 90m, 1h, 7d)\n');
    expect(
      (
        await run(
          `errtraq token mint --key ~/nokey --stack ~/stack.ts --org default`,
        )
      ).exitCode,
    ).toBe(1);
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/nostack.ts --org default`,
        )
      ).stderr,
    ).toContain("ENOENT");
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default --bogus 1`,
        )
      ).stderr,
    ).toBe(`${USAGE}\n`);
    await run(`chmod 644 ${KEY}`);
    expect(
      (
        await run(
          `errtraq token mint --key ${KEY} --stack ~/stack.ts --org default`,
        )
      ).stderr,
    ).toContain("is readable by other users; run chmod 600 on it");
  });

  it("generates keys, refuses to overwrite, and mints with the new key", async () => {
    const session = new ShellSession(backend);
    const result = await session.run("errtraq keys generate --out ~/mykeys");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toBe(
      `Private key (keep secret, mode 0600): /home/user/mykeys/${PRIVATE_KEY_FILE}`,
    );
    expect(lines[1]).toBe(
      `Public key set (for the issuer's jwks): /home/user/mykeys/${PUBLIC_KEYS_FILE}`,
    );
    expect(lines[2]).toMatch(/^Key id: \S+$/);
    expect(result.stdout).not.toContain('"d"');
    const mode =
      (await session.bash.fs.stat(`/home/user/mykeys/${PRIVATE_KEY_FILE}`))
        .mode & 0o777;
    expect(mode).toBe(0o600);
    const again = await session.run("errtraq keys generate --out ~/mykeys");
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toBe(
      "Refusing to overwrite an existing key file in /home/user/mykeys; choose another --out directory\n",
    );
    expect((await session.run("errtraq keys generate")).stderr).toBe(
      "keys generate requires --out <dir>\n",
    );
    const mint = await session.run(
      `errtraq token mint --key ~/mykeys/${PRIVATE_KEY_FILE} --stack ~/stack.ts --org default`,
    );
    expect(mint.exitCode).toBe(0);
    const pub = await session.run(
      `errtraq keys public --key ~/mykeys/${PRIVATE_KEY_FILE}`,
    );
    expect(JSON.parse(pub.stdout).keys[0].kid).toBe(
      lines[2]?.replace("Key id: ", ""),
    );
    expect(JSON.parse(pub.stdout).keys[0].d).toBeUndefined();
  });

  it("generates a client secret and its hash", async () => {
    const result = await new ShellSession(backend).run(
      "errtraq token secret generate",
    );
    expect(result.exitCode).toBe(0);
    const [first, second] = result.stdout.trim().split("\n") as [
      string,
      string,
    ];
    expect(first).toMatch(
      /^Secret \(give it to the client, shown once, never commit it\): [\w-]{43}$/,
    );
    expect(second).toMatch(
      /^Config \(tokenIssuer\.clients\[\]\.auth\): \{ method: "client_secret", secretHash: ".+" \}$/,
    );
    expect(result.stderr).toBe(
      "client_secret is the weakest method: prefer private_key_jwt. Serve the issuer over TLS only.\n",
    );
  });

  it("validates the demo stack and needs --stack", async () => {
    const session = new ShellSession(backend);
    const ok = await session.run("errtraq validate --stack ~/stack.ts");
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.split("\n")[0]).toBe("Valid stack: demo");
    expect(ok.stdout).toContain("Selection store: store-memory");
    expect((await session.run("errtraq validate")).stderr).toBe(
      "Invalid command arguments: --stack is required\n",
    );
    expect(
      (await session.run("errtraq validate --stack ~/missing.ts")).exitCode,
    ).toBe(1);
  });

  it("shows the project rate limits", async () => {
    const session = new ShellSession(backend);
    const result = await session.run(
      "errtraq project rate-limits --stack ~/stack.ts --org default --project default",
    );
    expect(result.stdout).toBe(
      "issue events per window: stack limit\nnew issues per window: stack limit\n",
    );
    expect(
      (
        await session.run(
          "errtraq project rate-limits --stack ~/stack.ts --org default",
        )
      ).stderr,
    ).toBe("project rate-limits requires --org and --project\n");
    expect(
      (
        await session.run(
          "errtraq project rate-limits --stack ~/stack.ts --org default --project default --issue-events 0",
        )
      ).stderr,
    ).toBe('--issue-events must be a positive integer or "none"\n');
  });

  it("bootstrap prints the DSN", async () => {
    const result = await new ShellSession(backend).run(
      "errtraq bootstrap --stack ~/stack.ts",
    );
    expect(result.stdout).toBe(
      `Bootstrap complete; the demo project is already bootstrapped.\nDSN: ${backend.dsn}\n`,
    );
  });
});
