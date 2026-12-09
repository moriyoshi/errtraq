import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { copyChildren } from "./infra-children.mjs";
import {
  albTargetContract,
  cloudflareProtection,
  dynamoMetadataProtection,
  elasticacheContract,
  googlePrivateNetworkContract,
  googleRoleContract,
  memorydbContract,
  memorystoreContract,
  privateNetworkContract,
  staticSiteContract,
} from "./infra-security-contract.mjs";
import { capturedShape, checkShape, shapeFixture } from "./infra-shapes.mjs";

// One mutation version per provider family; the baselines and every mutation run against it.
const families = {
  aws: {
    root: resolve("infra/modules/aws"),
    version: "6.73.0",
    constraint: /version = ">= \d+\.\d+\.\d+, < 7\.0"/,
  },
  google: {
    root: resolve("infra/modules/google"),
    version: "8.12.0",
    constraint: /version = ">= \d+\.\d+\.\d+, < 9\.0"/,
  },
  // The Cloudflare modules pin `~> 5.29`; the mutation run uses exactly the cached 5.29.0.
  cloudflare: {
    root: resolve("infra/modules/cloudflare"),
    version: "5.29.0",
    namespace: "cloudflare",
    constraint: /version = "~> \d+\.\d+"/,
  },
};
const scratch = resolve(".agents-workspace/tmp");
const cache = resolve(scratch, "terraform-plugin-cache");
mkdirSync(scratch, { recursive: true });
const temp = mkdtempSync(resolve(scratch, "terraform-mutations-"));
const platform = `${process.platform === "win32" ? "windows" : process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
for (const [name, family] of Object.entries(families))
  if (
    (!process.env.INFRA_MUTATE_PROVIDER ||
      process.env.INFRA_MUTATE_PROVIDER === name) &&
    !existsSync(
      resolve(
        cache,
        "registry.terraform.io",
        family.namespace ?? "hashicorp",
        name,
        family.version,
        platform,
      ),
    )
  )
    throw new Error("Provider is not cached; run pnpm infra:validate first");
// scripts/infra-mutations.json plus one file per feature (scripts/infra-mutations-<feature>.json).
const mutations = readdirSync(resolve("scripts"))
  .filter((name) => /^infra-mutations(?:-[a-z0-9-]+)?\.json$/.test(name))
  .sort()
  .flatMap((name) =>
    JSON.parse(readFileSync(resolve("scripts", name), "utf8")),
  );
const providerOf = (item) => item.provider ?? "aws";
// INFRA_MUTATE_PROVIDER=google (aws or cloudflare) restricts the run to one provider family while iterating.
// INFRA_MUTATE_ID=<regular expression> further restricts it to the mutations whose id matches.
const selected = (item) =>
  (!process.env.INFRA_MUTATE_PROVIDER ||
    process.env.INFRA_MUTATE_PROVIDER === providerOf(item)) &&
  (!process.env.INFRA_MUTATE_ID ||
    new RegExp(process.env.INFRA_MUTATE_ID).test(item.id));
const moduleMutations = mutations.filter(
  (item) => item.module && selected(item),
);
const rootMutations = mutations.filter((item) => item.root && selected(item));
/** The generated reference to one of the store module's policy outputs. */
const storePolicy = (key) =>
  ["$", "{module.store.policies[", JSON.stringify(key), '["primary"]}'].join(
    "",
  );
function terraform(args, cwd) {
  const env = {
    ...process.env,
    TF_DATA_DIR: resolve(cwd, ".terraform"),
    TF_IN_AUTOMATION: "1",
    CHECKPOINT_DISABLE: "1",
  };
  delete env.TF_PLUGIN_CACHE_DIR;
  // Terraform sometimes exits before the provider plugin it started (seen on failing
  // mutations), leaving the provider orphaned. Run it in its own process group and
  // terminate whatever is left of that group once Terraform itself has exited.
  const result = spawnSync(
    "/bin/sh",
    [
      "-c",
      'set -m; "$@" </dev/null & child=$!; wait "$child"; status=$?; kill -TERM -"$child" 2>/dev/null; exit "$status"',
      "sh",
      "terraform",
      ...args,
    ],
    { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status === 127)
    throw new Error(`terraform could not be started: ${result.stderr}`);
  return result;
}
function prepare(component, label, provider = "aws") {
  const family = families[provider];
  // The module sits in `<label>/<provider>/<component>` so sibling modules it calls resolve.
  const parent = resolve(temp, label, provider);
  const target = resolve(parent, component);
  mkdirSync(target, { recursive: true });
  cpSync(resolve(family.root, component), target, { recursive: true });
  copyChildren(
    family.root,
    component,
    parent,
    family.constraint,
    family.version,
  );
  const versions = resolve(target, "versions.tf");
  const source = readFileSync(versions, "utf8");
  if (!family.constraint.test(source))
    throw new Error(`Unexpected provider constraint for ${component}`);
  writeFileSync(
    versions,
    source.replace(family.constraint, `version = "= ${family.version}"`),
  );
  const init = terraform(
    [
      "init",
      "-backend=false",
      "-input=false",
      "-no-color",
      `-plugin-dir=${cache}`,
    ],
    target,
  );
  if (init.status !== 0)
    throw new Error(
      `Initialization failed for ${component}: ${init.stderr} ${init.stdout}`,
    );
  return target;
}
// The stateful Cloudflare modules whose production resources must refuse destruction.
const cloudflareProtected = new Set(["d1", "r2", "r2-data-catalog"]);
const cloudflareModuleProtects = (component, target) =>
  cloudflareProtected.has(component) ? cloudflareProtection(target) : [];
function runShape(target, component, provider = "aws") {
  const fixture = resolve(target, "tests", "shapes.tftest.hcl");
  writeFileSync(
    fixture,
    shapeFixture(
      readFileSync(resolve(target, "tests", "contract.tftest.hcl"), "utf8"),
    ),
  );
  const run = terraform(
    [
      "test",
      "-json",
      "-verbose",
      "-no-color",
      "-filter=tests/shapes.tftest.hcl",
    ],
    target,
  );
  if (run.status !== 0) return { available: false, differs: false };
  const value = capturedShape(run.stdout, component);
  try {
    checkShape(component, value, provider);
    return { available: true, differs: false };
  } catch {
    return { available: true, differs: true };
  }
}
try {
  const build = spawnSync("pnpm", ["build"], { stdio: "inherit" });
  if (build.status !== 0) throw new Error("Workspace build failed");
  const { prepareRoot } = await import("./infra-roots.mjs");
  const { prepareGcpRoot } = await import("./infra-gcp-roots.mjs");
  const { prepareCloudflareRoot } = await import(
    "./infra-cloudflare-roots.mjs"
  );
  const baselines = [
    ...new Set(
      moduleMutations.map((item) => `${providerOf(item)}/${item.module}`),
    ),
  ];
  for (const entry of baselines) {
    const [provider, component] = entry.split("/");
    const target = prepare(
      component,
      `baseline-${provider}-${component}`,
      provider,
    );
    const validated = terraform(["validate", "-no-color"], target);
    const tested = terraform(
      ["test", "-no-color", "-filter=tests/contract.tftest.hcl"],
      target,
    );
    if (component === "dynamodb" && !dynamoMetadataProtection(target))
      throw new Error("DynamoDB metadata protection baseline failed");
    if (component === "static-site" && staticSiteContract(target).length)
      throw new Error(
        `Static site contract baseline failed: ${staticSiteContract(target)}`,
      );
    if (
      ["alb-lambda-target", "lambda-app"].includes(component) &&
      albTargetContract(target).length
    )
      throw new Error(
        `ALB target contract baseline failed: ${albTargetContract(target)}`,
      );
    if (component === "elasticache" && elasticacheContract(target).length)
      throw new Error(
        `ElastiCache contract baseline failed: ${elasticacheContract(target)}`,
      );
    if (component === "memorydb" && memorydbContract(target).length)
      throw new Error(
        `MemoryDB contract baseline failed: ${memorydbContract(target)}`,
      );
    if (
      provider === "aws" &&
      component === "private-network" &&
      privateNetworkContract(target).length
    )
      throw new Error(
        `Private network contract baseline failed: ${privateNetworkContract(target)}`,
      );
    if (
      provider === "google" &&
      component === "private-network" &&
      googlePrivateNetworkContract(target).length
    )
      throw new Error(
        `Google private network contract baseline failed: ${googlePrivateNetworkContract(target)}`,
      );
    if (component === "memorystore" && memorystoreContract(target).length)
      throw new Error(
        `Memorystore contract baseline failed: ${memorystoreContract(target)}`,
      );
    if (
      provider === "cloudflare" &&
      cloudflareModuleProtects(component, target).length
    )
      throw new Error(
        `Cloudflare protection baseline failed for ${component}: ${cloudflareModuleProtects(component, target)}`,
      );
    if (provider === "google" && googleRoleContract(target).length)
      throw new Error(
        `Google role contract baseline failed for ${component}: ${googleRoleContract(target)}`,
      );
    if (validated.status !== 0 || tested.status !== 0)
      throw new Error(
        `Baseline failed for ${component}: ${tested.stdout} ${tested.stderr} ${validated.stderr}`,
      );
    const actual = runShape(target, component, provider);
    if (!actual.available || actual.differs)
      throw new Error(`Baseline output shape failed for ${component}`);
    console.log(`baseline ${entry}: passed`);
  }
  const failures = [];
  for (const mutation of moduleMutations) {
    const provider = providerOf(mutation);
    const target = prepare(mutation.module, mutation.id, provider);
    const file = resolve(target, mutation.file);
    const source = readFileSync(file, "utf8");
    if (source.split(mutation.find).length !== 2)
      throw new Error(`${mutation.id} must match exactly once`);
    writeFileSync(file, source.replace(mutation.find, mutation.replace));
    const validation = terraform(["validate", "-no-color"], target);
    const tests = terraform(
      ["test", "-no-color", "-filter=tests/contract.tftest.hcl"],
      target,
    );
    const result = runShape(target, mutation.module, provider);
    const caught = [
      validation.status !== 0 ? "validate" : "",
      tests.status !== 0 ? "tests" : "",
      result.differs ? "shape" : "",
      mutation.module === "dynamodb" && !dynamoMetadataProtection(target)
        ? "source"
        : "",
      mutation.module === "static-site" && staticSiteContract(target).length
        ? "source"
        : "",
      ["alb-lambda-target", "lambda-app"].includes(mutation.module) &&
      albTargetContract(target).length
        ? "source"
        : "",
      mutation.module === "elasticache" && elasticacheContract(target).length
        ? "source"
        : "",
      mutation.module === "memorydb" && memorydbContract(target).length
        ? "source"
        : "",
      provider === "aws" &&
      mutation.module === "private-network" &&
      privateNetworkContract(target).length
        ? "source"
        : "",
      provider === "google" &&
      mutation.module === "private-network" &&
      googlePrivateNetworkContract(target).length
        ? "source"
        : "",
      mutation.module === "memorystore" && memorystoreContract(target).length
        ? "source"
        : "",
      provider === "google" && googleRoleContract(target).length
        ? "source"
        : "",
      provider === "cloudflare" &&
      cloudflareModuleProtects(mutation.module, target).length
        ? "source"
        : "",
    ].filter(Boolean);
    console.log(
      `${mutation.id}: ${caught.length ? caught.join(", ") : "MISSED"}`,
    );
    if (!caught.length) failures.push(mutation.id);
  }
  for (const mutation of rootMutations) {
    const provider = providerOf(mutation);
    const prepareFor = {
      google: prepareGcpRoot,
      cloudflare: prepareCloudflareRoot,
      aws: prepareRoot,
    }[provider];
    const target = prepareFor(
      resolve(temp, mutation.id),
      mutation.root,
      families[provider].version,
    );
    const init = terraform(
      [
        "init",
        "-backend=false",
        "-input=false",
        "-no-color",
        `-plugin-dir=${cache}`,
      ],
      target,
    );
    if (init.status !== 0)
      throw new Error(`Root init failed: ${init.stdout} ${init.stderr}`);
    const baseline = terraform(["test", "-no-color"], target);
    if (baseline.status !== 0)
      throw new Error(
        `Root baseline failed: ${baseline.stdout} ${baseline.stderr}`,
      );
    const path = resolve(target, "main.tf.json");
    const main = JSON.parse(readFileSync(path, "utf8"));
    const platform = main.module.platform;
    // [shared binding name, the owner's secret (bootstrap's), the named role's secret, its binding
    // name] of a per-role database user root, for the engine the operation prefix names.
    const roleSecret = (operation, role) => {
      const engine = operation.startsWith("mysql-") ? "MYSQL" : "POSTGRES";
      const shared = `ERRTRAQ_${engine}_SECRET`;
      const name = role ? `${shared}_${role}` : undefined;
      const secrets = platform.functions.bootstrap.secrets;
      return [shared, secrets[shared], name && secrets[name], name];
    };
    switch (mutation.operation) {
      case "rate-drop-api-kv-policy":
      case "rate-drop-record-kv-policy":
      case "rate-drop-kv-policy": {
        const role =
          mutation.operation === "rate-drop-api-kv-policy"
            ? "api"
            : mutation.operation === "rate-drop-record-kv-policy"
              ? "record"
              : "consumer";
        const policies = platform.functions[role].policies;
        const index = policies.findIndex((p) => p.includes("module.kv"));
        if (index < 0) throw new Error("KV policy mutation target missing");
        policies.splice(index, 1);
        break;
      }
      case "rate-drop-project-read-policy": {
        const policies = platform.functions.consumer.policies;
        const index = policies.findIndex((p) => p.includes("module.store"));
        if (index < 0) throw new Error("Store policy mutation target missing");
        policies.splice(index, 1);
        break;
      }
      case "rate-drop-store-binding":
        delete platform.functions.consumer.environment.ERRTRAQ_STORE_TABLE;
        break;
      case "rate-add-record-store-policy-to-consumer":
        platform.functions.consumer.policies.push(
          ...platform.functions.record.policies.filter((p) =>
            p.includes("module.store"),
          ),
        );
        break;
      case "rate-drop-kv-binding":
        delete platform.functions.consumer.environment.ERRTRAQ_KV_TABLE;
        break;
      case "rate-drop-api-kv-binding":
        delete platform.functions.api.environment.ERRTRAQ_KV_TABLE;
        break;
      case "rate-add-api-kv-binding":
        platform.functions.api.environment.ERRTRAQ_KV_TABLE =
          platform.functions.ingest.environment.ERRTRAQ_KV_TABLE;
        break;
      case "rate-drop-record-kv-binding":
        delete platform.functions.record.environment.ERRTRAQ_KV_TABLE;
        break;
      case "rate-add-kv-to-record":
        platform.functions.record.environment.ERRTRAQ_KV_TABLE =
          platform.functions.ingest.environment.ERRTRAQ_KV_TABLE;
        break;
      case "bootstrap-admin-to-runtime": {
        // The administrator secret reaches a runtime function (binding and read grant).
        const admin = platform.functions.bootstrap.secrets;
        const name = Object.keys(admin).find((key) =>
          key.endsWith("ADMIN_SECRET"),
        );
        if (!name) throw new Error("Admin secret mutation target missing");
        platform.functions.ingest.secrets[name] = admin[name];
        platform.functions.ingest.secret_reads.push(admin[name]);
        break;
      }
      // Per-role database users: a function's own credential and nothing else. The Postgres and
      // MySQL secret modes name their bindings alike (ERRTRAQ_<ENGINE>_SECRET[_<ROLE>]).
      case "pg-secret-owner-to-ingest":
      case "mysql-secret-owner-to-ingest": {
        const [shared, owner] = roleSecret(mutation.operation);
        if (!owner) throw new Error("Owner secret mutation target missing");
        platform.functions.ingest.secrets[shared] = owner;
        platform.functions.ingest.secret_reads.push(owner);
        break;
      }
      case "pg-secret-owner-read-for-ingest":
      case "mysql-secret-owner-read-for-ingest": {
        const [, owner] = roleSecret(mutation.operation);
        if (!owner) throw new Error("Owner secret mutation target missing");
        platform.functions.ingest.secret_reads.push(owner);
        break;
      }
      case "pg-secret-other-role-read-for-ingest":
      case "mysql-secret-other-role-read-for-ingest": {
        const [, , other] = roleSecret(mutation.operation, "API");
        if (!other)
          throw new Error("Other role secret mutation target missing");
        platform.functions.ingest.secret_reads.push(other);
        break;
      }
      case "pg-secret-other-role-env-to-ingest":
      case "mysql-secret-other-role-env-to-ingest": {
        const [, , other, name] = roleSecret(mutation.operation, "API");
        if (!other)
          throw new Error("Other role secret mutation target missing");
        platform.functions.ingest.secrets[name] = other;
        break;
      }
      case "pg-secret-drop-own-read":
      case "mysql-secret-drop-own-read":
        platform.functions.ingest.secret_reads = [];
        break;
      case "pg-secret-bootstrap-drops-role":
      case "mysql-secret-bootstrap-drops-role": {
        const [, , other, name] = roleSecret(mutation.operation, "CRON");
        if (!other) throw new Error("Role secret mutation target missing");
        delete platform.functions.bootstrap.secrets[name];
        break;
      }
      case "pg-iam-ingest-owner-policy":
      case "pg-iam-ingest-other-role-policy": {
        const replacement =
          mutation.operation === "pg-iam-ingest-owner-policy"
            ? storePolicy("write")
            : storePolicy("role-api");
        const policies = platform.functions.ingest.policies;
        const index = policies.findIndex((p) => p.includes("module.store"));
        if (index < 0) throw new Error("Store policy mutation target missing");
        policies[index] = replacement;
        break;
      }
      case "pg-iam-add-other-role-policy":
        platform.functions.ingest.policies.push(storePolicy("role-api"));
        break;
      case "pg-iam-bootstrap-role-policy": {
        const policies = platform.functions.bootstrap.policies;
        for (const [index, p] of policies.entries())
          if (p.includes("module.store"))
            policies[index] = storePolicy("role-cron");
        break;
      }
      case "pg-iam-drop-role-user":
        delete platform.functions.ingest.environment
          .ERRTRAQ_POSTGRES_USER_INGEST;
        break;
      case "pg-iam-owner-user-to-ingest":
        platform.functions.ingest.environment.ERRTRAQ_POSTGRES_USER =
          platform.functions.bootstrap.environment.ERRTRAQ_POSTGRES_USER;
        break;
      case "pg-iam-other-role-user-to-ingest":
        platform.functions.ingest.environment.ERRTRAQ_POSTGRES_USER_API =
          platform.functions.api.environment.ERRTRAQ_POSTGRES_USER_API;
        break;
      case "bootstrap-drop-admin-binding": {
        const secrets = platform.functions.bootstrap.secrets;
        const name = Object.keys(secrets).find((key) =>
          key.endsWith("ADMIN_SECRET"),
        );
        if (!name) throw new Error("Admin secret mutation target missing");
        delete secrets[name];
        break;
      }
      case "bootstrap-drop-secret-name":
        delete platform.bootstrap_secret_name;
        break;
      case "bootstrap-drop-store-policy": {
        const policies = platform.functions.bootstrap.policies;
        const index = policies.findIndex((p) => p.includes("module.store"));
        if (index < 0) throw new Error("Store policy mutation target missing");
        policies.splice(index, 1);
        break;
      }
      case "bootstrap-add-secret-name-to-ingest":
        platform.functions.ingest.environment.ERRTRAQ_BOOTSTRAP_SECRET_NAME =
          platform.bootstrap_secret_name;
        break;
      case "archive-grant-to-consumer":
        // The consumer receives an archive policy (the archive grants belong to the archive role).
        platform.functions.consumer.policies.push(
          ...platform.functions.archive.policies.filter((p) =>
            p.includes("module.archive"),
          ),
        );
        break;
      case "archive-drop-archive-policy": {
        const policies = platform.functions.archive.policies;
        const index = policies.findIndex((p) => p.includes("module.archive"));
        if (index < 0)
          throw new Error("Archive policy mutation target missing");
        policies.splice(index, 1);
        break;
      }
      case "archive-queue-to-consumer":
        platform.queue_triggers.archive_project.function_id = "consumer";
        break;
      case "archive-retention-to-cron":
        platform.cron_triggers.retention.function_id = "cron";
        break;
      case "archive-drop-image-uri":
        delete platform.image_uri;
        break;
      case "archive-binding-to-ingest":
        platform.functions.ingest.environment.ERRTRAQ_ARCHIVE_WAREHOUSE =
          platform.functions.archive.environment.ERRTRAQ_ARCHIVE_WAREHOUSE;
        break;
      case "drop-policy":
        platform.functions.ingest.policies.pop();
        break;
      case "wrong-function-policy":
        platform.functions.ingest.policies.push(
          platform.functions.api.policies.pop(),
        );
        break;
      case "drop-binding":
        delete platform.functions.ingest.environment[
          Object.keys(platform.functions.ingest.environment)[0]
        ];
        break;
      case "drop-trigger":
        delete platform.queue_triggers.shared;
        break;
      case "unescaped-literal": {
        const environment = platform.functions.ingest.environment;
        const key = Object.keys(environment).find(
          (item) => environment[item] === "https://example.test/$${literal}",
        );
        if (!key) throw new Error("Literal mutation target missing");
        environment[key] = "https://example.test/$" + "{literal}";
        break;
      }
      case "drop-function-alarm-topic":
        delete platform.alarm_topic_arn;
        break;
      case "drop-queue-alarm-topic":
        delete main.module.queue.alarm_topic_arn;
        break;
      case "drop-dlq":
        main.module.queue.physical_queues.record.dlq_enabled = false;
        break;
      case "gcp-record-unordered":
        platform.queue_triggers.record.ordered = false;
        break;
      case "gcp-drop-dlq":
        platform.queue_triggers.shared.dlq_enabled = false;
        break;
      case "gcp-consumer-public":
        platform.functions.consumer.public = true;
        break;
      case "gcp-ingest-private":
        platform.functions.ingest.public = false;
        break;
      case "gcp-drop-cron-trigger":
        delete platform.cron_triggers["bundle-cleanup"];
        break;
      case "gcp-cron-to-ingest":
        platform.cron_triggers["bundle-cleanup"].function_id = "ingest";
        break;
      case "gcp-queue-to-api":
        platform.queue_triggers.shared.function_id = "api";
        break;
      case "gcp-drop-audience":
        platform.oidc_audience = "other";
        break;
      case "gcp-drop-store-policy": {
        const policies = platform.functions.consumer.policies;
        const index = policies.findIndex((p) => p.includes("module.store"));
        if (index < 0) throw new Error("Store policy mutation target missing");
        policies.splice(index, 1);
        break;
      }
      case "gcp-record-gets-ingest-policy":
        platform.functions.record.policies.push(
          ...platform.functions.ingest.policies.filter((p) =>
            p.includes("module.kv"),
          ),
        );
        break;
      case "gcp-drop-kv-policy": {
        const policies = platform.functions.ingest.policies;
        const before = policies.length;
        platform.functions.ingest.policies = policies.filter(
          (p) => !p.includes("module.kv"),
        );
        if (platform.functions.ingest.policies.length === before)
          throw new Error("KV policy mutation target missing");
        break;
      }
      // KV slice 5: exactly the services that hold the KV use Direct VPC egress.
      case "gcp-vpc-drop-from-holder":
        if (platform.functions.ingest.vpc === false)
          throw new Error("VPC mutation target missing");
        platform.functions.ingest.vpc = false;
        break;
      case "gcp-vpc-attach-notifier":
        if (platform.functions.notifier?.vpc !== false)
          throw new Error("VPC mutation target missing");
        delete platform.functions.notifier.vpc;
        break;
      case "gcp-vpc-network-literal":
        platform.vpc_network = "other-network";
        break;
      case "gcp-drop-ca-binding":
        if (!platform.functions.ingest.environment.ERRTRAQ_KV_REDIS_CA)
          throw new Error("CA binding mutation target missing");
        delete platform.functions.ingest.environment.ERRTRAQ_KV_REDIS_CA;
        break;
      case "gcp-drop-store-binding":
        delete platform.functions.api.environment.ERRTRAQ_STORE_DATABASE;
        break;
      case "cf-drop-d1-binding":
        delete platform.functions.ingest.d1.ERRTRAQ_KV_D1;
        break;
      case "cf-drop-r2-binding":
        delete platform.functions.consumer.r2.ERRTRAQ_BLOB_R2;
        break;
      case "cf-archive-bucket-to-consumer":
        // The archive warehouse bucket reaches a Worker that has no archive role.
        platform.functions.consumer.r2.ERRTRAQ_ARCHIVE_R2 =
          platform.functions.archive.r2.ERRTRAQ_ARCHIVE_R2;
        break;
      case "cf-drop-queue-binding":
        delete platform.functions.cron.queues.ERRTRAQ_QUEUE_INGEST;
        break;
      case "cf-drop-variable":
        delete platform.functions.ingest.vars.ERRTRAQ_INGEST_RATE_LIMIT;
        break;
      case "cf-drop-public-url":
        delete platform.functions.api.vars.ERRTRAQ_PUBLIC_INGEST_URL;
        break;
      case "cf-drop-secret-name":
        platform.functions.api.secret_names = [];
        break;
      case "cf-secret-name-to-consumer":
        platform.functions.consumer.secret_names = [
          ...platform.functions.api.secret_names,
        ];
        break;
      case "cf-drop-consumer":
        delete platform.queue_consumers.archive_project;
        break;
      case "cf-consumer-to-cron":
        platform.queue_consumers.ingest.function_id = "cron";
        break;
      case "cf-consumer-drop-dlq":
        platform.queue_consumers.ingest.dlq_name = null;
        break;
      case "cf-consumer-batch-size":
        platform.queue_consumers.ingest.batch_size = 1;
        break;
      case "cf-consumer-retries":
        platform.queue_consumers.ingest.max_retries = 0;
        break;
      case "cf-drop-cron-script":
        delete platform.cron_schedules.archive;
        break;
      case "cf-retention-to-cron":
        platform.cron_schedules.cron.push("15 * * * *");
        break;
      case "cf-drop-cron-schedule":
        platform.cron_schedules.cron.pop();
        break;
      case "cf-cron-to-api":
        platform.cron_schedules.api = ["*/5 * * * *"];
        break;
      case "cf-consumer-workers-dev":
        platform.functions.consumer.exposure = {
          kind: "workers_dev",
          subdomain: "example",
        };
        break;
      case "cf-api-unexposed":
        platform.functions.api.exposure = { kind: "none" };
        break;
      case "cf-api-hostname":
        platform.functions.api.exposure.hostname = "other.example.com";
        break;
      case "cf-artifact-swap":
        platform.functions.ingest.artifact = platform.functions.api.artifact;
        break;
      case "cf-script-name":
        platform.name = "other";
        break;
      case "cf-ui-drop-assets":
        platform.functions.api.assets = null;
        break;
      case "cf-ui-spa-fallback":
        platform.functions.api.assets.not_found_handling =
          "single-page-application";
        break;
      case "cf-ui-run-worker-first":
        platform.functions.api.assets.run_worker_first = ["/api"];
        break;
      case "cf-ui-drop-headers":
        platform.functions.api.assets.headers = "";
        break;
      case "cf-ui-drop-auth":
        platform.auth_config = null;
        break;
      case "cf-ui-drop-cors":
        platform.api_cors_origins = null;
        break;
      case "cf-ui-assets-to-ingest":
        platform.functions.ingest.assets = platform.functions.api.assets;
        break;
      case "cf-erasure-drop-secret":
        platform.functions.cron.secret_names =
          platform.functions.cron.secret_names.slice(1);
        break;
      case "cf-erasure-secret-to-ingest":
        platform.functions.ingest.secret_names = [
          ...platform.functions.cron.secret_names,
        ];
        break;
      case "issuer-drop-signing-policy":
        platform.functions.issuer.policies = [];
        break;
      case "issuer-signing-policy-to-api":
        // The kms:Sign grant reaches a function that is not the issuer.
        platform.functions.api.policies.push(
          ...platform.functions.issuer.policies,
        );
        break;
      case "issuer-key-id-to-api":
        platform.functions.api.environment.ERRTRAQ_SIGNER_KEY_ID =
          platform.functions.issuer.environment.ERRTRAQ_SIGNER_KEY_ID;
        break;
      case "issuer-drop-config":
        delete platform.issuer_config;
        break;
      case "issuer-drop-jwks":
        platform.auth_config.issuers[0].jwks = { keys: [] };
        break;
      case "gcp-issuer-drop-key-binding":
        platform.functions.issuer.policies = [];
        break;
      case "gcp-issuer-key-binding-to-api":
        platform.functions.api.policies.push(
          ...platform.functions.issuer.policies,
        );
        break;
      case "gcp-issuer-key-version-to-api":
        platform.functions.api.environment.ERRTRAQ_SIGNER_KEY_VERSION =
          platform.functions.issuer.environment.ERRTRAQ_SIGNER_KEY_VERSION;
        break;
      case "gcp-issuer-private":
        platform.functions.issuer.public = false;
        break;
      // R2b, the Cloud Run release role: only the release service writes bundles to the bucket, and
      // it is public (CI sends a Bearer token) while the API service sits behind IAP.
      case "gcp-release-blob-write-to-api":
        platform.functions.api.policies.push(
          ["$", '{module.blob.policies["write"]["primary"]}'].join(""),
        );
        break;
      case "gcp-release-drop-blob-write":
        platform.functions.release.policies =
          platform.functions.release.policies.filter(
            (policy) => !policy.includes('blob.policies["write"]'),
          );
        break;
      case "gcp-release-private":
        platform.functions.release.public = false;
        break;
      // M7g2b, the Cloud Run archive role: the warehouse write grant stays with the archive service,
      // the planner stays on it, and the archive service is never public.
      case "gcp-archive-api-write":
        platform.functions.api.policies.push(
          ["$", '{module.archive.policies["write"]["primary"]}'].join(""),
        );
        break;
      case "gcp-archive-planner-to-cron":
        platform.cron_triggers["archive-planner"].function_id = "cron";
        break;
      case "gcp-archive-public":
        platform.functions.archive.public = true;
        break;
      case "cf-issuer-drop-secret":
        platform.functions.issuer.secret_names = [];
        break;
      case "cf-issuer-secret-to-api":
        // The signing key's secret is declared on a Worker that is not the issuer.
        platform.functions.api.secret_names = [
          ...platform.functions.api.secret_names,
          ...platform.functions.issuer.secret_names,
        ];
        break;
      case "cf-issuer-unexposed":
        platform.functions.issuer.exposure = { kind: "none" };
        break;
      case "cf-issuer-d1-binding":
        platform.functions.issuer.d1 = { ...platform.functions.api.d1 };
        break;
      default:
        throw new Error(`Unknown root mutation ${mutation.operation}`);
    }
    writeFileSync(path, `${JSON.stringify(main, null, 2)}\n`);
    const validation = terraform(["validate", "-no-color"], target);
    const tests = terraform(["test", "-no-color"], target);
    const caught = [
      validation.status !== 0 ? "validate" : "",
      tests.status !== 0 ? "tests" : "",
    ].filter(Boolean);
    console.log(
      `${mutation.id}: ${caught.length ? caught.join(", ") : "MISSED"}`,
    );
    if (!caught.length) failures.push(mutation.id);
  }
  if (failures.length)
    throw new Error(`Mutations not detected: ${failures.join(", ")}`);
  console.log(
    `All ${moduleMutations.length} module and ${rootMutations.length} generated-root mutations detected.`,
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
