import { expect, type Page, test } from "@playwright/test";

const ui = () => process.env.ERRTRAQ_UI_URL ?? "";
const token = () => process.env.ERRTRAQ_TOKEN ?? "";

async function signIn(page: Page) {
  await page.goto(`${ui()}/login`);
  await page.getByLabel("JWT").fill(token());
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/issues/);
}

/** A typed entry (`YYYY-MM-DD HH:mm`) `days` from now in the browser's own zone (the UI's default zone). */
function localInput(page: Page, days: number): Promise<string> {
  return page.evaluate((offset) => {
    const d = new Date(Date.now() + offset * 86_400_000);
    const two = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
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
  await range
    .getByLabel("Last seen from", { exact: true })
    .fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/start=/);
  await expect(page.getByText(/last seen in this range/)).toBeVisible();
  // Yesterday to tomorrow holds the seeded issues.
  await range
    .getByLabel("Last seen from", { exact: true })
    .fill(await localInput(page, -1));
  await range
    .getByLabel("Last seen to", { exact: true })
    .fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/end=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // An empty range is refused in the form, before any request.
  await range
    .getByLabel("Last seen to", { exact: true })
    .fill(await localInput(page, -2));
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
  await range
    .getByLabel("Time range from", { exact: true })
    .fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/start=/);
  await expect(page).not.toHaveURL(/range=/);
  await expect(page.getByText(/No events/)).toBeVisible();
  await range
    .getByLabel("Time range from", { exact: true })
    .fill(await localInput(page, -1));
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

test("the date-time picker: keyboard navigation picks a day and a time", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  const field = range.getByLabel("Last seen to", { exact: true });
  // Dates written with the month named, and 12-hour times, settle into the ISO form on leaving;
  // a date alone takes the field's default time (23:59 for To).
  await field.fill("Jan 31, 2026 3:30 pm");
  await field.blur();
  await expect(field).toHaveValue("2026-01-31 15:30");
  await field.fill("31 Jan 2026");
  await field.blur();
  await expect(field).toHaveValue("2026-01-31 23:59");
  // Without a year it is the latest such day that has passed: January 1 is always this year's.
  await field.fill("Jan 1 9:00");
  await field.blur();
  await expect(field).toHaveValue(`${new Date().getFullYear()}-01-01 09:00`);
  await field.fill("1/1 3:00PM");
  await field.blur();
  await expect(field).toHaveValue(`${new Date().getFullYear()}-01-01 15:00`);
  await field.fill("2026-01-31 10:00");
  await range
    .getByRole("button", { name: /^Choose date, Last seen to/ })
    .click();
  const dialog = page.getByRole("dialog", { name: /^Calendar, Last seen to/ });
  await expect(dialog).toBeVisible();
  // The keyboard starts on the picked day, in its month.
  await expect(dialog.getByText("January 2026")).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Saturday, 31 January 2026" }),
  ).toBeFocused();
  // PageDown clamps 31 January to the end of February; ArrowLeft goes one day back.
  await page.keyboard.press("PageDown");
  await expect(dialog.getByText("February 2026")).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Saturday, 28 February 2026" }),
  ).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowUp");
  await expect(
    dialog.getByRole("button", { name: "Friday, 20 February 2026" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  // The picked day keeps the time the field already had.
  await expect(field).toHaveValue("2026-02-20 10:00");
  await expect(dialog.getByRole("gridcell", { selected: true })).toHaveCount(1);
  await dialog.getByLabel("Hour").fill("7");
  await dialog.getByLabel("Minute").fill("45");
  await expect(field).toHaveValue("2026-02-20 07:45");
  // Escape closes and hands focus back to the calendar button.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(
    range.getByRole("button", { name: /^Choose date, Last seen to/ }),
  ).toBeFocused();
  // An empty field takes the bound's default time: the end of the day for "to".
  await field.fill("");
  await range
    .getByRole("button", { name: /^Choose date, Last seen to/ })
    .click();
  await dialog
    .getByRole("button", { name: /^\w+, 15 \w+ \d{4}$/ })
    .first()
    .click();
  await expect(field).toHaveValue(/ 23:59$/);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
  // A half-typed entry is refused on apply.
  await field.fill("2026-02-2");
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(range.getByRole("alert")).toHaveText(
    "Give a full date and time.",
  );
});
