import { describe, expect, it } from "vitest";
import { inventory } from "./inventory.mjs";
import { PROJECT, routerFetch, testContext } from "./testing.mjs";

function world(left) {
  return routerFetch([
    [
      "GET",
      /run\.googleapis/,
      () => ({
        body: left
          ? {
              services: [
                {
                  name: `projects/${PROJECT}/locations/x/services/gcp-g8-ingest`,
                },
                { name: "projects/p/locations/x/services/other" },
              ],
            }
          : {},
      }),
    ],
    [
      "GET",
      /secretmanager/,
      () => ({
        body: {
          secrets: [{ name: `projects/1/secrets/errtraq-bootstrap-gcp-g8` }],
        },
      }),
    ],
    ["GET", /serviceusage/, () => ({ body: { services: [{}, {}] } })],
    [
      "GET",
      /iam\.googleapis\.com.*roles/,
      () => ({
        body: {
          roles: [
            {
              name: `projects/${PROJECT}/roles/gcp_g8_blob_read`,
              deleted: true,
            },
          ],
        },
      }),
    ],
    ["GET", /./, () => ({ body: {} })],
  ]);
}

describe("inventory probe", () => {
  it("passes when only resources outside Terraform remain", async () => {
    const { ctx, output } = await testContext({ fetch: world(false) });
    const result = await inventory(ctx);
    expect(result).toEqual({ owned: 0, outside: 1 });
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain("INFO Soft-deleted custom roles: 1");
    expect(output()).not.toContain(PROJECT);
  });
  it("fails on a Terraform-owned leftover and only lists it in present mode", async () => {
    const left = await testContext({ fetch: world(true) });
    await inventory(left.ctx);
    expect(left.output()).toContain(
      "FAIL Cloud Run services: 1 left (gcp-g8-ingest)",
    );
    const present = await testContext({
      fetch: world(true),
      flags: { expect: "present" },
    });
    await inventory(present.ctx);
    expect(present.ctx.report.summary().fail).toBe(0);
  });
  it("reports a listing error as a failure", async () => {
    const { ctx } = await testContext({
      fetch: routerFetch([["GET", /./, () => ({ status: 403 })]]),
    });
    await inventory(ctx);
    expect(ctx.report.summary().fail).toBeGreaterThan(5);
  });
  it("sends only the page sizes each API accepts (an oversized one is a 400)", async () => {
    // Limits observed on real GCP (G8 run 1).
    const limits = [
      [/firestore\.googleapis/, 0],
      [/iam\.googleapis\.com.*serviceAccounts/, 100],
      [/serviceusage/, 200],
    ];
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      const size = Number(new URL(String(url)).searchParams.get("pageSize"));
      const limit = limits.find(([pattern]) => pattern.test(String(url)));
      const refused = limit && size > limit[1];
      return new Response("{}", {
        status: refused ? 400 : 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { ctx, output } = await testContext({ fetch });
    await inventory(ctx);
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain("INFO Enabled APIs left on: 0");
    expect(urls.some((url) => /firestore/.test(url))).toBe(true);
  });
  it("counts a deleted registry repository as no images left", async () => {
    const { ctx, output } = await testContext({
      env: { ERRTRAQ_GCP_AR_REPO: "errtraq" },
      fetch: routerFetch([
        ["GET", /artifactregistry/, () => ({ status: 404 })],
        ["GET", /./, () => ({ body: {} })],
      ]),
    });
    await inventory(ctx);
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain(
      "Artifact Registry images (outside Terraform): 0",
    );
  });
  it("lists the operator-created SQL and network resources of run 2 as outside Terraform", async () => {
    const fetch = routerFetch([
      [
        "GET",
        /sqladmin/,
        () => ({ body: { items: [{ name: "my-inst" }, { name: "other" }] } }),
      ],
      [
        "GET",
        /compute.*global\/addresses/,
        () => ({ body: { items: [{ name: "my-range" }] } }),
      ],
      [
        "GET",
        /compute.*subnetworks/,
        () => ({ body: { items: [{ name: "my-sub" }] } }),
      ],
      ["GET", /./, () => ({ body: {} })],
    ]);
    const { ctx, output } = await testContext({
      fetch,
      flags: {
        "sql-instance": "my-inst",
        "psa-range": "my-range",
        "vpc-subnet": "my-sub",
        "vpc-network": "my-net",
      },
    });
    const result = await inventory(ctx);
    expect(result.owned).toBe(0);
    expect(result.outside).toBe(3);
    expect(ctx.report.summary().fail).toBe(0);
    expect(output()).toContain("Cloud SQL instance (outside Terraform): 1");
    expect(output()).toContain("Run VPC network (outside Terraform): 0");
    const listed = fetch.log.filter((entry) =>
      /sqladmin|compute/.test(entry.url),
    );
    expect(listed).toHaveLength(4);
    expect(listed.every((entry) => !entry.url.includes("pageSize"))).toBe(true);
  });
  describe("the archive categories", () => {
    const stack = "ga-run";
    const left = routerFetch([
      [
        "GET",
        /run\.googleapis/,
        () => ({
          body: {
            services: [
              {
                name: `projects/${PROJECT}/locations/x/services/ga-run-catalog`,
              },
              {
                name: `projects/${PROJECT}/locations/x/services/ga-run-archive`,
              },
            ],
          },
        }),
      ],
      [
        "GET",
        /firestore\.googleapis/,
        () => ({
          body: {
            databases: [
              { name: `projects/${PROJECT}/databases/ga-run-catalog` },
              { name: `projects/${PROJECT}/databases/ga-run-store` },
            ],
          },
        }),
      ],
      [
        "GET",
        /storage\.googleapis/,
        () => ({
          body: {
            items: [
              { name: `ga-run-${PROJECT}-archive` },
              { name: `ga-run-${PROJECT}-blob` },
            ],
          },
        }),
      ],
      [
        "GET",
        /pubsub\.googleapis.*\/topics/,
        () => ({
          body: {
            topics: [
              { name: `projects/${PROJECT}/topics/ga-run-archive_project` },
              { name: `projects/${PROJECT}/topics/ga-run-archive_project-dlq` },
              { name: `projects/${PROJECT}/topics/ga-run-shared` },
            ],
          },
        }),
      ],
      [
        "GET",
        /pubsub\.googleapis.*\/subscriptions/,
        () => ({
          body: {
            subscriptions: [
              {
                name: `projects/${PROJECT}/subscriptions/ga-run-archive_project`,
              },
            ],
          },
        }),
      ],
      [
        "GET",
        /cloudscheduler/,
        () => ({
          body: {
            jobs: [
              {
                name: `projects/${PROJECT}/locations/x/jobs/ga-run-archive-planner`,
              },
              { name: `projects/${PROJECT}/locations/x/jobs/ga-run-retention` },
              {
                name: `projects/${PROJECT}/locations/x/jobs/ga-run-erasure-worker`,
              },
              {
                name: `projects/${PROJECT}/locations/x/jobs/ga-run-bundle-cleanup`,
              },
            ],
          },
        }),
      ],
      ["GET", /./, () => ({ body: {} })],
    ]);
    it("names each leftover under its own category and counts it once", async () => {
      const { ctx, output } = await testContext({
        fetch: left,
        flags: { stack },
      });
      const result = await inventory(ctx);
      const text = output();
      expect(text).toContain(
        "FAIL Archive: catalog Cloud Run service: 1 left (ga-run-catalog)",
      );
      expect(text).toContain(
        "FAIL Archive: catalog Firestore database: 1 left (ga-run-catalog)",
      );
      expect(text).toContain("FAIL Archive: warehouse bucket: 1 left");
      expect(text).toContain("FAIL Archive: Pub/Sub topics: 2 left");
      expect(text).toContain("FAIL Archive: Pub/Sub subscriptions: 1 left");
      expect(text).toContain(
        "FAIL Archive: Scheduler jobs: 3 left (ga-run-archive-planner, ga-run-retention, ga-run-erasure-worker)",
      );
      // The generic categories keep only what is not archive tier.
      expect(text).toContain(
        "FAIL Cloud Run services: 1 left (ga-run-archive)",
      );
      expect(text).toContain("FAIL Firestore databases: 1 left (ga-run-store)");
      expect(text).toContain("FAIL GCS buckets: 1 left (ga-run-");
      expect(text).toContain("FAIL Pub/Sub topics: 1 left (ga-run-shared)");
      expect(text).toContain(
        "FAIL Scheduler jobs: 1 left (ga-run-bundle-cleanup)",
      );
      // 2 + 2 + 2 + 3 + 1 + 4 = 14 (services, databases, buckets, topics, subscriptions, jobs).
      expect(result.owned).toBe(14);
    });
    it("passes the archive categories when nothing is left", async () => {
      const { ctx, output } = await testContext({
        fetch: routerFetch([["GET", /./, () => ({ body: {} })]]),
        flags: { stack },
      });
      await inventory(ctx);
      expect(ctx.report.summary().fail).toBe(0);
      expect(output()).toContain("PASS Archive: warehouse bucket: 0 left");
      expect(output()).not.toContain(PROJECT);
    });
  });
});
