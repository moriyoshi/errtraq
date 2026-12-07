import { expect, type Locator, type Page, test } from "@playwright/test";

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

test("issues: a last-seen range narrows the list, goes in the URL, and All time clears it", async ({
  page,
}) => {
  await signIn(page);
  const preset = page.getByRole("combobox", { name: "Last seen", exact: true });
  const range = page.getByRole("form", { name: "Last seen" });
  const from = range.getByLabel("Last seen from", { exact: true });
  const to = range.getByLabel("Last seen to", { exact: true });
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // No Apply or Clear: Enter applies, and All time lifts the range.
  await expect(range.getByRole("button", { name: "Apply" })).toHaveCount(0);
  await expect(range.getByRole("button", { name: "Clear" })).toHaveCount(0);
  // Everything was seeded just now: a range starting tomorrow finds nothing.
  await from.fill(await localInput(page, 1));
  await from.press("Enter");
  await expect(page).toHaveURL(/start=/);
  await expect(preset).toHaveValue("custom");
  await expect(page.getByText(/last seen in this range/)).toBeVisible();
  // Yesterday to tomorrow holds the seeded issues; moving between the two fields applies
  // nothing, leaving the pair does.
  await from.fill(await localInput(page, -1));
  await to.click();
  await expect(page).not.toHaveURL(/end=/);
  await to.fill(await localInput(page, 1));
  await preset.focus();
  await expect(page).toHaveURL(/end=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // An empty range is refused in the form, before any request.
  await to.fill(await localInput(page, -2));
  await to.press("Enter");
  await expect(range.getByRole("alert")).toHaveText(
    "The start must be before the end.",
  );
  await preset.selectOption("all");
  await expect(page).not.toHaveURL(/start=|end=/);
  await expect(from).toHaveValue("");
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
});

test("events: a preset fills the fields, Custom turns them into a range, and the one in force is marked", async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole("tab", { name: "Events" }).click();
  await expect(page).toHaveURL(/\/events/);
  const rows = page.locator(".project-events-table time");
  await expect(rows.first()).toBeVisible();
  const preset = page.getByRole("combobox", {
    name: "Time range",
    exact: true,
  });
  const range = page.getByRole("form", { name: "Time range" });
  const from = range.getByLabel("Time range from", { exact: true });
  const to = range.getByLabel("Time range to", { exact: true });
  // Both are always there; with nothing applied the preset (All time) is the marked one.
  await expect(preset).toHaveValue("all");
  await expect(from).toBeVisible();
  await expect(range).not.toHaveClass(/active/);
  // A preset fills the fields with its span; Enter on them unchanged keeps the preset.
  await preset.selectOption("24h");
  await expect(page).toHaveURL(/range=24h/);
  // (the minute may turn between the pick and this check, so the form only)
  await expect(from).toHaveValue(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  await expect(to).toHaveValue(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  await from.press("Enter");
  await expect(page).toHaveURL(/range=24h/);
  await expect(preset).toHaveValue("24h");
  // Custom turns the span in the fields into an absolute range, which is then the marked one.
  await preset.selectOption("custom");
  await expect(page).toHaveURL(/start=.*end=|end=.*start=/);
  await expect(page).not.toHaveURL(/range=/);
  await expect(preset).toHaveValue("custom");
  await expect(range).toHaveClass(/active/);
  await expect(rows.first()).toBeVisible();
  // An edited bound applies on Enter.
  await to.fill("");
  await from.fill(await localInput(page, 1));
  await from.press("Enter");
  await expect(page).not.toHaveURL(/end=/);
  await expect(page.getByText(/No events/)).toBeVisible();
  // A preset in turn drops the absolute range.
  await preset.selectOption("7d");
  await expect(page).toHaveURL(/range=7d/);
  await expect(page).not.toHaveURL(/start=/);
  await expect(range).not.toHaveClass(/active/);
  // Custom from All time has no span to take: it waits in From for a date.
  await preset.selectOption("all");
  await expect(from).toHaveValue("");
  await preset.selectOption("custom");
  await expect(preset).toHaveValue("custom");
  await expect(from).toBeFocused();
  await expect(page).not.toHaveURL(/start=|range=/);
  await from.fill(await localInput(page, -1));
  await from.press("Enter");
  await expect(page).toHaveURL(/start=/);
  await expect(rows.first()).toBeVisible();
});

test("issues: a last-seen preset stays a preset in the URL", async ({
  page,
}) => {
  await signIn(page);
  const preset = page.getByRole("combobox", { name: "Last seen", exact: true });
  const range = page.getByRole("form", { name: "Last seen" });
  await expect(preset).toHaveValue("all");
  await preset.selectOption("24h");
  await expect(page).toHaveURL(/range=24h/);
  await expect(page).not.toHaveURL(/start=|end=/);
  await expect(preset).toHaveValue("24h");
  await expect(range.getByLabel("Last seen from", { exact: true })).toHaveValue(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
  );
  await preset.selectOption("all");
  await expect(page).not.toHaveURL(/range=/);
});

test("the range picker keeps its height from month to month", async ({
  page,
}) => {
  const dialog = await openRange(page);
  const height = async () => (await dialog.boundingBox())?.height ?? 0;
  const first = await height();
  // February 2027 has four rows' worth of its own days; the popover stays as tall.
  const next = dialog.getByRole("button", { name: "Next month" });
  for (let i = 0; i < 3; i++) {
    await next.click();
    expect(Math.abs((await height()) - first)).toBeLessThan(1);
  }
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
  expect(Math.abs((await height()) - first)).toBeLessThan(1);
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
  await field.press("Enter");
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
  await expect(dialog.locator(".mt-month:not([inert])")).toHaveCount(2);
  await expect(
    dialog.getByText("November 2026", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("December 2026", { exact: true }),
  ).toBeVisible();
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
  await expect(dialog.locator(".mt-month:not([inert])")).toHaveCount(1);
  const box = await dialog.boundingBox();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
  // Widening the window while it is open brings the second month.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(dialog.locator(".mt-month:not([inert])")).toHaveCount(2);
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

/** The titles of the months on show (the buffer months on each side are inert). */
const shownMonths = (dialog: Locator) =>
  dialog.locator(".mt-month:not([inert]) .mt-title");
const trackTransform = (dialog: Locator) =>
  dialog
    .locator(".mt-track")
    .evaluate((el) => (el as HTMLElement).style.transform);

async function openRange(page: Page) {
  await signIn(page);
  const range = page.getByRole("form", { name: "Last seen" });
  await range
    .getByLabel("Last seen from", { exact: true })
    .fill("2026-11-25 08:00");
  await range
    .getByLabel("Last seen to", { exact: true })
    .fill("2026-11-26 09:00");
  await range.getByRole("button", { name: "Choose range, Last seen" }).click();
  const dialog = page.getByRole("dialog", { name: "Calendar, Last seen" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("the month track: it slides, recentres, and keeps only the shown months and one buffer each side", async ({
  page,
}) => {
  const dialog = await openRange(page);
  // Two shown, one buffer on each side; the buffers are out of the accessibility tree.
  await expect(dialog.locator(".mt-month")).toHaveCount(4);
  await expect(shownMonths(dialog)).toHaveText([
    "November 2026",
    "December 2026",
  ]);
  await expect(
    dialog.locator('.mt-month[inert][aria-hidden="true"]'),
  ).toHaveCount(2);
  await expect(dialog.getByRole("grid")).toHaveCount(2);
  await dialog.getByRole("button", { name: "Next month" }).click();
  // The track is on its way (one month along) before it recentres.
  expect(await trackTransform(dialog)).toBe("translateX(-50%)");
  await expect(shownMonths(dialog)).toHaveText([
    "December 2026",
    "January 2027",
  ]);
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
  await expect(dialog.locator(".mt-month")).toHaveCount(4);
  await dialog.getByRole("button", { name: "Previous month" }).click();
  await expect(shownMonths(dialog)).toHaveText([
    "November 2026",
    "December 2026",
  ]);
  // A year jump switches at once.
  await dialog.locator('[role="gridcell"] button[tabindex="0"]').focus();
  await page.keyboard.press("Shift+PageDown");
  await expect(shownMonths(dialog)).toHaveText([
    "November 2027",
    "December 2027",
  ]);
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
});

test("the month track: two quick clicks on next land on the right month", async ({
  page,
}) => {
  const dialog = await openRange(page);
  const next = dialog.getByRole("button", { name: "Next month" });
  await next.click();
  await next.click({ delay: 0, noWaitAfter: true });
  await next.click({ delay: 0, noWaitAfter: true });
  await expect(shownMonths(dialog)).toHaveText(["February 2027", "March 2027"]);
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
  await expect(dialog.locator(".mt-month")).toHaveCount(4);
  await expect(dialog.getByRole("grid")).toHaveCount(2);
  // Back the other way, mid-slide.
  const prev = dialog.getByRole("button", { name: "Previous month" });
  await prev.click();
  await prev.click();
  await expect(shownMonths(dialog)).toHaveText([
    "December 2026",
    "January 2027",
  ]);
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
});

test("the month track: PageDown across a month keeps focus on the right day", async ({
  page,
}) => {
  const dialog = await openRange(page);
  const cursor = dialog.locator('[role="gridcell"] button[tabindex="0"]');
  await expect(cursor).toBeFocused();
  await page.keyboard.press("PageDown");
  await expect(cursor).toBeFocused();
  await expect(cursor).toHaveAccessibleName(/^Friday, 25 December 2026/);
  // January is the buffer month: the view slides to it with focus on its day.
  await page.keyboard.press("PageDown");
  await expect(cursor).toHaveAccessibleName(/^Monday, 25 January 2027/);
  await expect(cursor).toBeFocused();
  await expect(shownMonths(dialog)).toHaveText([
    "December 2026",
    "January 2027",
  ]);
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
  await expect(cursor).toBeFocused();
  // An arrow step over the month's edge does the same, and back again.
  await page.keyboard.press("PageDown");
  await page.keyboard.press("ArrowLeft");
  await expect(cursor).toBeFocused();
  await expect(cursor).toHaveAccessibleName(/^Wednesday, 24 February 2027/);
  await page.keyboard.press("PageUp");
  await expect(cursor).toHaveAccessibleName(/^Sunday, 24 January 2027/);
  await page.keyboard.press("PageUp");
  await expect(cursor).toHaveAccessibleName(/^Thursday, 24 December 2026/);
  await expect(cursor).toBeFocused();
});

test("the month track: with reduced motion the switch is immediate", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const dialog = await openRange(page);
  await dialog.getByRole("button", { name: "Next month" }).click();
  expect(await trackTransform(dialog)).toBe("translateX(0%)");
  await expect(shownMonths(dialog)).toHaveText([
    "December 2026",
    "January 2027",
  ]);
  await expect(dialog.locator(".mt-track")).toHaveCSS(
    "transition-duration",
    "0s",
  );
  await page.keyboard.press("PageDown");
  expect(await trackTransform(dialog)).toBe("translateX(0%)");
});

test("the month track: a horizontal swipe moves a month, a short or vertical one does not", async ({
  browser,
}) => {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 800 },
  });
  const page = await context.newPage();
  try {
    const dialog = await openRange(page);
    await expect(dialog.getByRole("grid")).toHaveCount(1);
    await expect(shownMonths(dialog)).toHaveText(["November 2026"]);
    const box = await dialog.locator(".mt-viewport").boundingBox();
    if (!box) throw new Error("no viewport");
    const y = box.y + box.height / 2;
    const cdp = await context.newCDPSession(page);
    const touch = async (from: number, to: number, dy = 0) => {
      const at = (x: number, k: number) => [{ x, y: y + dy * k, id: 1 }];
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: at(from, 0),
      });
      for (let k = 1; k <= 6; k++)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: at(from + ((to - from) * k) / 6, k / 6),
        });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    };
    const mid = box.x + box.width / 2;
    // A short drag snaps back.
    await touch(mid, mid - 20);
    await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
    await expect(shownMonths(dialog)).toHaveText(["November 2026"]);
    // A drag to the left past a quarter of the width goes to the next month.
    await touch(mid + 80, mid - 80);
    await expect(shownMonths(dialog)).toHaveText(["December 2026"]);
    await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
    // A drag to the right goes back; it must not pick the day under the finger.
    await touch(mid - 80, mid + 80);
    await expect(shownMonths(dialog)).toHaveText(["November 2026"]);
    await expect(dialog.locator(".drp-span")).toHaveText(
      "2026-11-25 08:00 → 2026-11-26 09:00",
    );
    // A vertical drag is left to the page.
    await touch(mid, mid + 10, 120);
    await expect(shownMonths(dialog)).toHaveText(["November 2026"]);
  } finally {
    await context.close();
  }
});

const dayButton = (dialog: Locator, date: string) =>
  dialog.locator(`.mt-month:not([inert]) button[data-date="${date}"]`);
async function centre(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("no box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("drag selection: a click still starts and ends, a drag within a month picks both days, either way round", async ({
  page,
}) => {
  const dialog = await openRange(page);
  const span = dialog.locator(".drp-span");
  // A plain click starts a range; the next click ends it.
  await dayButton(dialog, "2026-12-10").click();
  await expect(span).toHaveText("2026-12-10 08:00 → pick the last day");
  await dayButton(dialog, "2026-12-12").click();
  await expect(span).toHaveText("2026-12-10 08:00 → 2026-12-12 09:00");
  // Press, move, release: the span follows the pointer and the release sets the end.
  const from = await centre(dayButton(dialog, "2026-12-14"));
  const to = await centre(dayButton(dialog, "2026-12-18"));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await expect(span).toHaveText("2026-12-14 08:00 → 2026-12-18 09:00");
  await expect(dialog.locator(".drp-cell.band")).not.toHaveCount(0);
  await page.mouse.up();
  await expect(dialog.getByRole("status")).toHaveText(
    "End: Friday, 18 December 2026",
  );
  await expect(span).toHaveText("2026-12-14 08:00 → 2026-12-18 09:00");
  // Backwards, from a day that is not an end: the earlier day becomes the start.
  const later = await centre(dayButton(dialog, "2026-12-20"));
  const earlier = await centre(dayButton(dialog, "2026-12-16"));
  await page.mouse.move(later.x, later.y);
  await page.mouse.down();
  await page.mouse.move(earlier.x, earlier.y, { steps: 6 });
  await page.mouse.up();
  await expect(span).toHaveText("2026-12-16 08:00 → 2026-12-20 09:00");
  await expect(dialog.getByRole("status")).toHaveText(
    "Range: Wednesday, 16 December 2026 to Sunday, 20 December 2026",
  );
  // A press and release on one day is a click.
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 2, from.y + 1);
  await page.mouse.up();
  await expect(span).toHaveText("2026-12-14 08:00 → pick the last day");
});

test("drag selection: in a chosen range, the start or the end drags to another day", async ({
  page,
}) => {
  // The picker opens on the range already in the fields.
  const dialog = await openRange(page);
  const span = dialog.locator(".drp-span");
  const status = dialog.getByRole("status");
  const drag = async (fromDate: string, toDate: string) => {
    const from = await centre(dayButton(dialog, fromDate));
    const to = await centre(dayButton(dialog, toDate));
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
  };
  await expect(span).toHaveText("2026-11-25 08:00 → 2026-11-26 09:00");
  await expect(dayButton(dialog, "2026-11-25")).toHaveClass(/handle/);
  await expect(dayButton(dialog, "2026-11-26")).toHaveClass(/handle/);
  await expect(dayButton(dialog, "2026-11-27")).not.toHaveClass(/handle/);
  // The end moves; the start and both times stay.
  await drag("2026-11-26", "2026-12-03");
  await expect(status).toHaveText("Moving the end: Thursday, 26 November 2026");
  await expect(span).toHaveText("2026-11-25 08:00 → 2026-12-03 09:00");
  await page.mouse.up();
  await expect(span).toHaveText("2026-11-25 08:00 → 2026-12-03 09:00");
  await expect(status).toHaveText("End: Thursday, 3 December 2026");
  // The start moves.
  await drag("2026-11-25", "2026-11-20");
  await page.mouse.up();
  await expect(span).toHaveText("2026-11-20 08:00 → 2026-12-03 09:00");
  await expect(status).toHaveText("Start: Friday, 20 November 2026");
  // Dragged past the end, the start's day becomes the new end and the old end the start.
  await drag("2026-11-20", "2026-12-08");
  await page.mouse.up();
  await expect(span).toHaveText("2026-12-03 08:00 → 2026-12-08 09:00");
  await expect(status).toHaveText("End: Tuesday, 8 December 2026");
  // Dragged away and back to where it began, an end leaves the range as it was.
  await drag("2026-12-08", "2026-12-10");
  await expect(span).toHaveText("2026-12-03 08:00 → 2026-12-10 09:00");
  const back = await centre(dayButton(dialog, "2026-12-08"));
  await page.mouse.move(back.x, back.y, { steps: 4 });
  await page.mouse.up();
  await expect(span).toHaveText("2026-12-03 08:00 → 2026-12-08 09:00");
  // Escape during an end's drag restores the range.
  await drag("2026-12-03", "2026-11-30");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(span).toHaveText("2026-12-03 08:00 → 2026-12-08 09:00");
  // A click on an end still starts a new range.
  await dayButton(dialog, "2026-12-03").click();
  await expect(span).toHaveText("2026-12-03 08:00 → pick the last day");
  await dayButton(dialog, "2026-12-05").click();
  // Apply fills the fields with the dragged range.
  await drag("2026-12-05", "2026-12-07");
  await page.mouse.up();
  await dialog.getByRole("button", { name: "Apply" }).click();
  const range = page.getByRole("form", { name: "Last seen" });
  await expect(range.getByLabel("Last seen from", { exact: true })).toHaveValue(
    "2026-12-03 08:00",
  );
  await expect(range.getByLabel("Last seen to", { exact: true })).toHaveValue(
    "2026-12-07 09:00",
  );
});

test("drag selection: held at the edge it turns the month and keeps extending", async ({
  page,
}) => {
  const dialog = await openRange(page);
  const box = await dialog.locator(".mt-viewport").boundingBox();
  if (!box) throw new Error("no viewport");
  const from = await centre(dayButton(dialog, "2026-12-20"));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y, { steps: 3 });
  // Into the right-hand edge strip and held: after the dwell the track slides on.
  await page.mouse.move(box.x + box.width - 6, from.y, { steps: 6 });
  await expect(shownMonths(dialog)).toHaveText([
    "December 2026",
    "January 2027",
  ]);
  await expect.poll(() => trackTransform(dialog)).toBe("translateX(0%)");
  const to = await centre(dayButton(dialog, "2027-01-05"));
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await expect(dialog.locator(".drp-span")).toHaveText(
    "2026-12-20 08:00 → 2027-01-05 09:00",
  );
  // Held at the left edge it goes back.
  const back = await centre(dayButton(dialog, "2026-12-20"));
  await page.mouse.move(back.x, back.y);
  await page.mouse.down();
  await page.mouse.move(back.x - 10, back.y, { steps: 3 });
  await page.mouse.move(box.x + 6, back.y, { steps: 6 });
  await expect(shownMonths(dialog)).toHaveText([
    "November 2026",
    "December 2026",
  ]);
  await page.mouse.up();
});

test("drag selection: Escape cancels the drag and restores the draft", async ({
  page,
}) => {
  const dialog = await openRange(page);
  const span = dialog.locator(".drp-span");
  const from = await centre(dayButton(dialog, "2026-12-10"));
  const to = await centre(dayButton(dialog, "2026-12-15"));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await expect(span).toHaveText("2026-12-10 08:00 → 2026-12-15 09:00");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(span).toHaveText("2026-11-25 08:00 → 2026-11-26 09:00");
  await expect(dialog.getByRole("status")).toHaveText("Selection cancelled");
  // The release that follows picks nothing.
  await page.mouse.up();
  await expect(span).toHaveText("2026-11-25 08:00 → 2026-11-26 09:00");
});

test("drag selection: with reduced motion the edge turns the month at once", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const dialog = await openRange(page);
  const box = await dialog.locator(".mt-viewport").boundingBox();
  if (!box) throw new Error("no viewport");
  const from = await centre(dayButton(dialog, "2026-12-20"));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y, { steps: 3 });
  await page.mouse.move(box.x + box.width - 6, from.y, { steps: 4 });
  await expect(shownMonths(dialog)).toHaveText([
    "December 2026",
    "January 2027",
  ]);
  expect(await trackTransform(dialog)).toBe("translateX(0%)");
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

test("drag selection: on touch a long press starts the drag, a quick move still swipes", async ({
  browser,
}) => {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 800 },
  });
  const page = await context.newPage();
  try {
    const dialog = await openRange(page);
    const cdp = await context.newCDPSession(page);
    const send = (
      type: "touchStart" | "touchMove" | "touchEnd",
      p?: { x: number; y: number },
    ) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: p ? [{ x: p.x, y: p.y, id: 1 }] : [],
      });
    const from = await centre(dayButton(dialog, "2026-11-10"));
    const to = await centre(dayButton(dialog, "2026-11-14"));
    await send("touchStart", from);
    await page.waitForTimeout(550);
    for (let k = 1; k <= 5; k++)
      await send("touchMove", {
        x: from.x + ((to.x - from.x) * k) / 5,
        y: from.y + ((to.y - from.y) * k) / 5,
      });
    await send("touchEnd");
    await expect(dialog.locator(".drp-span")).toHaveText(
      "2026-11-10 08:00 → 2026-11-14 09:00",
    );
    await expect(shownMonths(dialog)).toHaveText(["November 2026"]);
    // Without the long press the same move is a swipe to the next month.
    const y = from.y;
    await send("touchStart", { x: 300, y });
    for (let k = 1; k <= 6; k++)
      await send("touchMove", { x: 300 - k * 30, y });
    await send("touchEnd");
    await expect(shownMonths(dialog)).toHaveText(["December 2026"]);
    await expect(dialog.locator(".drp-span")).toHaveText(
      "2026-11-10 08:00 → 2026-11-14 09:00",
    );
  } finally {
    await context.close();
  }
});
