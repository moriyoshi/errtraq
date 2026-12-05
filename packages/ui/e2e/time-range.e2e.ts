import { expect, type Page, test } from "@playwright/test";

const ui = () => process.env.ERRTRAQ_UI_URL ?? "";
const token = () => process.env.ERRTRAQ_TOKEN ?? "";

async function signIn(page: Page) {
  await page.goto(`${ui()}/login`);
  await page.getByLabel("JWT").fill(token());
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/issues/);
}

/** A `datetime-local` value `days` from now in the browser's own zone (the UI's default zone). */
function localInput(page: Page, days: number): Promise<string> {
  return page.evaluate((offset) => {
    const d = new Date(Date.now() + offset * 86_400_000);
    const two = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
  }, days);
}

test("issues: a last-seen range narrows the list, goes in the URL, and clears", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // Everything was seeded just now: a range starting tomorrow finds nothing.
  await range.getByLabel("Last seen from").fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/start=/);
  await expect(page.getByText(/last seen in this range/)).toBeVisible();
  // Yesterday to tomorrow holds the seeded issues.
  await range.getByLabel("Last seen from").fill(await localInput(page, -1));
  await range.getByLabel("Last seen to").fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/end=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // An empty range is refused in the form, before any request.
  await range.getByLabel("Last seen to").fill(await localInput(page, -2));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(range.getByRole("alert")).toHaveText(
    "The start must be before the end.",
  );
  await range.getByRole("button", { name: "Clear" }).click();
  await expect(page).not.toHaveURL(/start=|end=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
});

test("events: a custom range replaces the period", async ({ page }) => {
  await signIn(page);
  await page.getByRole("tab", { name: "Events" }).click();
  await expect(page).toHaveURL(/\/events/);
  const rows = page.locator(".project-events-table time");
  await expect(rows.first()).toBeVisible();
  await page.getByLabel("Time range").first().selectOption("24h");
  await expect(page).toHaveURL(/range=24h/);
  await page.getByLabel("Time range").first().selectOption("custom");
  const range = page.getByRole("form", { name: "Time range" });
  await range.getByLabel("Time range from").fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/start=/);
  await expect(page).not.toHaveURL(/range=/);
  await expect(page.getByText(/No events/)).toBeVisible();
  await range.getByLabel("Time range from").fill(await localInput(page, -1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(rows.first()).toBeVisible();
});

test("level labels take the theme's earth tones in both themes", async ({
  page,
}) => {
  await signIn(page);
  const label = page.locator('.issue-row .level[data-level="error"]').first();
  await expect(label).toBeVisible();
  const colours = () =>
    label.evaluate((el) => {
      const style = getComputedStyle(el);
      return { color: style.color, background: style.backgroundColor };
    });
  const light = await colours();
  // Error is brick on its tint, not the old crimson danger colours.
  expect(light).toEqual({
    color: "rgb(142, 42, 20)",
    background: "rgb(246, 224, 214)",
  });
  await page.screenshot({
    path: "../../.agents-workspace/tmp/ui-e2e-results/levels-light.png",
  });
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect.poll(colours).toEqual({
    color: "rgb(255, 156, 134)",
    background: "rgb(58, 29, 21)",
  });
  await page.screenshot({
    path: "../../.agents-workspace/tmp/ui-e2e-results/levels-dark.png",
  });
  await page.getByRole("button", { name: "Light theme" }).click();
});
