import { expect, type Page, test } from "@playwright/test";

const base = () => process.env.ERRTRAQ_UI_URL ?? "";
const token = () => process.env.ERRTRAQ_TOKEN ?? "";
const issuesUrl = /\/default\/default\/issues(\?.*)?$/;
const rulesUrl = () => `${base()}/api/0/projects/default/default/rules/`;
const auth = () => ({ authorization: `Bearer ${token()}` });

async function login(page: Page) {
  await page.goto(`${base()}/`);
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("JWT").fill(token());
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(issuesUrl);
}

/** Remove whatever rules the test left, so the other files see the project as they expect. */
async function clearRules() {
  const list = await fetch(rulesUrl(), { headers: auth() });
  const rules = (await list.json()) as { id: string }[];
  let etag = list.headers.get("etag") ?? "";
  for (const rule of rules) {
    const response = await fetch(`${rulesUrl()}${rule.id}/`, {
      method: "DELETE",
      headers: { ...auth(), "if-match": etag },
    });
    expect(response.status).toBe(204);
    etag = response.headers.get("etag") ?? "";
  }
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
test.afterEach(clearRules);

test("creates an alert rule, lists it, toggles it and deletes it", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("tab", { name: "Settings" }).click();
  const alerts = page.locator("#alerts");
  await expect(alerts.getByTestId("no-rules")).toBeVisible();

  await alerts.getByTestId("new-rule").click();
  const form = alerts.getByTestId("rule-form");
  await form.getByLabel("Name").fill("Page me on frequent errors");
  await form
    .getByLabel("Fires when")
    .selectOption({ label: "An issue is seen more than N times in a window" });
  await form.getByLabel("More than").fill("49");
  await form.getByLabel("events in").selectOption("15m");
  await form.getByLabel("Minimum level").selectOption("error");
  await form.getByLabel("Environment").fill("production");
  await form.getByLabel("Notify at most once per issue every").fill("30");
  // The channels come from the stack; the first one is preselected.
  await expect(
    form.getByRole("checkbox", { name: /ops \(slack\)/ }),
  ).toBeChecked();
  await form.getByRole("checkbox", { name: /hook \(webhook\)/ }).check();
  await form.getByRole("button", { name: "Save rule" }).click();

  const rule = alerts.getByTestId("rule");
  await expect(rule).toHaveCount(1);
  await expect(rule).toContainText("Page me on frequent errors");
  await expect(rule).toContainText("more than 49 in 15m");
  await expect(rule).toContainText("ops, hook");
  await expect(rule.getByTestId("rule-status")).toHaveText("enabled");

  // The server stored errtraq's own model: 50th event, 15 minute window, 30 minute throttle.
  const list = (await (
    await fetch(rulesUrl(), { headers: auth() })
  ).json()) as { name: string; status: string; environment: string }[];
  expect(list).toMatchObject([
    {
      name: "Page me on frequent errors",
      status: "active",
      environment: "production",
      frequency: 30,
    },
  ]);

  // Toggle it off and on again; each write carries the version the page last read.
  await rule.getByRole("button", { name: /^Disable/ }).click();
  await expect(rule.getByTestId("rule-status")).toHaveText("disabled");
  await rule.getByRole("button", { name: /^Enable/ }).click();
  await expect(rule.getByTestId("rule-status")).toHaveText("enabled");
  await page.reload();
  await expect(page.locator("#alerts").getByTestId("rule-status")).toHaveText(
    "enabled",
  );

  page.once("dialog", (dialog) => void dialog.accept());
  await page
    .locator("#alerts")
    .getByRole("button", { name: /^Delete/ })
    .click();
  await expect(page.locator("#alerts").getByTestId("no-rules")).toBeVisible();
});

test("a stale edit is refused with a reload notice", async ({ page }) => {
  await login(page);
  await page.getByRole("tab", { name: "Settings" }).click();
  const alerts = page.locator("#alerts");
  await alerts.getByTestId("new-rule").click();
  await alerts.getByLabel("Name").fill("First");
  await alerts.getByRole("button", { name: "Save rule" }).click();
  await expect(alerts.getByTestId("rule")).toHaveCount(1);
  // Another writer adds a rule: the page's version tag is now stale.
  const head = await fetch(rulesUrl(), { headers: auth() });
  const response = await fetch(rulesUrl(), {
    method: "POST",
    headers: {
      ...auth(),
      "content-type": "application/json",
      "if-match": head.headers.get("etag") ?? "",
    },
    body: JSON.stringify({
      name: "Elsewhere",
      frequency: 5,
      conditions: [
        {
          id: "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition",
        },
      ],
      actions: [
        {
          id: "sentry.rules.actions.notify_event_service.NotifyEventServiceAction",
          service: "ops",
        },
      ],
    }),
  });
  expect(response.status).toBe(201);
  await alerts.getByRole("button", { name: /^Disable First/ }).click();
  await expect(alerts.getByTestId("rules-reloaded")).toBeVisible();
  // The reload shows both rules and the toggle did not apply.
  await expect(alerts.getByTestId("rule")).toHaveCount(2);
  await expect(alerts.getByTestId("rule-status").first()).toHaveText("enabled");
});
