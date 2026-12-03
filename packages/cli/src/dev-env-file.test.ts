import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { devEnvFile, writeDevEnvFile } from "./dev-env-file.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

it("carries the DSN, JWT, API target and development issuer", () => {
  expect(
    devEnvFile({
      dsn: "http://key@127.0.0.1:8787/1",
      apiOrigin: "http://127.0.0.1:8787",
      token: "jwt",
      issuer: "http://127.0.0.1:8787/_dev/oidc",
      clientId: "errtraq-dev",
    }).split("\n"),
  ).toEqual([
    expect.stringMatching(/^# /),
    "ERRTRAQ_DSN=http://key@127.0.0.1:8787/1",
    "ERRTRAQ_TOKEN=jwt",
    "ERRTRAQ_API_TARGET=http://127.0.0.1:8787",
    "VITE_ERRTRAQ_OIDC_ISSUER=http://127.0.0.1:8787/_dev/oidc",
    "VITE_ERRTRAQ_OIDC_CLIENT_ID=errtraq-dev",
    "",
  ]);
});

it("leaves the issuer out when the dev issuer is disabled", () => {
  const text = devEnvFile({
    dsn: "http://key@localhost:8787/1",
    apiOrigin: "http://localhost:8787",
    token: "jwt",
  });
  expect(text).toContain("ERRTRAQ_TOKEN=jwt");
  expect(text).not.toContain("VITE_");
});

it("replaces an existing file and makes it owner-only", async () => {
  dir = await mkdtemp(join(tmpdir(), "errtraq-env-"));
  const path = join(dir, ".env.local");
  await writeFile(path, "OLD=1\n", { mode: 0o644 });
  await writeDevEnvFile(path, {
    dsn: "http://key@127.0.0.1:8787/1",
    apiOrigin: "http://127.0.0.1:8787",
  });
  expect(await readFile(path, "utf8")).not.toContain("OLD");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});
