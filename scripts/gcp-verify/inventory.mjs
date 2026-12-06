import { fileURLToPath } from "node:url";
import { main, names, ok } from "./lib.mjs";

/**
 * Lists the errtraq-named resources left in the project, for the post-destroy check
 * (`--expect empty`, the default) or a mid-run overview (`--expect present`). Resources Terraform
 * owns must be gone after a destroy; resources outside its state (the bootstrap secret, container
 * images, enabled APIs, a soft-deleted Firestore database id) are listed as expected leftovers
 * for the operator to remove or accept.
 */
export const probe = {
  name: "inventory",
  description: "errtraq-named resources left in the project",
  run,
};

const short = (name) =>
  String(name ?? "")
    .split("/")
    .pop();

/** Each category: how to list, which names are the stack's, and whether Terraform owns it. */
export function categories(ctx) {
  const {
    project,
    region,
    stack,
    bootstrapSecret,
    repository,
    sqlInstance,
    vpcNetwork,
    vpcSubnet,
    psaRange,
  } = ctx.config;
  const named = (wanted) => (name) => short(name) === wanted;
  const compute = `https://compute.googleapis.com/compute/v1/projects/${project}`;
  const mine = (name) => short(name).startsWith(`${stack}-`);
  const roleStem = `${stack.replaceAll("-", "_")}_`;
  // The archive tier (`infra/modules/google/lakekeeper-firestore` and the `archive` role of
  // cloud-run-app): listed under their own categories so a leftover names its tier, and left out of
  // the generic ones so nothing is counted twice.
  const archive = names(ctx.config);
  const isArchive = {
    service: (name) => short(name) === archive.catalogService,
    database: (name) => short(name) === archive.catalogDatabaseId,
    bucket: (name) => short(name) === archive.archiveBucket,
    pubsub: (name) =>
      [archive.archiveTopic, `${archive.archiveTopic}-dlq`].includes(
        short(name),
      ),
    job: (name) => archive.archiveJobs.includes(short(name)),
  };
  return [
    {
      id: "Cloud Run services",
      owned: true,
      url: `https://run.googleapis.com/v2/projects/${project}/locations/${region}/services`,
      key: "services",
      pick: (name) => mine(name) && !isArchive.service(name),
    },
    {
      id: "Pub/Sub topics",
      owned: true,
      url: `https://pubsub.googleapis.com/v1/projects/${project}/topics`,
      key: "topics",
      pick: (name) => mine(name) && !isArchive.pubsub(name),
    },
    {
      id: "Pub/Sub subscriptions",
      owned: true,
      url: `https://pubsub.googleapis.com/v1/projects/${project}/subscriptions`,
      key: "subscriptions",
      pick: (name) => mine(name) && !isArchive.pubsub(name),
    },
    {
      id: "GCS buckets",
      owned: true,
      url: `https://storage.googleapis.com/storage/v1/b?project=${project}&prefix=${stack}-`,
      key: "items",
      pick: (name) => mine(name) && !isArchive.bucket(name),
    },
    {
      id: "Firestore databases",
      owned: true,
      url: `https://firestore.googleapis.com/v1/projects/${project}/databases`,
      key: "databases",
      // The databases list takes no page size (400 with one) and returns every database.
      pageSize: null,
      pick: (name) => mine(name) && !isArchive.database(name),
    },
    {
      id: "Scheduler jobs",
      owned: true,
      url: `https://cloudscheduler.googleapis.com/v1/projects/${project}/locations/${region}/jobs`,
      key: "jobs",
      pick: (name) => mine(name) && !isArchive.job(name),
    },
    {
      id: "Archive: catalog Cloud Run service",
      owned: true,
      url: `https://run.googleapis.com/v2/projects/${project}/locations/${region}/services`,
      key: "services",
      pick: isArchive.service,
    },
    {
      id: "Archive: catalog Firestore database",
      owned: true,
      url: `https://firestore.googleapis.com/v1/projects/${project}/databases`,
      key: "databases",
      pageSize: null,
      pick: isArchive.database,
    },
    {
      id: "Archive: warehouse bucket",
      owned: true,
      url: `https://storage.googleapis.com/storage/v1/b?project=${project}&prefix=${archive.archiveBucket}`,
      key: "items",
      pick: isArchive.bucket,
    },
    {
      id: "Archive: Pub/Sub topics",
      owned: true,
      url: `https://pubsub.googleapis.com/v1/projects/${project}/topics`,
      key: "topics",
      pick: isArchive.pubsub,
    },
    {
      id: "Archive: Pub/Sub subscriptions",
      owned: true,
      url: `https://pubsub.googleapis.com/v1/projects/${project}/subscriptions`,
      key: "subscriptions",
      pick: isArchive.pubsub,
    },
    {
      id: "Archive: Scheduler jobs",
      owned: true,
      url: `https://cloudscheduler.googleapis.com/v1/projects/${project}/locations/${region}/jobs`,
      key: "jobs",
      pick: isArchive.job,
    },
    {
      id: "Service accounts",
      owned: true,
      url: `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`,
      key: "accounts",
      pageSize: 100,
      pick: (_, item) =>
        mine(String(item.email ?? "").split("@")[0] ?? "") ||
        /^errtraq-(push|scheduler)@/.test(String(item.email ?? "")),
      label: (item) => String(item.email ?? "").split("@")[0],
    },
    {
      id: "Custom roles (including soft-deleted)",
      owned: true,
      url: `https://iam.googleapis.com/v1/projects/${project}/roles?showDeleted=true&view=BASIC`,
      key: "roles",
      pick: (name, item) => short(name).startsWith(roleStem) && !item.deleted,
      note: "soft-deleted roles are listed separately below",
    },
    {
      id: "Bootstrap and errtraq secrets (outside Terraform)",
      owned: false,
      url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets`,
      key: "secrets",
      pick: (name) =>
        short(name) === bootstrapSecret || short(name).startsWith("errtraq-"),
    },
    // Run 2: operator-created, outside Terraform. The Cloud SQL and Compute lists take no page
    // size (`maxResults` there) and answer 404 or an empty list when the thing is gone.
    ...(sqlInstance
      ? [
          {
            id: "Cloud SQL instance (outside Terraform)",
            owned: false,
            url: `https://sqladmin.googleapis.com/v1/projects/${project}/instances`,
            key: "items",
            pageSize: null,
            pick: named(sqlInstance),
          },
        ]
      : []),
    ...(psaRange
      ? [
          {
            id: "Private services access range (outside Terraform)",
            owned: false,
            url: `${compute}/global/addresses`,
            key: "items",
            pageSize: null,
            pick: named(psaRange),
          },
        ]
      : []),
    ...(vpcSubnet
      ? [
          {
            id: "Run subnetwork (outside Terraform)",
            owned: false,
            url: `${compute}/regions/${region}/subnetworks`,
            key: "items",
            pageSize: null,
            pick: named(vpcSubnet),
          },
        ]
      : []),
    ...(vpcNetwork
      ? [
          {
            id: "Run VPC network (outside Terraform)",
            owned: false,
            url: `${compute}/global/networks`,
            key: "items",
            pageSize: null,
            pick: named(vpcNetwork),
          },
        ]
      : []),
    ...(repository
      ? [
          {
            id: "Artifact Registry images (outside Terraform)",
            owned: false,
            url: `https://artifactregistry.googleapis.com/v1/projects/${project}/locations/${region}/repositories/${repository}/dockerImages`,
            key: "dockerImages",
            pick: () => true,
            label: (item) => `${short(item.name).split("@")[0]}`,
          },
        ]
      : []),
  ];
}

async function listAll(ctx, category) {
  const items = [];
  let token = "";
  for (let page = 0; page < 20; page++) {
    // Page size limits differ per API and an oversized one is a 400, not a clamp.
    const size = category.pageSize === undefined ? 500 : category.pageSize;
    const query = [
      ...(token ? [`pageToken=${encodeURIComponent(token)}`] : []),
      ...(size === null ? [] : [`pageSize=${size}`]),
    ].join("&");
    const url = query
      ? `${category.url}${category.url.includes("?") ? "&" : "?"}${query}`
      : category.url;
    const response = await ctx.http("GET", url);
    if (!ok(response)) return { error: response.status };
    items.push(...(response.json?.[category.key] ?? []));
    token = response.json?.nextPageToken ?? "";
    if (!token) break;
  }
  return { items };
}

/** Returns `{ owned, outside }` counts; also prints one line per category. */
export async function inventory(ctx) {
  const expect = ctx.flags.expect === "present" ? "present" : "empty";
  let owned = 0;
  let outside = 0;
  for (const category of categories(ctx)) {
    const listed = await listAll(ctx, category);
    // A parent that is gone (the operator's registry repository after cleanup) leaves nothing.
    if (listed.error === 404 && !category.owned) listed.items = [];
    else if (listed.error) {
      ctx.report.fail(category.id, `cannot list (${listed.error})`);
      continue;
    }
    const names = listed.items
      .filter((item) => category.pick(item.name ?? item.id ?? "", item))
      .map((item) =>
        category.label ? category.label(item) : short(item.name ?? item.id),
      );
    if (category.owned) owned += names.length;
    else outside += names.length;
    const listing = names.length
      ? ` (${names.slice(0, 12).join(", ")}${names.length > 12 ? ", ..." : ""})`
      : "";
    if (category.owned && expect === "empty")
      ctx.report.check(
        category.id,
        names.length === 0,
        `${names.length} left${listing}`,
      );
    else ctx.report.info(category.id, `${names.length}${listing}`);
  }
  // Soft-deleted custom roles stay for a while and block reuse of the id until undeleted or purged.
  const roles = await listAll(ctx, {
    url: `https://iam.googleapis.com/v1/projects/${ctx.config.project}/roles?showDeleted=true&view=BASIC`,
    key: "roles",
  });
  const deleted = (roles.items ?? []).filter(
    (item) =>
      item.deleted &&
      short(item.name).startsWith(`${ctx.config.stack.replaceAll("-", "_")}_`),
  );
  ctx.report.info(
    "Soft-deleted custom roles",
    `${deleted.length}; the provider undeletes them on the next apply with the same ids`,
  );
  const enabled = await listAll(ctx, {
    url: `https://serviceusage.googleapis.com/v1/projects/${ctx.config.project}/services?filter=state:ENABLED`,
    key: "services",
    pageSize: 200,
  });
  if (enabled.error)
    ctx.report.fail("Enabled APIs left on", `cannot list (${enabled.error})`);
  else
    ctx.report.info(
      "Enabled APIs left on",
      `${enabled.items.length} (disable the ones the run enabled if the project is shared)`,
    );
  return { owned, outside };
}

async function run(ctx) {
  await inventory(ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
