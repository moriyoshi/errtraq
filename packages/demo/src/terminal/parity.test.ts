import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateErrtraqKeyPair,
  hashClientSecret,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The real CLI's functions: what the demo's `errtraq` must print the same output as.
import { generateKeys, mintToken, publicKeysOf } from "../../../cli/src/token";
import type { DemoBackend } from "../backend";
import { createStubBackend } from "../dev/stub-backend";
import { USAGE } from "./errtraq";
import { ShellSession } from "./session";

/**
 * The demo's `errtraq` is a browser re-implementation of a few CLI commands. These tests run the
 * same commands through the CLI's own functions in Node (with a fixed key and clock) and compare.
 */
const NOW = 1_800_000_000;
const stack = {
  name: "demo",
  platform: { config: {} },
} as unknown as StackConfig;
let backend: DemoBackend;
let directory: string;
let keyFile: string;
let session: ShellSession;

beforeAll(async () => {
  backend = await createStubBackend({ baseUrl: "https://errtraq.test/demo" });
  directory = await mkdtemp(join(tmpdir(), "errtraq-demo-parity-"));
  keyFile = join(directory, "errtraq-private.jwk");
  const { privateJwk } = await generateErrtraqKeyPair();
  await writeFile(keyFile, `${JSON.stringify(privateJwk)}\n`);
  await chmod(keyFile, 0o600);
  session = new ShellSession(backend, { now: () => NOW });
  await session.bash.fs.writeFile(
    "/home/user/key.jwk",
    await readFile(keyFile, "utf8"),
  );
  await session.bash.fs.chmod("/home/user/key.jwk", 0o600);
});
afterAll(() => rm(directory, { recursive: true, force: true }));

/** The claims and header of a JWT; the ES256 signature is random per signing, so verify it separately. */
const parts = (token: string) => token.split(".") as [string, string, string];

async function verifies(
  token: string,
  publicJwk: JsonWebKey,
): Promise<boolean> {
  const [header, payload, signature] = parts(token);
  const key = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const bytes = Uint8Array.from(
    atob(
      signature.replaceAll("-", "+").replaceAll("_", "/") +
        "=".repeat((4 - (signature.length % 4)) % 4),
    ),
    (ch) => ch.charCodeAt(0),
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    bytes,
    new TextEncoder().encode(`${header}.${payload}`),
  );
}

describe("errtraq keys public", () => {
  it("prints what the CLI prints", async () => {
    const expected = `${await publicKeysOf(keyFile)}\n`;
    const actual = await session.run("errtraq keys public --key key.jwk");
    expect(actual.stdout).toBe(expected);
    expect(actual.stderr).toBe("");
  });
});

interface MintExtras {
  scopes?: string[];
  ttl?: string;
  subject?: string;
}

describe("errtraq token mint", () => {
  const cases: [string, string[], MintExtras][] = [
    ["defaults", [], {}],
    [
      "scopes, ttl and subject",
      [
        "--scope",
        "event:read",
        "--scope",
        "alerts:read,alerts:write",
        "--ttl",
        "90m",
        "--subject",
        "carol",
      ],
      {
        scopes: ["event:read", "alerts:read", "alerts:write"],
        ttl: "90m",
        subject: "carol",
      },
    ],
  ];
  for (const [name, flags, options] of cases)
    it(`mints the same token claims and Expires line: ${name}`, async () => {
      const real = await mintToken({
        keyFile,
        stack,
        org: "default",
        now: NOW,
        ...options,
      });
      const actual = await session.run(
        `errtraq token mint --key key.jwk --stack ~/stack.ts --org default ${flags.join(" ")}`,
      );
      expect(actual.exitCode).toBe(0);
      const token = actual.stdout.trim();
      const [header, payload] = parts(token);
      // The `jti` is random per token; everything else must be identical.
      const claims = (part: string) => {
        const { jti, ...rest } = JSON.parse(
          atob(part.replaceAll("-", "+").replaceAll("_", "/")),
        );
        expect(jti).toMatch(/^[0-9a-f-]{36}$/);
        return rest;
      };
      expect(header).toBe(parts(real.token)[0]);
      expect(claims(payload)).toEqual(claims(parts(real.token)[1]));
      expect(actual.stderr).toBe(`Expires ${real.expiresAt}\n`);
      expect(
        await verifies(token, backend.publicJwks.keys[0] as JsonWebKey),
      ).toBe(false);
      const publicKey = JSON.parse(await publicKeysOf(keyFile)).keys[0];
      expect(await verifies(token, publicKey)).toBe(true);
    });

  it("fails with the CLI's messages", async () => {
    const lines: [string, MintExtras][] = [
      ["--scope nope", { scopes: ["nope"] }],
      ["--ttl 5", { ttl: "5" }],
      ["--ttl 3d", { ttl: "3d" }],
    ];
    for (const [flags, options] of lines) {
      const real = await mintToken({
        keyFile,
        stack,
        org: "default",
        now: NOW,
        ...options,
      }).then(
        () => "no error",
        (error: Error) => error.message,
      );
      const actual = await session.run(
        `errtraq token mint --key key.jwk --stack ~/stack.ts --org default ${flags}`,
      );
      expect(actual.stderr, flags).toBe(`${real}\n`);
    }
  });
});

describe("errtraq token secret generate", () => {
  it("prints the CLI's two lines and its hash matches the secret", async () => {
    const source = await readFile(
      join(import.meta.dirname, "../../../cli/src/bin.ts"),
      "utf8",
    );
    const result = await session.run("errtraq token secret generate");
    const [secretLine, configLine] = result.stdout.trim().split("\n") as [
      string,
      string,
    ];
    const secret = secretLine.replace(
      "Secret (give it to the client, shown once, never commit it): ",
      "",
    );
    expect(secret).not.toBe(secretLine);
    expect(configLine).toBe(
      `Config (tokenIssuer.clients[].auth): { method: "client_secret", secretHash: "${await hashClientSecret(secret)}" }`,
    );
    // The static text is the same as in bin.ts.
    expect(source).toContain(
      "Secret (give it to the client, shown once, never commit it): $" +
        "{secret}",
    );
    expect(source).toContain(
      'Config (tokenIssuer.clients[].auth): { method: "client_secret", secretHash: "$' +
        '{secretHash}" }',
    );
    expect(source).toContain(JSON.stringify(result.stderr.trim()));
  });
});

describe("errtraq keys generate", () => {
  it("prints the CLI's three lines and writes the same files", async () => {
    const real = await generateKeys(join(directory, "real"));
    const actual = await session.run("errtraq keys generate --out out");
    const generic = (text: string) =>
      text
        .replaceAll(join(directory, "real"), "<dir>")
        .replaceAll("/home/user/out", "<dir>")
        .replace(/Key id: \S+/, "Key id: <kid>");
    const expected = generic(
      `Private key (keep secret, mode 0600): ${real.privatePath}\nPublic key set (for the issuer's jwks): ${real.publicPath}\nKey id: ${real.kid}\n`,
    );
    expect(generic(actual.stdout)).toBe(expected);
    const privateText = await session.bash.fs.readFile(
      "/home/user/out/errtraq-private.jwk",
    );
    expect(privateText.endsWith("}\n")).toBe(true);
    expect(Object.keys(JSON.parse(privateText)).sort()).toEqual(
      Object.keys(JSON.parse(await readFile(real.privatePath, "utf8"))).sort(),
    );
    const publicText = await session.bash.fs.readFile(
      "/home/user/out/errtraq-public.jwks.json",
    );
    expect(publicText).toBe(
      `${JSON.stringify(JSON.parse(publicText), null, 2)}\n`,
    );
    expect(
      Object.keys(
        JSON.parse(await readFile(real.publicPath, "utf8")).keys[0],
      ).sort(),
    ).toEqual(Object.keys(JSON.parse(publicText).keys[0]).sort());
  });
});

describe("usage text", () => {
  it("is the CLI's", async () => {
    const source = await readFile(
      join(import.meta.dirname, "../../../cli/src/bin.ts"),
      "utf8",
    );
    const literal = /const USAGE =\n\s{2}(".*");\n/.exec(source)?.[1];
    expect(literal).toBeDefined();
    expect(USAGE).toBe(JSON.parse(literal as string));
  });
});
