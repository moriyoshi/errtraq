import { defineConfig } from "@playwright/test";

/** The emulator runner starts and seeds the generated deployment before Playwright. */
export default defineConfig({
  testDir: "e2e",
  testMatch: "ui.e2e.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  outputDir: "../../.agents-workspace/tmp/ui-emulated-results",
});
