import { defineConfig } from "@playwright/test";

/** The opt-in Keycloak acceptance lane (`pnpm e2e:keycloak`); the default config ignores its spec. */
export default defineConfig({
  testDir: "e2e",
  testMatch: "keycloak.e2e.ts",
  globalSetup: "./e2e/keycloak/global-setup.ts",
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  outputDir: "../../.agents-workspace/tmp/keycloak-e2e-results",
});
