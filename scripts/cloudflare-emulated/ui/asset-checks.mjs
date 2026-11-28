import assert from "node:assert/strict";

// What a browser sends for a navigation. The Worker decides on `Accept`; `Sec-Fetch-Mode` only
// matters to Cloudflare's own single-page-application mode, which this deployment does not use.
const NAVIGATE = {
  accept: "text/html,application/xhtml+xml",
  "sec-fetch-mode": "navigate",
};
const isHtml = (response) =>
  (response.headers.get("content-type") ?? "").startsWith("text/html");
/**
 * What a browser and an SDK see at the origin of an API Worker with static assets. The Worker
 * (a stub or the real API) answers `/api/*` and `/_errtraq/*` with JSON; every other request is
 * answered from the assets first. `hashed` is a file of the build's `assets/` directory.
 */
export async function checkAssetRouting(origin, hashed) {
  const get = (path, headers = {}, init = {}) =>
    fetch(`${origin}${path}`, { redirect: "manual", headers, ...init });
  // The shell: revalidated, framing refused, validators present, 304 on a repeat.
  const shell = await get("/", NAVIGATE);
  assert.equal(shell.status, 200);
  assert.ok(isHtml(shell), "the shell is HTML");
  assert.match(
    shell.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  assert.equal(shell.headers.get("x-content-type-options"), "nosniff");
  assert.equal(shell.headers.get("referrer-policy"), "no-referrer");
  assert.doesNotMatch(shell.headers.get("cache-control") ?? "", /immutable/);
  const etag = shell.headers.get("etag");
  assert.ok(etag, "the shell has an ETag");
  const html = await shell.text();
  assert.match(html, /<html/i);
  const again = await get("/", { ...NAVIGATE, "if-none-match": etag });
  assert.equal(again.status, 304);
  const head = await get("/", NAVIGATE, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  // Hashed build output never needs revalidation.
  const file = await get(hashed);
  assert.equal(file.status, 200);
  assert.equal(
    file.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(file.headers.get("x-content-type-options"), "nosniff");
  assert.ok(!isHtml(file));
  // A navigation to an application route is the shell (the Worker's, through the ASSETS binding);
  // a script or a fetch for a missing file is not: Cloudflare must not answer it with the shell.
  const route = await get("/issues/abc", NAVIGATE);
  assert.equal(route.status, 200);
  assert.equal(await route.text(), html);
  assert.match(
    route.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  const routeAgain = await get("/issues/abc", {
    ...NAVIGATE,
    "if-none-match": etag,
  });
  assert.equal(routeAgain.status, 304);
  const missing = await get("/assets/missing-0000.js", { accept: "*/*" });
  assert.equal(missing.status, 404);
  assert.ok(!isHtml(missing), "a missing file is never the shell");
  // The Worker's routes win over the shell, navigation or not.
  for (const path of [
    "/api",
    "/api/",
    "/api/0/",
    "/api/0/organizations/x/",
    "/api/1/envelope/",
    "/_errtraq/health",
    "/_errtraq/other",
  ]) {
    const response = await get(path, NAVIGATE);
    assert.ok(!isHtml(response), `${path} is the Worker's, not the shell`);
  }
  for (const path of ["/api/0/", "/_errtraq/health"])
    assert.match(
      (await get(path, NAVIGATE)).headers.get("content-type") ?? "",
      /json/,
      path,
    );
  // Only GET and HEAD are answered from the assets.
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await get("/", NAVIGATE, { method, body: "x" });
    assert.ok(!isHtml(response), `${method} / is not the shell`);
  }
  // Precompressed variants and dotfiles are not part of the upload.
  for (const path of [
    `${hashed}.br`,
    `${hashed}.gz`,
    "/.errtraq-ui-manifest.json",
    "/_headers",
  ]) {
    const response = await get(path, { accept: "*/*" });
    assert.ok(
      !isHtml(response) && response.status !== 200,
      `${path} is not served`,
    );
  }
}
