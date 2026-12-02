import { expect, type Page, test } from "@playwright/test";
import {
  CI_SECRET,
  NO_AUDIENCE_SECRET,
  PASSWORD,
  SHORT_LIVED_LIFESPAN_SEC,
  SHORT_LIVED_SECRET,
} from "./keycloak/realm.ts";

// The acceptance lane for a real Keycloak (`pnpm e2e:keycloak`). The global setup starts the
// container with the imported realm, the standalone server and the built UI.
const ui = process.env.ERRTRAQ_KEYCLOAK_UI_URL ?? "";
const api = process.env.ERRTRAQ_KEYCLOAK_API_URL ?? "";
const issuer = process.env.ERRTRAQ_KEYCLOAK_ISSUER ?? "";
const issuesUrl = /\/default\/default\/issues(\?.*)?$/;
const jwtShape = /^[\w-]+\.[\w-]+\.[\w-]+$/;

function decode(token: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
  ) as Record<string, unknown>;
}

async function clientCredentials(
  clientId: string,
  secret: string,
): Promise<string> {
  const response = await fetch(`${issuer}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: secret,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { access_token: string };
  return body.access_token;
}

const get = (path: string, token: string) =>
  fetch(`${api}${path}`, { headers: { authorization: `Bearer ${token}` } });

/** From the UI login page to Keycloak's login form, filled in and submitted. */
async function signInAt(page: Page, username: string) {
  await page.goto(`${ui}/`);
  await expect(page).toHaveURL(/\/login$/);
  await page
    .getByRole("button", { name: "Sign in with single sign-on" })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`^${issuer}/protocol/openid-connect/auth\\?`),
  );
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(PASSWORD);
  await page.locator("#kc-login").click();
}

test.beforeEach(async ({ page }) => {
  // The production CSP is active in preview: any violation (say, the token request to Keycloak)
  // fails the test.
  page.on("console", (message) => {
    expect(message.text()).not.toMatch(/Content Security Policy/i);
  });
  page.on("pageerror", (error) => {
    throw error;
  });
});

test("alice signs in through Keycloak's login form and lists issues", async ({
  page,
}) => {
  const requests: { auth: string; status: number }[] = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/0/"))
      requests.push({
        auth: r.request().headers().authorization ?? "",
        status: r.status(),
      });
  });
  await signInAt(page, "alice");
  await expect(page).toHaveURL(issuesUrl);
  expect(page.url()).not.toMatch(/code=|state=|session_state=|iss=/);
  await expect(
    page.getByRole("link", { name: /checkout failed/ }),
  ).toBeVisible();
  const calls = requests.filter((r) => r.auth.startsWith("Bearer "));
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((r) => jwtShape.test(r.auth.slice(7)))).toBe(true);
  expect(calls.every((r) => r.status === 200)).toBe(true);
  const stored = await page.evaluate(() => ({
    token: sessionStorage.getItem("errtraq.token"),
    pending: sessionStorage.getItem("errtraq.oidc.pending"),
  }));
  expect(stored.token?.split(".")).toHaveLength(3);
  expect(stored.pending).toBeNull();
  const claims = decode(stored.token ?? "");
  expect(claims.iss).toBe(issuer);
  expect(claims.azp).toBe("errtraq-ui");
  expect(claims.groups).toEqual(["errtraq-admins"]);
  const who = page.locator(".identity");
  await expect(who.locator(".identity-name")).toContainText("Alice Example");
  await expect(who.locator(".identity-kind")).toHaveText("SSO");
  await expect(who.locator(".identity-org")).toContainText("default");
});

test("signing out ends the Keycloak session", async ({ page }) => {
  await signInAt(page, "alice");
  await expect(page).toHaveURL(issuesUrl);
  await page.getByRole("button", { name: "Sign out" }).click();
  // Without an id_token_hint Keycloak asks the user to confirm the logout before it redirects.
  const confirm = page.locator("#kc-logout");
  const landed = page.waitForURL(`${ui}/login`);
  await Promise.race([
    landed,
    confirm.waitFor({ state: "visible" }).then(() => confirm.click()),
  ]);
  await expect(page).toHaveURL(`${ui}/login`);
  expect(
    await page.evaluate(() => sessionStorage.getItem("errtraq.token")),
  ).toBeNull();
  // The single sign-on session is gone: Keycloak asks for the credentials again.
  await page
    .getByRole("button", { name: "Sign in with single sign-on" })
    .click();
  await expect(page.locator("#username")).toBeVisible();
  await expect(page.locator("#password")).toBeVisible();
});

test("bob signs in at Keycloak but has no grant", async ({ page }) => {
  const statuses: number[] = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/0/"))
      statuses.push(r.status());
  });
  await signInAt(page, "bob");
  await expect(page).toHaveURL(new RegExp(`^${ui}/`));
  // A valid token with no grant: the API answers 403 and the UI never shows an issue.
  await expect.poll(() => statuses.length).toBeGreaterThan(0);
  expect(statuses.every((s) => s === 403)).toBe(true);
  // A 403 keeps the session (only a 401 drops the token) and the UI explains it.
  await expect(page).toHaveURL(/\/organizations$/);
  await expect(
    page.getByText("This token is not allowed to see this."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(page.getByRole("link", { name: /checkout failed/ })).toHaveCount(
    0,
  );
  await expect(page.getByRole("link", { name: /inventory/ })).toHaveCount(0);
});

test("the API accepts a client-credentials token with the audience and the group", async () => {
  const token = await clientCredentials("errtraq-ci", CI_SECRET);
  const claims = decode(token);
  expect(claims.iss).toBe(issuer);
  expect(claims.groups).toEqual(["errtraq-admins"]);
  expect([claims.aud].flat()).toContain("errtraq");
  expect((await get("/api/0/", token)).status).toBe(200);
  const issues = await get("/api/0/projects/default/default/issues/", token);
  expect(issues.status).toBe(200);
  expect(((await issues.json()) as unknown[]).length).toBe(2);
});

test("a token without the audience is refused", async () => {
  const token = await clientCredentials("no-audience", NO_AUDIENCE_SECRET);
  expect([decode(token).aud].flat()).not.toContain("errtraq");
  expect((await get("/api/0/", token)).status).toBe(401);
});

test("a token with a changed signature is refused", async () => {
  const token = await clientCredentials("errtraq-ci", CI_SECRET);
  const [head, body, signature = ""] = token.split(".");
  const flipped = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
  expect((await get("/api/0/", `${head}.${body}.${flipped}`)).status).toBe(401);
});

test("a token is accepted while valid and refused once it has expired", async () => {
  // The lane's issuer sets `clockSkewSec: 5` (stacks/local-keycloak.ts), so expiry is not
  // hidden behind the default 60 s of tolerance. The client's tokens live 5 s.
  const token = await clientCredentials("short-lived", SHORT_LIVED_SECRET);
  const { iat, exp } = decode(token) as { iat: number; exp: number };
  expect(exp - iat).toBe(SHORT_LIVED_LIFESPAN_SEC);
  expect((await get("/api/0/", token)).status).toBe(200);
  // Wait past `exp` plus the skew (and a margin for the two clocks), by the wall clock.
  const wait = exp * 1000 + 5000 + 1500 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  expect((await get("/api/0/", token)).status).toBe(401);
});
