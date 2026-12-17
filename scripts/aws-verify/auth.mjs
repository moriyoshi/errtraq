import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { main } from "./lib.mjs";

/**
 * JWT-only API authentication against the deployed API URL (the AUTH-a real-run checks). Tokens
 * come from `errtraq token mint` (valid ones) or are hand-signed (the negative ones). Every
 * expectation below is derived from `packages/http` and cited in its comment:
 *
 * - `auth.ts` `createAuthenticator`: no Bearer is 401 "Authentication required"; anything that is
 *   not JWT-shaped (an `errtraq_` token of an earlier release included), an unknown `iss` or a
 *   failed verification is 401 "Invalid token". `jwt.ts` `verifyJwt` rejects a bad signature, a
 *   wrong audience and an expired token.
 * - `auth.ts` `resolveErrtraqGrants`: an `org` claim naming no organization is 403 "No access is
 *   granted to this identity".
 * - `api.ts` the `/api/0/*` middleware: a missing scope is 403. `METADATA_READ_SCOPES`: the
 *   organization and project routes need `org:read` / `project:read` (both implied by `event:read`,
 *   `core/src/auth-settings.ts` `SCOPE_IMPLICATIONS`); every other GET needs `event:read` and every
 *   write `event:write`; `DELETE /api/0/projects/:org/:project` needs `project:admin` alone.
 * - `api.ts` `orgBySlug` / `project`: a route naming another organization's slug is 404.
 *
 * Nothing is written to the deployment: writes target ids and slugs that do not exist, so a
 * passing check is a 404 (the scope check passed) and a failing one a 403.
 */
export const probe = {
  name: "auth",
  description:
    "JWT-only API: 401 on bad credentials, 403 on missing scope, 404 across organizations",
  run,
};

const same = (list, status) => list.includes(status);

async function run(ctx) {
  const { report, config } = ctx;
  const api = await ctx.url("api");
  const tag = randomBytes(3).toString("hex");
  const projectPath = `/api/0/projects/${config.org}/${config.projectSlug}`;
  const get = (path, token) =>
    ctx.http("GET", `${api}${path}`, token ? { token } : {});
  const expect = (name, response, wanted, source) => {
    const list = [wanted].flat();
    return report.check(
      name,
      same(list, response.status),
      () =>
        `status ${response.status}${response.error ? ` (${response.error})` : ""}, want ${list.join(" or ")} [${source}]`,
    );
  };

  // 0. Control: a minted token with the default scopes reads the project, so a 401 below means
  // the credential, not a broken deployment.
  const full = await ctx.mint({ scopes: ["event:read", "event:write"] });
  const control = await get(projectPath, full);
  if (
    !expect(
      "control: a minted token reads the project",
      control,
      200,
      "api.ts project route",
    )
  ) {
    report.skip(
      "the remaining auth checks",
      "the control request failed; check the issuer's public key, the org slug and the project slug",
    );
    return;
  }

  // 1. No credential and bad credentials: 401.
  expect(
    "no token is 401",
    await get("/api/0/organizations"),
    401,
    "auth.ts REQUIRED",
  );
  expect(
    "a non-JWT token is 401",
    await get("/api/0/organizations", "not-a-token"),
    401,
    "auth.ts looksLikeJwt",
  );
  expect(
    "a legacy errtraq_ API token is 401",
    await get(
      "/api/0/organizations",
      `errtraq_${randomBytes(24).toString("hex")}`,
    ),
    401,
    "auth.ts: an errtraq_ string is not a credential",
  );
  expect(
    "a JWT-shaped garbage token is 401",
    await get("/api/0/organizations", "aaaa.bbbb.cccc"),
    401,
    "auth.ts unverifiedIssuer",
  );
  expect(
    "a token signed by another key is 401",
    await get("/api/0/organizations", await ctx.forge({ key: "foreign" })),
    401,
    "jwt.ts verifyJwt: bad signature",
  );
  expect(
    "a token of another issuer is 401",
    await get(
      "/api/0/organizations",
      await ctx.forge({ claims: { iss: `errtraq:other-${tag}` } }),
    ),
    401,
    "auth.ts: iss names no configured issuer",
  );
  expect(
    "a token for another audience is 401",
    await get(
      "/api/0/organizations",
      await ctx.forge({ claims: { aud: `other-${tag}` } }),
    ),
    401,
    "jwt.ts verifyJwt: audience mismatch",
  );
  const past = ctx.clock.now() - 2 * 3_600_000;
  expect(
    "an expired token is 401",
    await get("/api/0/organizations", await ctx.forge({ now: past })),
    401,
    "jwt.ts verifyJwt: expired",
  );

  // 2. Organizations. The deployment holds one organization; a token naming another one has no
  // grant (403), and a valid token cannot name another organization's slug in a path (404).
  const stranger = await ctx.mint({
    scopes: ["event:read"],
    org: `no-such-org-${tag}`,
  });
  expect(
    "a token for an organization that does not exist is 403",
    await get("/api/0/organizations", stranger),
    403,
    "auth.ts resolveErrtraqGrants: NO_GRANT",
  );
  const read = await ctx.mint({ scopes: ["event:read"] });
  const other = `other-org-${tag}`;
  expect(
    "another organization's project is 404",
    await get(`/api/0/projects/${other}/${config.projectSlug}`, read),
    404,
    "api.ts project(): org.id !== token.orgId",
  );
  expect(
    "another organization is 404",
    await get(`/api/0/organizations/${other}`, read),
    404,
    "api.ts organizations/:org",
  );
  expect(
    "another organization's project list is 404",
    await get(`/api/0/organizations/${other}/projects`, read),
    404,
    "api.ts organizations/:org/projects",
  );

  // 3. Scopes: the right scope is 200, a missing one 403.
  expect(
    "event:read reads the organization (implied org:read)",
    await get("/api/0/organizations", read),
    200,
    "SCOPE_IMPLICATIONS",
  );
  expect(
    "event:read reads the project (implied project:read)",
    await get(projectPath, read),
    200,
    "SCOPE_IMPLICATIONS",
  );
  expect(
    "event:read lists issues",
    await get(`${projectPath}/issues`, read),
    200,
    "api.ts readScopesFor",
  );
  const writeMissing = await ctx.http("PUT", `${api}/api/0/issues/999999999`, {
    token: read,
    json: { status: "resolved" },
  });
  expect(
    "event:read cannot write (403)",
    writeMissing,
    403,
    "api.ts middleware: writes need event:write",
  );
  const noDeletion = await ctx.http("DELETE", `${api}${projectPath}`, {
    token: read,
  });
  expect(
    "event:read cannot delete the project (403)",
    noDeletion,
    403,
    "api.ts isProjectAdminRoute",
  );
  const writer = await ctx.mint({ scopes: ["event:write"] });
  expect(
    "event:write alone cannot read issues (403)",
    await get(`${projectPath}/issues`, writer),
    403,
    "api.ts: event:write implies release:write only",
  );
  const writes = await ctx.http("PUT", `${api}/api/0/issues/999999999`, {
    token: writer,
    json: { status: "resolved" },
  });
  expect(
    "event:write passes the write check (404 for an unknown issue)",
    writes,
    404,
    "api.ts scopedIssue returns null",
  );
  const metadata = await ctx.mint({ scopes: ["project:read"] });
  expect(
    "project:read reads the project",
    await get(projectPath, metadata),
    200,
    "METADATA_READ_SCOPES",
  );
  expect(
    "project:read cannot read issues (403)",
    await get(`${projectPath}/issues`, metadata),
    403,
    "api.ts readScopesFor",
  );
  expect(
    "project:read cannot read the organization (403)",
    await get("/api/0/organizations", metadata),
    403,
    "METADATA_READ_SCOPES: org:read",
  );
  const orgOnly = await ctx.mint({ scopes: ["org:read"] });
  expect(
    "org:read reads the organization",
    await get("/api/0/organizations", orgOnly),
    200,
    "METADATA_READ_SCOPES",
  );
  expect(
    "org:read cannot read the project (403)",
    await get(projectPath, orgOnly),
    403,
    "METADATA_READ_SCOPES: project:read",
  );

  // 4. Project deletion needs project:admin and nothing else. The target slug does not exist, so
  // the scope check decides alone: 403 without the scope, 404 with it, and nothing is deleted.
  const ghost = `/api/0/projects/${config.org}/no-such-project-${tag}`;
  expect(
    "event:read and event:write cannot delete a project (403)",
    await ctx.http("DELETE", `${api}${ghost}`, { token: full }),
    403,
    "api.ts isProjectAdminRoute: project:admin only",
  );
  const admin = await ctx.mint({ scopes: ["project:admin"] });
  expect(
    "project:admin passes the delete check (404 for an unknown project)",
    await ctx.http("DELETE", `${api}${ghost}`, { token: admin }),
    404,
    "api.ts DELETE project: project() is null",
  );
  expect(
    "project:admin alone cannot read (403)",
    await get(projectPath, admin),
    403,
    "api.ts: project:admin is implied by and implies nothing",
  );
  report.skip(
    "project:admin deletes a throwaway project (204)",
    "the API has no project-create route, and deleting the run's own project is destructive; use the runbook's deletion flow separately",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
