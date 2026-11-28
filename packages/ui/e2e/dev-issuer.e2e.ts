import { expect, test } from "@playwright/test";

const ui = () => process.env.ERRTRAQ_DEV_UI_URL ?? "";
const issuer = () => process.env.ERRTRAQ_DEV_ISSUER ?? "";

test("signs in through the built-in development issuer", async ({ page }) => {
  await page.goto(`${ui()}/`);
  await expect(page).toHaveURL(/\/login$/);
  const authorize = page.waitForResponse((response) =>
    response.url().startsWith(`${issuer()}/authorize?`),
  );
  const token = page.waitForResponse((response) =>
    response.url().startsWith(`${issuer()}/token`),
  );
  const issues = page.waitForResponse((response) =>
    response.url().includes("/api/0/projects/default/default/issues/"),
  );
  await page
    .getByRole("button", { name: "Sign in with single sign-on" })
    .click();
  const authorization = await authorize;
  expect(authorization.status()).toBe(302); // The local user is approved automatically.
  const params = new URL(authorization.url()).searchParams;
  expect(params.get("client_id")).toBe("errtraq-dev");
  expect(params.get("redirect_uri")).toBe(`${ui()}/auth/callback`);
  expect(params.get("code_challenge_method")).toBe("S256");
  expect((await token).status()).toBe(200);
  const issueResponse = await issues;
  expect(issueResponse.status()).toBe(200);
  expect(issueResponse.request().headers().authorization).toMatch(/^Bearer /);
  await expect(page).toHaveURL(/\/default\/default\/issues(?:\?.*)?$/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  await expect(page.locator(".identity-name")).toContainText("Local developer");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(
    await page.evaluate(() => sessionStorage.getItem("errtraq.token")),
  ).toBeNull();
});

test("development issuer refuses an unregistered redirect", async ({
  page,
}) => {
  const url = new URL(`${issuer()}/authorize`);
  url.searchParams.set("client_id", "errtraq-dev");
  url.searchParams.set("redirect_uri", `${ui()}/unregistered`);
  const response = await page.goto(url.toString());
  expect(response?.status()).toBe(400);
  await expect(page.locator("body")).toContainText("invalid redirect_uri");
  expect(page.url()).toBe(url.toString());
});
