import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

// Opt-in acceptance lane (`pnpm e2e:keycloak`): the built UI and API against a real Keycloak in
// Docker. Skips, exit 0, when Docker or the Playwright Chromium is unavailable.
const here = resolve(import.meta.dirname, "../..");
const image =
  process.env.ERRTRAQ_KEYCLOAK_IMAGE ?? "quay.io/keycloak/keycloak:26.2.5";
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
if (docker("info").status !== 0) {
  console.log("SKIP e2e:keycloak: Docker is unavailable");
  process.exit(0);
}
const browser = chromium.executablePath();
if (!existsSync(browser)) {
  console.log(
    `SKIP e2e:keycloak: Playwright Chromium is not installed (${browser}). Install it with: pnpm --filter @moriyoshi/errtraq-ui exec playwright install chromium`,
  );
  process.exit(0);
}
if (!existsSync(resolve(here, "dist/index.html"))) {
  console.error(
    "The UI is not built. Run: pnpm --filter @moriyoshi/errtraq-ui build",
  );
  process.exit(1);
}
if (!existsSync(resolve(here, "../cli/dist/bin.js"))) {
  console.error("The CLI is not built. Run: pnpm build");
  process.exit(1);
}
if (docker("image", "inspect", image).status !== 0) {
  const pull = docker("pull", image);
  if (pull.status !== 0) {
    console.log(
      `SKIP e2e:keycloak: the image ${image} is absent and cannot be pulled: ${pull.stderr.trim()}`,
    );
    process.exit(0);
  }
}
const result = spawnSync(
  process.execPath,
  [
    resolve(here, "node_modules/@playwright/test/cli.js"),
    "test",
    "--config",
    resolve(here, "playwright.keycloak.config.ts"),
    ...process.argv.slice(2),
  ],
  {
    stdio: "inherit",
    cwd: here,
    env: { ...process.env, ERRTRAQ_KEYCLOAK_IMAGE: image },
  },
);
process.exit(result.status ?? 1);
