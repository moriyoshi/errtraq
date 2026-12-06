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

test("the From / To fields take typed dates in the forgiving formats", async ({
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
  // A half-typed entry is refused on apply.
  await field.fill("2026-02-2");
  await range.getByRole("button", { name: "Apply" }).click();
  await expect(range.getByRole("alert")).toHaveText(
    "Give a full date and time.",
  );
  // One calendar button serves the pair; the fields have none of their own.
  await expect(
    range.getByRole("button", { name: "Choose range, Last seen" }),
  ).toHaveCount(1);
  await expect(range.getByRole("button", { name: /^Choose date/ })).toHaveCount(
    0,
  );
});

test("the range picker: keyboard picks a start and an end across a month, times, Apply", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  const from = range.getByLabel("Last seen from", { exact: true });
  const to = range.getByLabel("Last seen to", { exact: true });
  await from.fill("2026-11-25 08:00");
  await to.fill("2026-11-26 09:00");
  await range.getByRole("button", { name: "Choose range, Last seen" }).click();
  const dialog = page.getByRole("dialog", { name: "Calendar, Last seen" });
  await expect(dialog).toBeVisible();
  // Two months side by side, the range's month on the left; the keyboard is on the start day.
  await expect(dialog.locator(".drp-month")).toHaveCount(2);
  await expect(dialog.getByText("November 2026")).toBeVisible();
  await expect(dialog.getByText("December 2026")).toBeVisible();
  const cursor = dialog.locator('[role="gridcell"] button[tabindex="0"]');
  await expect(cursor).toBeFocused();
  await expect(cursor).toHaveAccessibleName(
    "Wednesday, 25 November 2026, start of the range",
  );
  await expect(
    dialog.getByRole("button", {
      name: /, 26 November 2026, end of the range/,
    }),
  ).toBeVisible();
  await expect(dialog.getByRole("gridcell", { selected: true })).toHaveCount(2);
  // Enter starts over on the focused day; a week down is 2 December, in the other month.
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText(
    "Start: Wednesday, 25 November 2026",
  );
  await expect(dialog.locator(".drp-span")).toHaveText(
    "2026-11-25 08:00 → pick the last day",
  );
  await page.keyboard.press("ArrowDown");
  await expect(cursor).toHaveAccessibleName(/^Wednesday, 2 December 2026/);
  // The span from the start to the focused day is previewed before the end is picked.
  await expect(dialog.locator(".drp-cell.band")).not.toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(dialog.getByRole("status")).toHaveText(
    "End: Wednesday, 2 December 2026",
  );
  await expect(cursor).toHaveAccessibleName(
    "Wednesday, 2 December 2026, end of the range",
  );
  await expect(
    dialog.getByRole("button", {
      name: /, 30 November 2026, within the range/,
    }),
  ).toBeVisible();
  // Times: the start defaults to 00:00 and the end to 23:59 once a day is picked.
  await dialog.getByLabel("Start time").fill("0630");
  await dialog.getByLabel("Start time").blur();
  await expect(dialog.getByLabel("Start time")).toHaveValue("06:30");
  await dialog.getByLabel("End time").fill("6:45 pm");
  await dialog.getByLabel("End time").blur();
  await expect(dialog.getByLabel("End time")).toHaveValue("18:45");
  await expect(dialog.locator(".drp-span")).toHaveText(
    "2026-11-25 06:30 → 2026-12-02 18:45",
  );
  // Nothing has applied yet.
  await expect(from).toHaveValue("2026-11-25 08:00");
  await expect(page).not.toHaveURL(/start=/);
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    range.getByRole("button", { name: "Choose range, Last seen" }),
  ).toBeFocused();
  await expect(from).toHaveValue("2026-11-25 06:30");
  await expect(to).toHaveValue("2026-12-02 18:45");
  await expect(page).toHaveURL(/start=/);
  await expect(page).toHaveURL(/end=/);
  // Nothing was last seen back then.
  await expect(page.getByText(/last seen in this range/)).toBeVisible();
});

test("the range picker: Escape and Cancel keep the previous range; a pick before the start restarts", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  const from = range.getByLabel("Last seen from", { exact: true });
  const to = range.getByLabel("Last seen to", { exact: true });
  await from.fill("2026-11-25 08:00");
  await to.fill("2026-11-26 09:00");
  const button = range.getByRole("button", { name: "Choose range, Last seen" });
  const dialog = page.getByRole("dialog", { name: "Calendar, Last seen" });
  const cursor = dialog.locator('[role="gridcell"] button[tabindex="0"]');
  await button.click();
  // A second pick before the first becomes the new start, and the end is still to pick.
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await expect(cursor).toHaveAccessibleName(/^Wednesday, 18 November 2026/);
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText(
    "Start: Wednesday, 18 November 2026",
  );
  await expect(dialog.locator(".drp-span")).toHaveText(
    "2026-11-18 08:00 → pick the last day",
  );
  await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
  // Escape closes without applying and hands focus back.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
  await expect(from).toHaveValue("2026-11-25 08:00");
  await expect(to).toHaveValue("2026-11-26 09:00");
  // The draft is gone: the picker opens on the fields' range again. Cancel does the same.
  await button.click();
  await expect(cursor).toHaveAccessibleName(
    "Wednesday, 25 November 2026, start of the range",
  );
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(from).toHaveValue("2026-11-25 08:00");
  await expect(to).toHaveValue("2026-11-26 09:00");
  await expect(page).not.toHaveURL(/start=/);
  // A one-day range whose end time is not after its start is refused in the popover.
  await button.click();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await dialog.getByLabel("End time").fill("0");
  await dialog.getByLabel("End time").blur();
  await expect(
    dialog.getByText("The start must be before the end."),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
  await page.keyboard.press("Escape");
});

test("the range picker: Apply fills both fields and applies the range", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  await range
    .getByLabel("Last seen from", { exact: true })
    .fill(await localInput(page, -1));
  await range
    .getByLabel("Last seen to", { exact: true })
    .fill(await localInput(page, 1));
  await range.getByRole("button", { name: "Choose range, Last seen" }).click();
  await page
    .getByRole("dialog", { name: "Calendar, Last seen" })
    .getByRole("button", { name: "Apply" })
    .click();
  await expect(page).toHaveURL(/start=.*end=|end=.*start=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // Clear in the popover empties the draft; Apply then lifts the range.
  await range.getByRole("button", { name: "Choose range, Last seen" }).click();
  const dialog = page.getByRole("dialog", { name: "Calendar, Last seen" });
  await dialog.getByRole("button", { name: "Clear" }).click();
  await expect(dialog.locator(".drp-span")).toHaveText("Pick the first day");
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(page).not.toHaveURL(/start=|end=/);
  await expect(range.getByLabel("Last seen from", { exact: true })).toHaveValue(
    "",
  );
});

test("the range picker shows one month at phone width and two on a desktop", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  const button = range.getByRole("button", { name: "Choose range, Last seen" });
  const dialog = page.getByRole("dialog", { name: "Calendar, Last seen" });
  await page.setViewportSize({ width: 390, height: 800 });
  await button.click();
  await expect(dialog.locator(".drp-month")).toHaveCount(1);
  const box = await dialog.boundingBox();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
  // Widening the window while it is open brings the second month.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(dialog.locator(".drp-month")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("the range picker's time field: typed forms, an invalid entry, arrow steps", async ({
  page,
}) => {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  await range
    .getByLabel("Last seen from", { exact: true })
    .fill("2026-11-25 08:00");
  await range
    .getByLabel("Last seen to", { exact: true })
    .fill("2026-11-27 09:00");
  await range.getByRole("button", { name: "Choose range, Last seen" }).click();
  const dialog = page.getByRole("dialog", { name: "Calendar, Last seen" });
  const start = dialog.getByLabel("Start time");
  await start.fill("930");
  await start.blur();
  await expect(start).toHaveValue("09:30");
  await expect(start).not.toHaveAttribute("aria-invalid", "true");
  // Not a time: flagged, kept as typed, and the previous time stays in the summary.
  await start.fill("25:99");
  await start.blur();
  await expect(start).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.locator(".drp-span")).toHaveText(
    "2026-11-25 09:30 → 2026-11-27 09:00",
  );
  // Back to a valid entry clears the flag; Enter applies it without submitting the form.
  await start.fill("3pm");
  await start.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/start=/);
  await expect(range.getByLabel("Last seen from", { exact: true })).toHaveValue(
    "2026-11-25 15:00",
  );
  // Arrow keys: minutes with the caret after the colon, hours before it, Shift is 15 minutes.
  await range.getByRole("button", { name: "Choose range, Last seen" }).click();
  await start.focus();
  await start.press("End");
  await start.press("ArrowUp");
  await expect(start).toHaveValue("15:01");
  await start.press("Shift+ArrowDown");
  await expect(start).toHaveValue("14:46");
  await start.press("Home");
  await start.press("ArrowUp");
  await expect(start).toHaveValue("15:46");
  await page.keyboard.press("Escape");
});
