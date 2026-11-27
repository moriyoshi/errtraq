import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main, ok } from "./lib.mjs";
import { pushDelivers } from "./push.mjs";
import { buildEnvelope } from "./sdk-e2e.mjs";

/**
 * The Cloud SQL half of G8 run 2. Everything here is read through the Cloud SQL Admin, Resource
 * Manager and errtraq APIs from the operator machine: a database login itself can only be observed
 * indirectly (through the deployed functions, so "the event was recorded and read back" is the
 * evidence that the `sqlservice.login` scope was honoured, the IAM login and the grants work, and
 * on private IP that the certificate verified). Steps: `instance`, `users`, `databases`,
 * `bindings`, `ca` (writes the server CA and an env file for variant B), `app`, `expiry`.
 */
export const probe = {
  name: "sql",
  description:
    "Cloud SQL instance settings, IAM users and bindings, application-level login, token expiry",
  run,
};

export const FUNCTIONS = [
  "ingest",
  "api",
  "consumer",
  "record",
  "cron",
  "bootstrap",
];
const SQL = "https://sqladmin.googleapis.com/v1";

const variantOf = (ctx) =>
  ctx.flags.variant === "private-ip" ? "private-ip" : "socket";

function instancePath(ctx) {
  const { project, sqlInstance } = ctx.config;
  if (!sqlInstance)
    throw new Error("Set --sql-instance or ERRTRAQ_GCP_SQL_INSTANCE");
  return `${SQL}/projects/${project}/instances/${sqlInstance}`;
}

/** The IAM database user of a function service account: the email without `.gserviceaccount.com`. */
export const iamUserName = (ctx, fn) =>
  ctx.names.serviceAccount(fn).replace(/\.gserviceaccount\.com$/, "");

export async function instanceChecks(ctx) {
  const { report, config } = ctx;
  const response = await ctx.http("GET", instancePath(ctx));
  if (
    !report.check(
      "the instance is readable",
      ok(response),
      `status ${response.status}`,
    )
  )
    return;
  const instance = response.json;
  const settings = instance.settings ?? {};
  const flags = settings.databaseFlags ?? [];
  const ip = settings.ipConfiguration ?? {};
  report.check(
    "PostgreSQL instance, running, in the configured region",
    String(instance.databaseVersion).startsWith("POSTGRES") &&
      instance.state === "RUNNABLE" &&
      instance.region === config.region,
    () =>
      `${instance.databaseVersion}, ${instance.state}, region ${instance.region === config.region ? "matches" : "differs"}`,
  );
  report.check(
    "IAM database authentication is on",
    flags.some(
      (flag) =>
        flag.name === "cloudsql.iam_authentication" && flag.value === "on",
    ),
    "flag cloudsql.iam_authentication",
  );
  const wantedTier = String(ctx.flags.tier ?? "db-f1-micro");
  report.check(
    `the tier is ${wantedTier} (smallest shared core)`,
    settings.tier === wantedTier,
    `tier ${settings.tier}, edition ${settings.edition ?? "unset"}`,
  );
  report.check(
    "no backups and no point-in-time recovery",
    settings.backupConfiguration?.enabled !== true &&
      settings.backupConfiguration?.pointInTimeRecoveryEnabled !== true,
    "backup configuration",
  );
  report.check(
    "no authorized networks",
    (ip.authorizedNetworks ?? []).length === 0,
    () => `${(ip.authorizedNetworks ?? []).length} entries`,
  );
  const variant = variantOf(ctx);
  if (variant === "socket")
    report.check(
      "variant A: public IP enabled (Cloud Run reaches it through the built-in proxy)",
      ip.ipv4Enabled === true,
      `ipv4Enabled ${ip.ipv4Enabled}`,
    );
  else
    report.check(
      "variant B: the instance has a private network and a private address",
      typeof ip.privateNetwork === "string" &&
        (instance.ipAddresses ?? []).some((item) => item.type === "PRIVATE"),
      `privateNetwork ${ip.privateNetwork ? "set" : "unset"}`,
    );
  report.info("server CA mode", String(ip.serverCaMode ?? "not reported"));
  report.info(
    "public IP",
    `${ip.ipv4Enabled === true ? "enabled" : "disabled"}; SSL mode ${ip.sslMode ?? "unset"}`,
  );
}

export async function userChecks(ctx) {
  const { report } = ctx;
  const response = await ctx.http("GET", `${instancePath(ctx)}/users`);
  if (
    !report.check(
      "the instance users are listable",
      ok(response),
      `status ${response.status}`,
    )
  )
    return;
  const users = response.json?.items ?? [];
  const iam = new Map(
    users
      .filter((user) => user.type === "CLOUD_IAM_SERVICE_ACCOUNT")
      .map((user) => [user.name, user]),
  );
  const wanted = FUNCTIONS.map((fn) => iamUserName(ctx, fn));
  const missing = wanted.filter((name) => !iam.has(name));
  report.check(
    "one IAM service account database user per function",
    missing.length === 0,
    () => `${missing.length} of ${wanted.length} missing`,
  );
  const stray = [...iam.keys()].filter((name) => !wanted.includes(name));
  report.check(
    "no other IAM database user",
    stray.length === 0,
    () => `${stray.length} unexpected`,
  );
  const builtIn = users.filter(
    (user) => !user.type || user.type === "BUILT_IN",
  );
  report.info(
    "built-in users",
    `${builtIn.length} (the administrator for the bootstrap role, plus the default one)`,
  );
}

export async function databaseChecks(ctx) {
  const response = await ctx.http("GET", `${instancePath(ctx)}/databases`);
  const names = (response.json?.items ?? []).map((item) => item.name);
  ctx.report.check(
    "the application database exists",
    ok(response) && names.includes(ctx.config.sqlDatabase),
    () => `status ${response.status}, ${names.length} database(s)`,
  );
}

const INSTANCE_CONDITION = (ctx) =>
  `projects/${ctx.config.project}/instances/${ctx.config.sqlInstance}`;

/** The instance condition on `roles/cloudsql.instanceUser` and (socket only) `roles/cloudsql.client`. */
export async function bindingChecks(ctx) {
  const { report, config, names } = ctx;
  const response = await ctx.http(
    "POST",
    `https://cloudresourcemanager.googleapis.com/v1/projects/${config.project}:getIamPolicy`,
    { json: { options: { requestedPolicyVersion: 3 } } },
  );
  if (
    !report.check(
      "the project IAM policy is readable",
      ok(response),
      `status ${response.status}`,
    )
  )
    return;
  const variant = variantOf(ctx);
  const bindings = response.json?.bindings ?? [];
  const held = (member, role) =>
    bindings.filter(
      (binding) =>
        binding.role === role && (binding.members ?? []).includes(member),
    );
  const conditioned = (binding) => {
    const expression = binding.condition?.expression ?? "";
    return (
      expression.includes(INSTANCE_CONDITION(ctx)) &&
      expression.includes("sqladmin.googleapis.com/Instance")
    );
  };
  const problems = [];
  for (const fn of FUNCTIONS) {
    const member = `serviceAccount:${names.serviceAccount(fn)}`;
    const login = held(member, "roles/cloudsql.instanceUser");
    if (login.length !== 1 || !conditioned(login[0]))
      problems.push(`${fn} instanceUser`);
    const client = held(member, "roles/cloudsql.client");
    if (
      variant === "socket" &&
      (client.length !== 1 || !conditioned(client[0]))
    )
      problems.push(`${fn} client`);
    if (variant === "private-ip" && client.length > 0)
      problems.push(`${fn} client present on private IP`);
  }
  report.check(
    "every function holds the instance-conditioned Cloud SQL roles and nothing unconditioned",
    problems.length === 0,
    () => problems.join(", "),
  );
  const others = [names.pushServiceAccount, names.schedulerServiceAccount]
    .map((email) => `serviceAccount:${email}`)
    .flatMap((member) =>
      bindings.filter(
        (binding) =>
          /^roles\/cloudsql\./.test(binding.role) &&
          (binding.members ?? []).includes(member),
      ),
    );
  report.check(
    "the push and Scheduler accounts hold no Cloud SQL role",
    others.length === 0,
    () => `${others.length} binding(s)`,
  );
  report.info(
    "condition effectiveness",
    "a wrong instance in the condition cannot be tested from outside; a working login of every function is the positive evidence (step app)",
  );
}

/**
 * Writes the server CA (public) and an env file for the private IP variant to the git-ignored state
 * directory. The env file holds the private address, so it is never printed.
 */
export async function caStep(ctx) {
  const { report } = ctx;
  const response = await ctx.http(
    "GET",
    `${instancePath(ctx)}/connectSettings`,
  );
  const cert = response.json?.serverCaCert?.cert;
  if (
    !report.check(
      "the server CA certificate is readable",
      ok(response) &&
        typeof cert === "string" &&
        cert.includes("-----BEGIN CERTIFICATE-----"),
      `status ${response.status}`,
    )
  )
    return;
  const instance = await ctx.http("GET", instancePath(ctx));
  const mode = instance.json?.settings?.ipConfiguration?.serverCaMode;
  if (!ok(instance) || typeof mode !== "string" || !mode) {
    report.fail("the server CA mode is readable", `status ${instance.status}`);
    return;
  }
  const dnsName = String(response.json.dnsName ?? "").replace(/\.$/, "");
  const privateIp = (response.json.ipAddresses ?? []).find(
    (item) => item.type === "PRIVATE",
  )?.ipAddress;
  if (privateIp) ctx.addSecret(privateIp, "<ip>");
  const directory = resolve(ctx.config.stateDir);
  const caFile = resolve(directory, "sql-server-ca.pem");
  const envFile = resolve(directory, "sql.env");
  const write =
    ctx.deps.writeState ??
    (async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    });
  await write(caFile, cert);
  // A per-instance CA certificate does not name the address or the DNS name, so the adapter pins
  // the CA and skips the hostname comparison; a shared CA carries the instance DNS name in the SAN.
  const useName = mode === "GOOGLE_MANAGED_CAS_CA" && dnsName;
  const lines = [`export ERRTRAQ_GCP_SQL_SERVER_CA_FILE=${caFile}`];
  if (privateIp) lines.push(`export ERRTRAQ_GCP_SQL_PRIVATE_IP=${privateIp}`);
  lines.push(
    useName
      ? `export ERRTRAQ_GCP_SQL_SERVER_NAME=${dnsName}`
      : "unset ERRTRAQ_GCP_SQL_SERVER_NAME",
  );
  await write(envFile, `${lines.join("\n")}\n`);
  report.pass(
    "server CA and env file written to the state directory",
    `mode ${mode || "not reported"}, private address ${privateIp ? "present" : "absent"}, DNS name ${dnsName ? "present" : "absent"}`,
  );
  if (mode === "GOOGLE_MANAGED_CAS_CA" && !dnsName)
    report.fail(
      "shared server CA without a DNS name",
      "the adapter would have no name to verify; do not use serverName",
    );
}

/** An event through ingest and consumer (and the record function) is read back through the API. */
export async function appStep(ctx) {
  await pushDelivers(ctx);
}

/**
 * Token expiry against pooled connections: keep issuing events and API reads for `--minutes`
 * (default 75, past the one-hour token lifetime) every `--interval` seconds (default 300, inside
 * Cloud Run's idle window so the same instances keep serving), and require every round to be
 * recorded and read back.
 */
export async function expiryStep(ctx) {
  const { report, clock } = ctx;
  const minutes = Number(ctx.flags.minutes ?? 75);
  const interval = Number(ctx.flags.interval ?? 300) * 1000;
  if (!(minutes > 0) || !(interval > 0))
    throw new Error("--minutes and --interval must be positive");
  const boot = await ctx.bootstrap();
  const ingest = await ctx.url("ingest");
  const api = await ctx.url("api");
  const started = clock.now();
  let rounds = 0;
  const failures = [];
  for (let round = 0; ; round++) {
    const roundStart = clock.now();
    // The soak outlives the API JWT, so each round mints its own; the token under test is the
    // services' database token, not this one.
    const token = await ctx.apiToken();
    const text = `g8 sql expiry ${ctx.config.runId} ${round}`;
    const sent = await ctx.http(
      "POST",
      `${ingest}/api/${boot.projectId}/envelope/?sentry_key=${boot.publicKey}`,
      {
        token: "none",
        body: buildEnvelope(randomBytes(16).toString("hex"), text),
      },
    );
    let found = false;
    if (ok(sent)) {
      try {
        found = Boolean(
          await ctx.poll(
            `round ${round} recorded`,
            async () =>
              (
                await ctx.http(
                  "GET",
                  `${api}/api/0/projects/${ctx.config.org}/${ctx.config.projectSlug}/issues/?limit=100`,
                  { token },
                )
              ).json?.find((item) => String(item.title).includes(text)),
            { timeoutMs: 180_000, intervalMs: 3000 },
          ),
        );
      } catch {
        found = false;
      }
    }
    rounds++;
    const elapsedMin = Math.round((clock.now() - started) / 60_000);
    if (!found) failures.push(`round ${round} at minute ${elapsedMin}`);
    report.info(
      `round ${round}`,
      `minute ${elapsedMin}, ${found ? "recorded and read back" : `FAILED (ingest ${sent.status})`}`,
    );
    if (clock.now() - started >= minutes * 60_000) break;
    await clock.sleep(Math.max(1000, interval - (clock.now() - roundStart)));
  }
  report.check(
    `every event over ${minutes} minutes was recorded and read back (token lifetime exceeded)`,
    failures.length === 0 && (minutes < 60 || rounds > 1),
    () => `${rounds} rounds, failures: ${failures.join("; ") || "none"}`,
  );
}

async function run(ctx) {
  const steps = {
    instance: instanceChecks,
    users: userChecks,
    databases: databaseChecks,
    bindings: bindingChecks,
    ca: caStep,
    app: appStep,
    expiry: expiryStep,
  };
  const selected = String(
    ctx.flags.only ?? "instance,users,databases,bindings,ca,app",
  ).split(",");
  for (const name of selected) if (steps[name]) await steps[name](ctx);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main([probe]));
