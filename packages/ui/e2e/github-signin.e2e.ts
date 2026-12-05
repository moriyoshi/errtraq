import { expect, test } from "@playwright/test";

const issuesUrl = /\/default\/default\/issues(\?.*)?$/;

// GH-d: the UI's ordinary single sign-on against the token issuer's /signin, which signs in with
// a fake GitHub (global-setup.ts). Nothing in the UI knows it is GitHub.
test("GitHub sign-in: the token issuer's provider signs a GitHub organization member in", async ({
  page,
}) => {
  const ui = process.env.ERRTRAQ_GITHUB_UI_URL ?? "";
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/0/"))
      requests.push(r.headers().authorization ?? "");
  });
  await page.goto(`${ui}/`);
  await expect(page).toHaveURL(/\/login$/);
  await page
    .getByRole("button", { name: "Sign in with single sign-on" })
    .click();
  // UI, issuer, GitHub, issuer, UI: the code and state are gone from the address bar.
  await expect(page).toHaveURL(issuesUrl);
  expect(page.url()).not.toMatch(/code=|state=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  expect(requests.some((h) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(h))).toBe(
    true,
  );
  // The display name comes from GitHub, through the Errtraq token.
  const who = page.locator(".identity");
  await expect(who.locator(".identity-name")).toHaveText(/Octo E2E/);
  await expect(who.locator(".identity-org")).toContainText("default");
  // The browser-binding cookie lives on the issuer's origin only, and is gone after the callback.
  const cookies = await page.context().cookies();
  expect(cookies.some((c) => c.name.startsWith("__Host-errtraq"))).toBe(false);
});
