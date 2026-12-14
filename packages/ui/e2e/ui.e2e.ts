import { expect, type Page, test } from "@playwright/test";
import { startUiHarness } from "./global-setup.ts";
import { seedBulk } from "./seed.mjs";

const base = () => process.env.ERRTRAQ_UI_URL ?? "";
const token = () => process.env.ERRTRAQ_TOKEN ?? "";
const issuesUrl = /\/default\/default\/issues(\?.*)?$/;

// Bulk events must not change the shared server's issues or project-wide statistics. Start a
// separate instance for this test and restore the worker's environment even if the test fails.
const it = test.extend<{ isolatedBulk: undefined }>({
  isolatedBulk: [
    async ({ page: _page }, use, testInfo) => {
      // The emulator lane supplies its own deployed server and has no global setup. Keep the
      // virtualization check on that server; its runner owns the deployment's lifecycle.
      if (!testInfo.config.globalSetup) {
        await use(undefined);
        return;
      }
      const before = Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          key.startsWith("ERRTRAQ_"),
        ),
      );
      let teardown: (() => Promise<void>) | undefined;
      try {
        teardown = await startUiHarness("plain");
        await use(undefined);
      } finally {
        try {
          await teardown?.();
        } finally {
          for (const key of Object.keys(process.env)) {
            if (key.startsWith("ERRTRAQ_") && !(key in before))
              delete process.env[key];
          }
          Object.assign(process.env, before);
        }
      }
    },
    { timeout: 120_000 },
  ],
});

async function login(page: Page) {
  await page.goto(`${base()}/`);
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("JWT").fill(token());
  await page.getByRole("button", { name: "Sign in" }).click();
}

test.beforeEach(async ({ page }) => {
  // The production CSP is active in preview: any violation fails the test.
  page.on("console", (message) => {
    expect(message.text()).not.toMatch(/Content Security Policy/i);
  });
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("rejects a bad JWT and accepts the local one", async ({ page }) => {
  await page.goto(`${base()}/login`);
  // The mascot greets the sign-in, loaded as an image under the production CSP.
  const mascot = page.getByRole("img", { name: /Errtraq mascot/ });
  await expect(mascot).toBeVisible();
  expect(
    await mascot.evaluate((img) => (img as HTMLImageElement).naturalWidth),
  ).toBeGreaterThan(0);
  // No timestamps before sign-in, so no timestamp controls; the theme switch stays.
  await expect(page.getByLabel("Time zone")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Relative" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dark theme" })).toBeVisible();
  await page.getByLabel("JWT").fill("not-a-jwt");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toContainText("not accepted");
  await page.getByLabel("JWT").fill(token());
  await page.getByRole("button", { name: "Sign in" }).click();
  // One organization and one project: both are selected automatically.
  await expect(page).toHaveURL(issuesUrl);
  await expect(page.getByLabel("Time zone")).toBeVisible();
  // The product name is capitalized in the page title; the header shows the wordmark, named by
  // its <title>.
  await expect(page).toHaveTitle("Errtraq");
  await expect(page.locator(".topbar .brand svg.wordmark")).toBeVisible();
  await expect(
    page.locator(".topbar").getByRole("link", { name: "Errtraq" }),
  ).toBeVisible();
});

test("lists issues, filters by status and sorts via the URL", async ({
  page,
}) => {
  await login(page);
  await expect(page).toHaveURL(issuesUrl);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /inventory out of range/ }),
  ).toBeVisible();
  const rows = page.locator(".issue-row");
  await expect(rows).toHaveCount(2);
  // The checkout issue has three events and is the more frequent one.
  await page.getByLabel("Sort").selectOption("freq");
  await expect(page).toHaveURL(/sort=freq/);
  await expect(rows.first()).toContainText("checkout failed");
  await expect(rows.first().locator(".num")).toHaveText("3");
  await page.getByRole("tab", { name: "resolved", exact: true }).click();
  await expect(page).toHaveURL(/status=resolved/);
  await expect(page.getByText("No resolved issues.")).toBeVisible();
});

test("draws a sparkline per issue row from the 24h statistics", async ({
  page,
}) => {
  await login(page);
  const row = page.locator(".issue-row", { hasText: "checkout failed" });
  const spark = row.getByTestId("sparkline");
  await expect(spark).toBeVisible();
  // The text alternative and the printed total carry the numbers, not colour.
  await expect(spark.getByRole("img")).toHaveAttribute(
    "aria-label",
    /3 events in the last 24 hours/,
  );
  await expect(spark.locator(".spark-total")).toHaveText("3 / 24 hours");
  await expect(spark.locator("polyline")).toHaveAttribute("points", /\d/);
  await expect(
    page
      .locator(".issue-row", { hasText: "inventory out of range" })
      .getByTestId("sparkline")
      .locator(".spark-total"),
  ).toHaveText("1 / 24 hours");
});

test("shows the trend chart in the Events panel and the Facets panel beside it", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("link", { name: /checkout failed/ }).click();
  // One Events panel: the trend chart, the filters and the list, driven by one period.
  const events = page.getByRole("region", { name: "Events" });
  const chart = events.getByTestId("bar-chart");
  await expect(chart).toBeVisible();
  // The axis labels are ISO 8601: a date, or (where the browser's zone is not UTC) the start of
  // the UTC day with the local offset.
  const bucket = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(Z|[+-]\d{2}:\d{2}))?$/;
  await expect(chart.locator("text.bar-label")).toHaveText([bucket, bucket]);
  await expect(events.locator(".events-table")).toBeVisible();
  await expect(page.getByRole("region", { name: "Trends" })).toHaveCount(0);
  // A breadcrumb's separator sits inside the link but is an inline block, so the link's hover
  // underline does not reach it.
  const crumb = page.locator(".crumbs a").nth(1);
  await crumb.hover();
  expect(
    await crumb.evaluate((el) => getComputedStyle(el, "::before").display),
  ).toBe("inline-block");
  // Chart marks use their own colour, not the link colour.
  const linkColour = await page
    .locator(".crumbs a")
    .first()
    .evaluate((el) => getComputedStyle(el).color);
  const barColour = await chart
    .locator("rect.bar:not(.bar-empty)")
    .last()
    .evaluate((el) => getComputedStyle(el).fill);
  const facetColour = await page
    .locator(".tag-bar span")
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(barColour).not.toBe(linkColour);
  expect(facetColour).toBe(barColour);
  // "All time" shows the 30 days the counters keep.
  await expect(chart.locator("rect.bar")).toHaveCount(30);
  await expect(chart.getByRole("img")).toHaveAttribute(
    "aria-label",
    /Last 30 days: 3 events/,
  );
  const period = events.getByRole("combobox", { name: "Period", exact: true });
  // The absolute range is always there beside the preset.
  await expect(events.getByLabel("Period from", { exact: true })).toBeVisible();
  // The filters sit above the chart, and drive it as well as the list.
  expect((await period.boundingBox())?.y ?? 1e9).toBeLessThan(
    (await chart.boundingBox())?.y ?? -1,
  );
  await period.selectOption("24h");
  await expect(chart.locator("rect.bar")).toHaveCount(24);
  await expect(chart.getByRole("img")).toHaveAttribute(
    "aria-label",
    /Last 24 hours: 3 events/,
  );
  await period.selectOption("7d");
  await expect(chart.locator("rect.bar")).toHaveCount(7);
  await period.selectOption("all");
  await expect(chart.locator("rect.bar")).toHaveCount(30);
  // A filter that no event matches empties the chart; it counts matching events only.
  await events.getByLabel("Filter key").selectOption("environment");
  await events.getByLabel("Filter value").fill("nowhere");
  await events.getByRole("button", { name: "Add filter" }).click();
  await expect(chart.getByRole("img")).toHaveAttribute(
    "aria-label",
    /Last 30 days, matching the filters: 0 events/,
  );
  await expect(events.locator(".trend-note")).toHaveText(
    "Matching events only.",
  );
  await events.getByRole("button", { name: "Clear" }).click();
  await expect(chart.getByRole("img")).toHaveAttribute(
    "aria-label",
    /Last 30 days: 3 events/,
  );
  const tags = page.getByTestId("tags-panel");
  await expect(page.getByRole("region", { name: "Facets" })).toBeVisible();
  await expect(tags.getByRole("heading", { name: "Facets" })).toBeVisible();
  await expect(tags).toBeVisible();
  await expect(tags).toContainText("Environment");
  await expect(tags).toContainText("e2e");
  await expect(tags).toContainText("ui-e2e@1.0.0");
  await expect(tags).toContainText("Level");
  await expect(tags).toContainText("Browser");
  await expect(tags).toContainText("Firefox");
  // Never personal data: the seed sets no user tags and none may appear.
  await expect(tags).not.toContainText(/user/i);
  // Only the values are buttons: the tag name is plain text and nothing links to a values page.
  await expect(tags.getByRole("button", { name: "Environment" })).toHaveCount(
    0,
  );
  await expect(tags.getByRole("link")).toHaveCount(0);
  await expect(
    tags.getByRole("button", { name: "e2e", exact: true }).first(),
  ).toBeVisible();
  await expect(tags).toContainText(/Environment\s*3 events, 1 values/);
});

test("issue header layout and a modal that rises from below the viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.getByRole("link", { name: /checkout failed/ }).click();
  const title = page.getByRole("heading", { level: 1 });
  await expect(title).toBeVisible();
  const box = async (l: ReturnType<typeof page.locator>) =>
    (await l.boundingBox()) ?? { x: -1, y: -1, width: 0, height: 0 };
  // The level label sits left of the title, on its row.
  const level = page.locator(".issue-title-row .level");
  expect((await box(level)).x).toBeLessThan((await box(title)).x);
  expect(Math.abs((await box(level)).y - (await box(title)).y)).toBeLessThan(
    20,
  );
  // On a wide viewport the status sits right of the title, on its row, and the actions under
  // it, right of the culprit, on the culprit's row; both right-aligned.
  const facts = page.locator(".issue-head-main > .issue-facts");
  const status = facts.locator(".status");
  const actions = facts.locator(".actions");
  const culprit = page.locator(".issue-head-title > p");
  const right = (b: { x: number; width: number }) => b.x + b.width;
  const middle = (b: { y: number; height: number }) => b.y + b.height / 2;
  expect((await box(status)).x).toBeGreaterThan(right(await box(title)));
  expect(
    Math.abs(middle(await box(status)) - middle(await box(title))),
  ).toBeLessThan(20);
  expect(
    Math.abs(middle(await box(actions)) - middle(await box(culprit))),
  ).toBeLessThan(20);
  expect(
    Math.abs(right(await box(status)) - right(await box(actions))),
  ).toBeLessThan(2);
  // The issue's totals sit in the Events pane title, not in the header.
  const events = page.getByRole("region", { name: "Events" });
  await expect(events.locator(".panel-head")).toContainText(/3 events · first/);
  await expect(page.locator(".issue-head")).not.toContainText(/\d+ events/);
  // Narrow: the status and actions drop below the title.
  await page.setViewportSize({ width: 700, height: 800 });
  expect((await box(facts)).y).toBeGreaterThan((await box(title)).y);
  await page.setViewportSize({ width: 1280, height: 800 });
  // The modal's bottom edge runs past the viewport; its top stays in view.
  await events
    .locator(".events-table tbody tr")
    .first()
    .locator("td")
    .nth(1)
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(300); // the rise animation
  const d = await box(dialog);
  expect(d.y).toBeGreaterThan(0);
  expect(d.y + d.height).toBeGreaterThan(800);
  // Only the visible part scrolls: the scroll area (and its scrollbar) ends at the viewport edge.
  const body = await box(dialog.locator(".event-modal-body"));
  expect(Math.abs(body.y + body.height - 800)).toBeLessThanOrEqual(1);
  // Two lanes when the view is wide: the exception left, the rest right; the breadcrumbs below
  // both, across the full width.
  const main = dialog.locator(".event-lane-main");
  const side = dialog.locator(".event-lane-side");
  await expect(main.locator(".exception")).toBeVisible();
  await expect(side.getByRole("heading", { name: "Tags" })).toBeVisible();
  const crumbs = dialog
    .locator(".panel")
    .filter({ has: page.getByRole("heading", { name: /Breadcrumbs/ }) });
  await expect(main.locator(".panel", { hasText: "Breadcrumbs" })).toHaveCount(
    0,
  );
  await expect(side.locator(".panel", { hasText: "Breadcrumbs" })).toHaveCount(
    0,
  );
  const lanes = await box(dialog.locator(".event-lanes"));
  const wide = await box(crumbs);
  expect(Math.abs(wide.x - lanes.x)).toBeLessThan(2);
  expect(Math.abs(wide.width - lanes.width)).toBeLessThan(2);
  expect(wide.y).toBeGreaterThanOrEqual(lanes.y + lanes.height - 1);
  expect((await box(side)).x).toBeGreaterThan(
    (await box(main)).x + (await box(main)).width,
  );
  expect(Math.abs((await box(side)).y - (await box(main)).y)).toBeLessThan(2);
  // Narrow: one lane, the exception first.
  await page.setViewportSize({ width: 800, height: 800 });
  await expect
    .poll(async () => (await box(side)).y > (await box(main)).y)
    .toBe(true);
  expect(Math.abs((await box(side)).x - (await box(main)).x)).toBeLessThan(2);
});

test("shows the stack trace and navigates between events", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: /checkout failed/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "checkout failed",
  );
  // The details show in a modal, once an event is chosen: the latest is the first row.
  const rows = page.locator(".events-table tbody tr");
  await expect(rows).toHaveCount(3);
  await rows.first().locator("td").nth(1).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".exc-type").first()).toHaveText("TypeError");
  await expect(dialog.locator(".frame.in-app").first()).toContainText(
    "checkoutFailure",
  );
  await expect(dialog.locator(".code li.current").first()).toContainText(
    "checkout failed",
  );
  // The context lines are highlighted once their grammar loads.
  await expect(dialog.locator(".code .hljs-keyword").first()).toBeVisible();
  // Showing all frames keeps the dialog modal: re-rendering the frames must not detach it
  // (a detached <dialog> leaves the top layer and drops below the page).
  await dialog.getByText("Show all frames").click();
  await expect(dialog.locator(".frames-toggle input")).toBeChecked();
  await page.waitForTimeout(300);
  expect(await dialog.evaluate((d) => d.matches(":modal"))).toBe(true);
  await dialog.getByText("Show all frames").click();
  await expect(
    dialog.getByRole("heading", { name: /Breadcrumbs/ }),
  ).toBeVisible();
  const latestId = await dialog.locator(".meta .mono").first().textContent();
  // Latest event: no newer one. The buttons are icons, named by their labels.
  const disabled = dialog.locator(".event-nav .btn.disabled");
  await expect(disabled).toHaveCount(2);
  expect(
    await disabled.evaluateAll((els) =>
      els.map((el) => el.getAttribute("aria-label")),
    ),
  ).toEqual(["Newer", "Latest"]);
  await expect(dialog.locator(".event-nav svg.icon")).toHaveCount(4);
  await expect(dialog.locator(".event-nav")).toHaveText("");
  await dialog.getByRole("link", { name: "Older" }).click();
  await expect(page).toHaveURL(/[?&]event=[0-9a-f]{32}/);
  await expect(dialog.locator(".meta .mono").first()).not.toHaveText(
    latestId ?? "",
  );
  await dialog.getByRole("link", { name: "Oldest" }).click();
  await expect(dialog.getByRole("link", { name: "Older" })).toHaveCount(0);
  await dialog.getByRole("link", { name: "Latest" }).click();
  await expect(dialog.locator(".meta .mono").first()).toHaveText(
    latestId ?? "",
  );
  await expect(rows.first()).toHaveAttribute("aria-current", "true");
  // The issue's events are the list on the same page; its event id link opens a modal too.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await rows.last().locator("a").click();
  await expect(page).toHaveURL(/[?&]event=[0-9a-f]{32}$/);
  await expect(rows.last()).toHaveAttribute("aria-current", "true");
  await expect(dialog.locator(".exception")).toBeVisible();
});

test("the issue page lists its events in a scrolling list, and a chosen event opens in a modal", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await login(page);
  await page.getByRole("link", { name: /checkout failed/ }).click();
  const events = page.getByRole("region", { name: "Events" });
  await expect(events.locator(".events-table")).toBeVisible();
  // No event is chosen yet, so there are no details.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("tablist", { name: "Issue sections" }),
  ).toHaveCount(0);
  // The list scrolls on its own, within a bounded height.
  const scroller = events.locator(".events-scroller");
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowY)).toBe(
    "auto",
  );
  // The Events panel is as tall as the Facets panel beside it; the list takes the spare height.
  const height = async (l: typeof events) =>
    Math.round((await l.boundingBox())?.height ?? -1);
  expect(await height(events)).toBe(
    await height(page.getByRole("region", { name: "Facets" })),
  );
  expect(await height(scroller)).toBeGreaterThan(200);
  // The boxed table insets its first column rather than touching the border.
  expect(
    await scroller
      .locator("td")
      .first()
      .evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingLeft)),
  ).toBeGreaterThan(0);
  // Choosing a row anywhere opens that event and leaves the page where it was.
  const rows = events.locator(".events-table tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(events.locator("[aria-current]")).toHaveCount(0);
  // Playwright scrolls a target into view before clicking, so bring the row in first, centred
  // so the page is scrolled (a jump back to the top would show).
  await rows.nth(1).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  const chosen = (await rows.nth(1).locator("a").textContent()) ?? "";
  await rows.nth(1).locator("td").nth(1).click();
  const details = page.getByRole("dialog");
  await expect(page).toHaveURL(/[?&]event=[0-9a-f]{32}$/);
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(details.locator(".meta .mono").first()).toContainText(chosen);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  // Older / Newer keep the page in place too.
  await details.getByRole("link", { name: "Older" }).click();
  await expect(rows.nth(2)).toHaveAttribute("aria-current", "true");
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  // The former Events tab URL lands on the events pane of the same page, without a modal.
  const issueUrl = page.url().split(/[?#]/)[0];
  await page.goto(`${issueUrl}/events`);
  await expect(page).toHaveURL(`${issueUrl}#events`);
  await expect(events.locator(".events-table")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("an event opens in a large modal that pages, closes and follows the URL", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await login(page);
  await page.getByRole("link", { name: /checkout failed/ }).click();
  const events = page.getByRole("region", { name: "Events" });
  const rows = events.locator(".events-table tbody tr");
  await expect(rows).toHaveCount(3);
  const dialog = page.getByRole("dialog");
  // Nothing pops up until an event is chosen.
  await expect(dialog).toHaveCount(0);
  const issueUrl = page.url().split(/[?#]/)[0];

  // A row click opens that event, and the URL says so.
  await rows.nth(1).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const scrolled = await page.evaluate(() => window.scrollY);
  await rows.nth(1).locator("td").nth(1).click();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/[?&]event=[0-9a-f]{32}$/);
  const middle = new URL(page.url()).searchParams.get("event") ?? "";
  await expect(dialog.locator(".meta .mono").first()).toHaveText(middle);
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
  const box = (await dialog.boundingBox()) ?? { width: 0, height: 0 };
  expect(box.width).toBeGreaterThan(1100);
  expect(box.height).toBeGreaterThan(500);
  // The page behind does not scroll while it is open.
  expect(
    await page.evaluate(
      () => getComputedStyle(document.documentElement).overflow,
    ),
  ).toBe("hidden");

  // Older and Newer page inside the open dialog, and the highlighted row follows.
  await dialog.getByRole("link", { name: "Older" }).click();
  await expect(rows.nth(2)).toHaveAttribute("aria-current", "true");
  await expect(dialog).toBeVisible();
  expect(new URL(page.url()).searchParams.get("event")).not.toBe(middle);
  await dialog.getByRole("link", { name: "Newer" }).click();
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(dialog.locator(".meta .mono").first()).toHaveText(middle);

  // Esc closes it: the URL loses the event, the page stays, and the row has the focus.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has("event")).toBe(false);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  await expect(rows.nth(1)).toBeFocused();

  // The close button and a click on the backdrop close it too.
  await rows.nth(1).locator("td").nth(1).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]event=/);
  await rows.nth(1).locator("td").nth(1).click();
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(dialog).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]event=/);

  // Closing keeps the filters in the URL.
  await page.goto(`${issueUrl}?event=${middle}&range=24h`);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("range")).toBe("24h");
  expect(new URL(page.url()).searchParams.has("event")).toBe(false);

  // A deep link opens it on load, and Back closes it.
  await page.goto(`${issueUrl}?event=${middle}`);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".meta .mono").first()).toHaveText(middle);
  await page.goto(issueUrl);
  await expect(dialog).toHaveCount(0);
  await rows.first().locator("td").nth(1).click();
  await expect(dialog).toBeVisible();
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(issueUrl);
});

test("filters the issue's events by environment, with removable chips and a period kept in the URL", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await login(page);
  await page.getByRole("link", { name: /checkout failed/ }).click();
  const events = page.getByRole("region", { name: "Events" });
  const rows = events.locator(".issue-events-table tbody tr");
  await expect(rows).toHaveCount(3);
  // The issue's events share its message, so the list shows every tag instead: the environment
  // and release first, then the event's own tags, each with its key in the tooltip.
  await expect(events.locator(".issue-events-table thead th")).toHaveText([
    "Event",
    "Received",
    "Tags",
  ]);
  const tagPills = rows.first().locator(".event-tag");
  await expect(tagPills.nth(0)).toHaveText("e2e");
  await expect(tagPills.nth(1)).toHaveText("ui-e2e@1.0.0");
  expect(await tagPills.count()).toBeGreaterThan(2);
  await expect(tagPills.nth(2)).not.toHaveAttribute(
    "title",
    /^(Environment|Release)$/,
  );
  // The Tags column fits every pill whole; the list scrolls sideways instead of cutting them off.
  await expect
    .poll(() =>
      events
        .locator(
          ".issue-events-table .event-tags, .issue-events-table .event-tag",
        )
        .evaluateAll(
          (all) => all.filter((e) => e.scrollWidth > e.clientWidth).length,
        ),
    )
    .toBe(0);
  await rows.nth(1).locator("td").nth(1).click();
  await expect(page).toHaveURL(/[?&]event=[0-9a-f]{32}$/);
  // The modal blocks the page behind it; closing it drops the event, and the filters stay.
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]event=/);
  const key = events.getByLabel("Filter key");
  const value = events.getByLabel("Filter value");
  const add = events.getByRole("button", { name: "Add filter" });
  await key.selectOption("environment");
  await value.fill("e2e");
  await add.click();
  const chip = events
    .getByRole("listitem")
    .filter({ hasText: "environment:e2e" });
  await expect(chip).toBeVisible();
  await expect(page).toHaveURL(/[?&]q=environment%3Ae2e/);
  await expect(rows).toHaveCount(3);
  // A value no event has narrows the list to nothing, and says so once the search ends.
  await value.fill("production");
  await key.selectOption("environment");
  await add.click();
  await expect(events.getByText("No matching events.")).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(chip).toHaveCount(0);
  // Adding the same key again replaces its chip; a chip can be removed on its own.
  await key.selectOption("environment");
  await value.fill("e2e");
  await add.click();
  await expect(rows).toHaveCount(3);
  // The filter pins the environment and every row shares it: its pill collapses to an ellipsis,
  // with the value kept for the tooltip and screen readers. The release is not filtered.
  const pills = rows.first().locator(".event-tag");
  await expect(pills.first()).toHaveClass(/collapsed/);
  await expect(pills.first()).toHaveText("…e2e");
  await expect(pills.first()).toHaveAttribute(
    "title",
    "Environment: e2e (the same on every event listed)",
  );
  await expect(pills.nth(1)).not.toHaveClass(/collapsed/);
  await expect(pills.nth(1)).toHaveText("ui-e2e@1.0.0");
  const remove = events.getByRole("button", {
    name: "Remove filter environment:e2e",
  });
  // The filter bar's compact button padding must not squeeze the cross (it once shrank to 6px).
  const cross = await remove
    .locator(".icon")
    .evaluate((el) => el.getBoundingClientRect());
  expect(Math.round(cross.width)).toBe(Math.round(cross.height));
  expect(cross.width).toBeGreaterThanOrEqual(14);
  await remove.click();
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(rows).toHaveCount(3);
  await key.selectOption("release");
  await value.fill("nope");
  await add.click();
  await expect(rows).toHaveCount(0);
  await events.getByRole("button", { name: "Clear" }).click();
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(rows).toHaveCount(3);
  // A leading `!` in the value excludes what matches.
  await key.selectOption("environment");
  await value.fill("!e2e");
  await add.click();
  await expect(
    events.getByRole("listitem").filter({ hasText: "!environment:e2e" }),
  ).toBeVisible();
  await expect(rows).toHaveCount(0);
  await events.getByRole("button", { name: "Clear" }).click();
  await expect(rows).toHaveCount(3);
  // A value the server would refuse (an unclosed list; `a*` is a valid wildcard now) is caught
  // before the request.
  await key.selectOption("release");
  await value.fill("[a,");
  await add.click();
  await expect(events.getByRole("alert")).toContainText("cannot be used");
  // The period is kept in the URL and survives a reload.
  await events
    .getByRole("combobox", { name: "Period", exact: true })
    .selectOption("24h");
  await expect(page).toHaveURL(/[?&]range=24h/);
  await expect(rows).toHaveCount(3);
  await page.reload();
  await expect(
    events.getByRole("combobox", { name: "Period", exact: true }),
  ).toHaveValue("24h");
  await expect(rows).toHaveCount(3);
  // Clicking a value in the Facets panel adds it as a filter, and the panel shows it.
  const facets = page.getByTestId("tags-panel");
  const facet = facets
    .getByRole("button", { name: "e2e", exact: true })
    .first();
  await expect(facet).toHaveAttribute("aria-pressed", "false");
  await facet.click();
  await expect(page).toHaveURL(/[?&]q=/);
  await expect(
    events.getByRole("list", { name: "Active filters" }),
  ).toBeVisible();
  await expect(facet).toHaveAttribute("aria-pressed", "true");
  const status = facets.getByRole("button", {
    name: /1 filter on the events list/,
  });
  await expect(status).toBeVisible();
  // The status line brings the (often off-screen) events list into view.
  await page.evaluate(() => window.scrollTo(0, 0));
  await status.click();
  await expect(
    events.getByRole("list", { name: "Active filters" }),
  ).toBeInViewport();
  // Clicking the pressed value again drops the filter.
  await facet.click();
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(facet).toHaveAttribute("aria-pressed", "false");
  await expect(status).toHaveCount(0);
  // A chip removed below un-presses the facet too.
  await facet.click();
  await expect(facet).toHaveAttribute("aria-pressed", "true");
  await events
    .getByRole("list", { name: "Active filters" })
    .getByRole("button")
    .first()
    .click();
  await expect(facet).toHaveAttribute("aria-pressed", "false");
});

test("lists the project's events newest first and links into the issue", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("tab", { name: "Events" }).click();
  await expect(page).toHaveURL(/\/default\/default\/events$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Events");
  const rows = page.locator(".project-events-table tbody tr");
  // Three checkout events and one inventory event, all in the one project.
  await expect(rows).toHaveCount(4);
  await expect(rows.first().locator(".level")).toHaveText("error");
  // The environment and release are tags after the title, not columns of their own.
  await expect(page.locator(".project-events-table thead th")).toHaveText([
    "Received",
    "Event",
    "Level",
    "Issue",
  ]);
  await expect(rows.first().locator(".event-tag")).toHaveText([
    "e2e",
    "ui-e2e@1.0.0",
  ]);
  await expect(
    page.locator(".project-events-table tbody", { hasText: "inventory" }),
  ).toBeVisible();
  // The event id deep-links to that event in its issue.
  await rows.first().locator("td.mono a").click();
  await expect(page).toHaveURL(/\/issues\/[^/?]+\?event=[0-9a-f]{32}/);
  await expect(page.locator(".exception")).toBeVisible();
});

test("narrows the project's events with the time range, kept in the URL", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("tab", { name: "Events" }).click();
  const rows = page.locator(".project-events-table tbody tr");
  await expect(rows).toHaveCount(4);
  const request = page.waitForRequest(
    (r) =>
      /\/projects\/default\/default\/events\//.test(r.url()) &&
      new URL(r.url()).searchParams.get("statsPeriod") === "24h",
  );
  await page
    .getByRole("combobox", { name: "Time range", exact: true })
    .selectOption("24h");
  await request;
  await expect(page).toHaveURL(/\/default\/default\/events\?range=24h$/);
  // The seeded events were just received, so they all fall within 24 hours.
  await expect(rows).toHaveCount(4);
  await page.reload();
  await expect(
    page.getByRole("combobox", { name: "Time range", exact: true }),
  ).toHaveValue("24h");
  await page
    .getByRole("combobox", { name: "Time range", exact: true })
    .selectOption("all");
  await expect(page).toHaveURL(/\/default\/default\/events$/);
  await expect(rows).toHaveCount(4);
});

test("resolves and unresolves an issue", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: /inventory out of range/ }).click();
  for (const [button, status] of [
    ["Resolve", "resolved"],
    ["Unresolve", "unresolved"],
  ] as const) {
    // The visible status updates optimistically, before the PUT has completed. Reloading at that
    // point can cancel the write, so wait for its successful response and validate its body first.
    const saved = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.method() === "PUT" &&
        /\/api\/0\/issues\/[^/]+\/?$/.test(new URL(response.url()).pathname) &&
        request.postDataJSON()?.status === status
      );
    });
    await page.getByRole("button", { name: button }).click();
    await expect(page.locator(".issue-facts .status")).toHaveText(status);
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ status });
    await page.reload();
    await expect(page.locator(".issue-facts .status")).toHaveText(status);
  }
  await test.step("failed writes roll back the optimistic status", async () => {
    const match = /\/api\/0\/issues\/[^/]+\/?$/;
    const fail = async (route: import("@playwright/test").Route) => {
      if (route.request().method() === "PUT")
        await route.fulfill({ status: 500, json: { detail: "save failed" } });
      else await route.continue();
    };
    await page.route(match, fail);
    await page.getByRole("button", { name: "Resolve" }).click();
    await expect(page.getByRole("alert")).toContainText("save failed");
    await expect(page.locator(".issue-facts .status")).toHaveText("unresolved");
    await page.unroute(match, fail);
  });
  await test.step("a pending write survives reload", async () => {
    let release!: () => void;
    let started!: () => void;
    let allowRead!: () => void;
    let reloading = false;
    let issueUrl = "";
    const token = await page.evaluate(() =>
      sessionStorage.getItem("errtraq.token"),
    );
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const received = new Promise<void>((resolve) => {
      started = resolve;
    });
    const savedOnServer = new Promise<void>((resolve) => {
      allowRead = resolve;
    });
    const match = /\/api\/0\/issues\/[^/]+\/?$/;
    const delay = async (route: import("@playwright/test").Route) => {
      if (route.request().method() === "PUT") {
        issueUrl = route.request().url();
        started();
        await held;
      }
      if (route.request().method() === "GET" && reloading) await savedOnServer;
      await route.continue().catch(() => {});
    };
    await page.route(match, delay);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Resolve" }).click();
    await received;
    await expect(page.locator(".issue-facts .status")).toHaveText("resolved");
    expect(
      await page.evaluate(() => {
        const event = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      }),
    ).toBe(true);
    const navigated = page.waitForEvent(
      "framenavigated",
      (frame) => frame === page.mainFrame(),
    );
    reloading = true;
    const reload = page.reload();
    await navigated;
    release();
    // The new document's first read must not race the old document's still-in-flight PUT.
    // Poll independently of the page's response events, which navigation can discard.
    await expect
      .poll(async () => {
        const response = await page.request.get(issueUrl, {
          headers: { authorization: `Bearer ${token}` },
        });
        return response.ok() ? (await response.json()).status : undefined;
      })
      .toBe("resolved");
    allowRead();
    await reload;
    await expect(page.locator(".issue-facts .status")).toHaveText("resolved");
    await page.unroute(match, delay);
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        match.test(new URL(response.url()).pathname),
    );
    await page.getByRole("button", { name: "Unresolve" }).click();
    expect((await saved).status()).toBe(200);
  });
});

test("a 401 returns to the login page and logout clears the session", async ({
  page,
}) => {
  await login(page);
  await expect(page).toHaveURL(issuesUrl);
  await page.evaluate(() => sessionStorage.setItem("errtraq.token", "revoked"));
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  expect(
    await page.evaluate(() => sessionStorage.getItem("errtraq.token")),
  ).toBeNull();
  await login(page);
  const who = page.locator(".identity");
  await expect(who).toContainText("errtraq-dev-cli");
  await expect(who.locator(".identity-kind")).toHaveText("Errtraq");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(
    await page.evaluate(() => sessionStorage.getItem("errtraq.token")),
  ).toBeNull();
});

test("signs in through the identity provider and lists issues", async ({
  page,
}) => {
  const sso = process.env.ERRTRAQ_SSO_UI_URL ?? "";
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/0/"))
      requests.push(r.headers().authorization ?? "");
  });
  await page.goto(`${sso}/`);
  await expect(page).toHaveURL(/\/login$/);
  // The JWT form stays below the single sign-on button.
  await expect(page.getByLabel("JWT")).toBeVisible();
  await page
    .getByRole("button", { name: "Sign in with single sign-on" })
    .click();
  // The provider redirects straight back; the code and state are gone from the address bar.
  await expect(page).toHaveURL(issuesUrl);
  expect(page.url()).not.toMatch(/code=|state=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  // The API verified the provider JWT: the Bearer is a JWT.
  expect(requests.some((h) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(h))).toBe(
    true,
  );
  const stored = await page.evaluate(() => ({
    token: sessionStorage.getItem("errtraq.token"),
    pending: sessionStorage.getItem("errtraq.oidc.pending"),
  }));
  expect(stored.token?.split(".")).toHaveLength(3);
  expect(stored.pending).toBeNull();
  // The header shows the display name from the allow-listed claim, not the other claims.
  const who = page.locator(".identity");
  await expect(who.locator(".identity-name")).toHaveText(/E2E Tester/);
  await expect(who.locator(".identity-kind")).toHaveText("SSO");
  await expect(who.locator(".identity-org")).toContainText("default");
  await expect(who).not.toContainText("leak-check");
  // Logout goes through the provider's end-session endpoint and lands on the login page.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(
    await page.evaluate(() => sessionStorage.getItem("errtraq.token")),
  ).toBeNull();
});

test("a forged state at the callback is refused", async ({ page }) => {
  const sso = process.env.ERRTRAQ_SSO_UI_URL ?? "";
  await page.goto(`${sso}/auth/callback?code=x&state=forged`);
  await expect(page.getByRole("alert")).toContainText("did not match");
  expect(page.url()).not.toMatch(/code=|state=/);
});

test("proxy mode: no login page, the proxy assertion signs the user in and writes carry the CSRF header", async ({
  page,
}) => {
  const proxy = process.env.ERRTRAQ_PROXY_UI_URL ?? "";
  const writes: Record<string, string>[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT") writes.push(r.headers());
  });
  await page.goto(`${proxy}/`);
  await expect(page).toHaveURL(issuesUrl);
  await expect(
    page.getByRole("link", { name: /inventory out of range/ }),
  ).toBeVisible();
  await expect(page.locator(".identity-name")).toHaveText(/Proxy Tester/);
  await expect(page.locator(".identity-kind")).toHaveText("proxy");
  // No token is stored: the proxy session is the credential.
  expect(
    await page.evaluate(() => sessionStorage.getItem("errtraq.token")),
  ).toBeNull();
  await page.getByRole("link", { name: /inventory out of range/ }).click();
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(page.locator(".issue-facts .status")).toHaveText("resolved");
  expect(writes[0]?.["x-errtraq-csrf"]).toBe("1");
  expect(writes[0]?.authorization).toBeUndefined();
  await page.getByRole("button", { name: "Unresolve" }).click();
  await expect(page.locator(".issue-facts .status")).toHaveText("unresolved");
  // Reaching the origin without the proxy gets nothing: no assertion, no access.
  const direct = await fetch(`${process.env.ERRTRAQ_PROXY_DIRECT_URL}/api/0/`);
  expect(direct.status).toBe(401);
  // And a request that forges identity in a header the proxy does not own is refused too.
  const forged = await fetch(`${process.env.ERRTRAQ_PROXY_DIRECT_URL}/api/0/`, {
    headers: { "x-e2e-assertion": "a.b.c" },
  });
  expect(forged.status).toBe(401);
});

test("proxy mode: a session that ended is renewed by one top-level navigation, with several calls failing at once", async ({
  page,
  context,
}) => {
  const gated = process.env.ERRTRAQ_PROXY_GATED_URL ?? "";
  await page.goto(`${gated}/`);
  await expect(page).toHaveURL(issuesUrl);
  await expect(
    page.getByRole("link", { name: /inventory out of range/ }),
  ).toBeVisible();
  // The proxy session ends (the cookie is gone): every /api/0/ call now gets the bare 401.
  await context.clearCookies();
  const navigations: string[] = [];
  page.on("request", (r) => {
    if (r.isNavigationRequest()) navigations.push(r.url());
  });
  await page.getByRole("link", { name: /inventory out of range/ }).click();
  // One navigation renews the session; the page works again and shows no error.
  await expect(
    page.getByRole("button", { name: /Resolve|Unresolve/ }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(navigations.filter((u) => u.includes("_errtraq_renew=")).length).toBe(
    1,
  );
  // The renewal parameter is removed from the address bar.
  expect(page.url()).not.toContain("_errtraq_renew");
});

it("virtualizes a long events list: few rows in the DOM, more pages as it scrolls", async ({
  page,
  isolatedBulk: _isolatedBulk,
}) => {
  test.setTimeout(120_000);
  const dsn = process.env.ERRTRAQ_DSN ?? "";
  const bulkCount = async () => {
    const response = await fetch(
      `${process.env.ERRTRAQ_API_TARGET}/api/0/projects/default/default/issues/`,
      { headers: { authorization: `Bearer ${token()}` } },
    );
    const rows = (await response.json()) as {
      title: string;
      count: string;
    }[];
    return Number(
      rows.find((r) => r.title.includes("bulk failure"))?.count ?? 0,
    );
  };
  // Count relative to the initial state so retries cannot assume an empty issue.
  const total = (await bulkCount()) + 150;
  await seedBulk(dsn, 150);
  // Ingest is queued: wait until the consumer has recorded every event.
  await expect.poll(bulkCount, { timeout: 60_000 }).toBe(total);
  await page.setViewportSize({ width: 1280, height: 700 });
  await login(page);
  await page.getByRole("link", { name: /bulk failure/ }).click();
  const events = page.getByRole("region", { name: "Events" });
  const table = events.locator(".issue-events-table");
  const rows = table.locator("tbody tr:not(.spacer)");
  const scroller = events.locator(".events-scroller");
  await expect(rows.first()).toBeVisible();
  const rendered = () => rows.count();
  expect(await rendered()).toBeLessThan(30);
  // Rows keep one fixed height, so the spacers can stand in for the rest.
  const heights = await rows.evaluateAll((trs) =>
    trs.map((tr) => tr.getBoundingClientRect().height),
  );
  expect(new Set(heights.map((h) => Math.round(h)))).toEqual(new Set([32]));
  // Scrolling to the end loads every page, and the DOM still holds a window of rows.
  await expect
    .poll(
      async () => {
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        return table.getAttribute("aria-rowcount");
      },
      { timeout: 60_000 },
    )
    .toBe(String(total + 1));
  const toBottom = () =>
    scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  await toBottom();
  expect(await rendered()).toBeLessThan(30);
  expect(await scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(
    total * 32,
  );
  const last = rows.last();
  await expect(last).toHaveAttribute("aria-rowindex", String(total + 1));
  // A row that is rendered selects, and the page stays where it was.
  // Playwright scrolls a target into view before clicking, so bring the row in first.
  await last.scrollIntoViewIfNeeded();
  const scrolled = await page.evaluate(() => window.scrollY);
  await last.locator("td").nth(1).click();
  await expect(last).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  // The modal blocks the page behind it; closing it leaves the page where it was.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  // Filtering by an environment half of them have narrows the list to those.
  await events.getByLabel("Filter key").selectOption("environment");
  await events.getByLabel("Filter value").fill("bulk-a");
  await events.getByRole("button", { name: "Add filter" }).click();
  await expect(page).toHaveURL(/q=environment%3Abulk-a/);
  await expect
    .poll(
      async () => {
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        return table.getAttribute("aria-rowcount");
      },
      { timeout: 60_000 },
    )
    .toBe(String(total / 2 + 1));
  // Every row listed is a bulk-a one, so the environment pill is collapsed, keeping its value.
  const pill = rows.last().locator(".event-tag").first();
  await expect(pill).toHaveClass(/collapsed/);
  await expect(pill.locator(".sr-only")).toHaveText("bulk-a");
  // The pager in the modal stays inside the filter: every event it reaches is a bulk-a one, and
  // Older goes to the next row of the filtered list, not the next event of the issue.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  // The window re-renders on the scroll event: wait for the top rows before reading them.
  await expect(rows.first()).toHaveAttribute("aria-rowindex", "2");
  const ids = await rows.evaluateAll((trs) =>
    trs.slice(0, 3).map((tr) => tr.querySelector("td a")?.textContent ?? ""),
  );
  await rows.first().locator("td").nth(1).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const meta = dialog.locator(".meta");
  const shownId = dialog.locator(".meta .mono").first();
  await expect(meta).toContainText("bulk-a");
  for (const id of ids.slice(1)) {
    await dialog.getByRole("link", { name: "Older" }).click();
    await expect(shownId).toContainText(id);
    await expect(meta).toContainText("bulk-a");
    await expect(meta).not.toContainText("bulk-b");
  }
  await dialog.getByRole("link", { name: "Oldest" }).click();
  await expect(meta).toContainText("bulk-a");
  await expect(dialog.getByRole("link", { name: "Older" })).toHaveCount(0);
  await dialog.getByRole("link", { name: "Latest" }).click();
  await expect(shownId).toContainText(ids[0] ?? "");
  await expect(dialog.getByRole("link", { name: "Newer" })).toHaveCount(0);

  // The project's Events page windows the same way, against the page scroll.
  await page.goto(`${base()}/default/default/events`);
  const projectTable = page.locator(".project-events-table");
  const projectRows = projectTable.locator("tbody tr:not(.spacer)");
  await expect(projectRows.first()).toBeVisible();
  expect(await projectRows.count()).toBeLessThan(40);
  const projectHeights = await projectRows.evaluateAll((trs) =>
    trs.map((tr) => tr.getBoundingClientRect().height),
  );
  expect(new Set(projectHeights.map((h) => Math.round(h)))).toEqual(
    new Set([32]),
  );
  // Scrolling the window to the end loads every page; the DOM keeps a window of rows.
  await expect
    .poll(
      async () => {
        await page.evaluate(() =>
          window.scrollTo(0, document.documentElement.scrollHeight),
        );
        return projectTable.getAttribute("aria-rowcount");
      },
      { timeout: 60_000 },
    )
    .not.toBe("-1");
  const rowCount = await projectTable.getAttribute("aria-rowcount");
  expect(Number(rowCount)).toBeGreaterThan(total);
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect(projectRows.last()).toHaveAttribute(
    "aria-rowindex",
    rowCount ?? "",
  );
  expect(await projectRows.count()).toBeLessThan(40);
  // Back at the top, the first rows are rendered again.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(projectRows.first()).toHaveAttribute("aria-rowindex", "2");
});

test("bulk virtualization leaves the shared project unchanged", async ({
  page: _page,
}, testInfo) => {
  test.skip(!testInfo.config.globalSetup, "The emulator lane owns its server");
  const response = await fetch(
    `${process.env.ERRTRAQ_API_TARGET}/api/0/projects/default/default/issues/`,
    { headers: { authorization: `Bearer ${token()}` } },
  );
  expect(response.ok).toBe(true);
  const rows = (await response.json()) as { title: string }[];
  expect(rows.some((row) => row.title.includes("bulk failure"))).toBe(false);
});
