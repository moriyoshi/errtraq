import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bootstrapProject,
  parseErrtraqPrivateJwk,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import {
  generateKeys,
  mintToken,
  PRIVATE_KEY_FILE,
  PUBLIC_KEYS_FILE,
  parseDuration,
} from "../../cli/src/token.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

/** `errtraq keys generate` and `errtraq token mint`, end to end against the API app. */
describe("errtraq keys generate and token mint", () => {
  async function workdir() {
    const root = resolve(".agents-workspace/tmp");
    await mkdir(root, { recursive: true });
    return mkdtemp(join(root, "token-test-"));
  }
  const stack = (extra: object = {}) =>
    ({
      name: "demo",
      platform: { config: extra },
    }) as never;

  it("writes the private key with mode 0600, the public set separately, and prints no secret", async () => {
    const dir = await workdir();
    try {
      const out = join(dir, "keys");
      const result = await generateKeys(out);
      expect((await stat(result.privatePath)).mode & 0o777).toBe(0o600);
      expect(result.privatePath).toBe(join(out, PRIVATE_KEY_FILE));
      const privateJwk = parseErrtraqPrivateJwk(
        JSON.parse(await readFile(result.privatePath, "utf8")),
      );
      const publicText = await readFile(join(out, PUBLIC_KEYS_FILE), "utf8");
      const publicSet = JSON.parse(publicText);
      expect(publicSet.keys).toHaveLength(1);
      expect(publicSet.keys[0].kid).toBe(privateJwk.kid);
      expect(publicText).not.toContain(privateJwk.d);
      // The result names files and the key id only.
      expect(JSON.stringify(result)).not.toContain(privateJwk.d);
      // Never overwrites existing keys.
      await expect(generateKeys(out)).rejects.toThrow(/Refusing to overwrite/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mints a JWT the API accepts, and refuses over-long lifetimes and loose key files", async () => {
    const dir = await workdir();
    try {
      const keys = await generateKeys(join(dir, "keys"));
      const publicSet = JSON.parse(await readFile(keys.publicPath, "utf8"));
      const clock = new FakeClock();
      const now = Date.parse(clock.now()) / 1000;
      const store = new MemoryActiveStore();
      await bootstrapProject({
        store,
        kv: new MemoryKV(clock),
        ids: new DeterministicIdGen(),
        orgSlug: "org",
        projectSlug: "project",
      });
      const app = createApiApp({
        store,
        clock,
        auth: {
          issuers: [
            {
              preset: "errtraq",
              issuer: "errtraq:demo",
              audience: "errtraq",
              jwks: publicSet,
              algorithms: ["ES256"],
            },
          ],
        },
      });
      const minted = await mintToken({
        keyFile: keys.privatePath,
        stack: stack(),
        org: "org",
        scopes: ["event:read"],
        ttl: "30m",
        subject: "ci",
        now,
      });
      expect(minted.expiresAt).toBe(
        new Date((now + 1800) * 1000).toISOString(),
      );
      const whoami = await app.request("/api/0/", {
        headers: { authorization: `Bearer ${minted.token}` },
      });
      expect(whoami.status).toBe(200);
      expect(await whoami.json()).toMatchObject({
        auth: { scopes: ["event:read"] },
        user: { id: "ci" },
      });
      // Over the issuer's default cap, an unknown scope and a loose key file.
      await expect(
        mintToken({
          keyFile: keys.privatePath,
          stack: stack(),
          org: "org",
          ttl: "2d",
          now,
        }),
      ).rejects.toThrow(/exceeds the issuer's maxLifetimeSec/);
      await expect(
        mintToken({
          keyFile: keys.privatePath,
          stack: stack(),
          org: "org",
          scopes: ["admin"],
          now,
        }),
      ).rejects.toThrow(/Unknown scope/);
      const { chmod } = await import("node:fs/promises");
      await chmod(keys.privatePath, 0o644);
      await expect(
        mintToken({
          keyFile: keys.privatePath,
          stack: stack(),
          org: "org",
          now,
        }),
      ).rejects.toThrow(/readable by other users/);
      await chmod(keys.privatePath, 0o600);
      // A longer cap is honoured, with a warning past a week.
      const long = await mintToken({
        keyFile: keys.privatePath,
        stack: stack({
          issuers: [{ preset: "errtraq", maxLifetimeSec: 30 * 86400 }],
        }),
        org: "org",
        ttl: "30d",
        now,
      });
      expect(long.warning).toMatch(/static secret/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses durations", () => {
    expect(parseDuration("90")).toBe(90);
    expect(parseDuration("15m")).toBe(900);
    expect(parseDuration("12h")).toBe(43200);
    expect(parseDuration("7d")).toBe(604800);
    expect(() => parseDuration("1w")).toThrow(/Invalid duration/);
  });
});
