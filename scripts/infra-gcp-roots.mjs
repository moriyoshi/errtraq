import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deriveDeployment, resolveStack } from "../packages/core/dist/index.js";
import {
  generate,
  renderInfraValue,
} from "../packages/infra-gen/dist/index.js";

/**
 * Generated Google roots for `pnpm infra:validate` and `pnpm infra:mutate`. The example stacks take
 * the project, region and instance from the environment (no defaults, GCP_PLAN D7), so placeholders
 * are set before they load.
 */
process.env.ERRTRAQ_GCP_PROJECT = "example-project";
process.env.ERRTRAQ_GCP_REGION = "europe-west1";
process.env.ERRTRAQ_GCP_SQL_INSTANCE = "example-sql";
process.env.ERRTRAQ_GCP_OPERATOR_MEMBER = "user:operator@example.com";
process.env.ERRTRAQ_GCP_CATALOG_IMAGE = `europe-west1-docker.pkg.dev/example-project/errtraq/lakekeeper-firestore@sha256:${"b".repeat(64)}`;
process.env.ERRTRAQ_GCP_NETWORK = "errtraq-vpc";
process.env.ERRTRAQ_GCP_SUBNETWORK = "errtraq-run";
process.env.ERRTRAQ_GCP_MEMORYSTORE_INSTANCE = "existing-kv";
process.env.ERRTRAQ_GCP_MEMORYSTORE_HOST = "10.0.0.5";
process.env.ERRTRAQ_GCP_MEMORYSTORE_CA_PEM =
  "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
const load = async (file) =>
  (await import(pathToFileURL(resolve("stacks", file)).href)).default;
const firestore = await load("gcp-firestore.ts");
export const gcpFixtures = {
  "gcp-firestore": firestore,
  // M4k3: a subject index on Cloud Run (the erasure worker runs on the cron role; secrets are
  // Secret Manager resource names).
  "gcp-fs-erasure": resolveStack({
    ...Object.fromEntries(Object.entries(firestore)),
    subjectIndex: {
      suppressionSecretId: "projects/example-project/secrets/errtraq-erasure",
      peppers: [
        {
          id: "p1",
          secretId: "projects/example-project/secrets/errtraq-pepper-1",
        },
      ],
      writePepper: "p1",
    },
  }),
  "gcp-cloudsql": await load("gcp-cloudsql.ts"),
  // The same instance login for Cloud SQL for MySQL: users truncated at the @, the socket file itself.
  "gcp-cloudsql-mysql": await load("gcp-cloudsql-mysql.ts"),
  // Per-role database users (.agents-docs/LTM/PER_ROLE_DB_USERS.md): a Secret Manager connection
  // string per role, each service reading only its own; the owner's for bootstrap alone.
  "gcp-postgres-roles": await load("gcp-postgres-roles.ts"),
  // The same for MySQL: `mysql://` URIs in Secret Manager, one per role.
  "gcp-mysql-roles": await load("gcp-mysql-roles.ts"),
  "gcp-fs-bootstrap": await load("gcp-firestore-bootstrap.ts"),
  "gcp-fs-per-topic": await load("gcp-firestore-per-topic.ts"),
  "gcp-fs-ui": await load("gcp-firestore-ui.ts"),
  // The UI and IAP on a web front of its own; the API service stays public for Bearer JWT clients.
  "gcp-fs-web": await load("gcp-firestore-web.ts"),
  // M7g2: the archive service, the archive.project queue, Scheduler jobs and the Lakekeeper catalog module.
  "gcp-fs-archive": await load("gcp-firestore-archive.ts"),
  // M7d: alerts add the `notifier` service, its push subscription and the channel secret reads.
  "gcp-fs-alerts": await load("gcp-firestore-alerts.ts"),
  // TI-c: the token issuer service, its Cloud KMS key and the key-scoped signing binding.
  "gcp-fs-issuer": await load("gcp-firestore-issuer.ts"),
  // R2b: the release service on its own public URL beside an API service behind IAP; only it holds
  // the bundle blob write grant, and the API receives the release origin to name in its refusals.
  "gcp-fs-release": await load("gcp-firestore-release.ts"),
  // KV slice 4: Memorystore for Valkey with IAM on the operator's network, created by the stack
  // and over an existing instance (only the connection grant).
  "gcp-memorystore": await load("gcp-memorystore.ts"),
  "gcp-memorystore-existing": await load("gcp-memorystore-existing.ts"),
  // KV slice 5: the same instance on a network the stack creates; only the KV-holding services
  // join it (the platform reads the network from the instance module's outputs).
  "gcp-memorystore-created-network": await load(
    "gcp-memorystore-created-network.ts",
  ),
};
export const IMAGE = `europe-west1-docker.pkg.dev/example-project/errtraq/app@sha256:${"a".repeat(64)}`;

// Expose what the module created to the root test, as the AWS probes do.
const probe = `
output "test_env" { value = { for id, service in google_cloud_run_v2_service.function : id => { for env in service.template[0].containers[0].env : env.name => env.value } } }
output "test_bindings" {
  value = { for id in keys(var.functions) : id => concat(
    [for key, member in google_project_iam_member.binding : "\${member.role}|projects/\${member.project}" if startswith(key, "\${id}|")],
    [for key, member in google_storage_bucket_iam_member.binding : "\${member.role}|projects/_/buckets/\${member.bucket}" if startswith(key, "\${id}|")],
    [for key, member in google_pubsub_topic_iam_member.binding : "\${member.role}|projects/\${member.project}/topics/\${member.topic}" if startswith(key, "\${id}|")],
    [for key, member in google_kms_crypto_key_iam_member.binding : "\${member.role}|\${member.crypto_key_id}" if startswith(key, "\${id}|")],
    [for key, member in google_cloud_run_v2_service_iam_member.binding : "\${member.role}|projects/\${member.project}/locations/\${member.location}/services/\${member.name}" if startswith(key, "\${id}|")],
  ) }
}
output "test_secret_reads" { value = { for id in keys(var.functions) : id => [for key, member in google_secret_manager_secret_iam_member.read : "projects/\${member.project}/secrets/\${member.secret_id}" if startswith(key, "\${id}|")] } }
output "test_subscriptions" { value = { for key, subscription in google_pubsub_subscription.push : key => { name = subscription.name, topic = subscription.topic, path = trimprefix(subscription.push_config[0].push_endpoint, google_cloud_run_v2_service.function[var.queue_triggers[key].function_id].uri), ordered = subscription.enable_message_ordering, dlq = try(subscription.dead_letter_policy[0].dead_letter_topic, ""), function = var.queue_triggers[key].function_id, audience = subscription.push_config[0].oidc_token[0].audience } } }
output "test_invokers" { value = { push = sort(keys(google_cloud_run_v2_service_iam_member.push)), scheduler = sort(keys(google_cloud_run_v2_service_iam_member.scheduler)), public = sort([for id, service in google_cloud_run_v2_service.function : id if service.invoker_iam_disabled]) } }
output "test_crons" { value = { for key, job in google_cloud_scheduler_job.cron : key => { schedule = job.schedule, time_zone = job.time_zone, function = var.cron_triggers[key].function_id, audience = job.http_target[0].oidc_token[0].audience, path = trimprefix(job.http_target[0].uri, google_cloud_run_v2_service.function[var.cron_triggers[key].function_id].uri) } } }
output "test_service_audiences" { value = { for id, service in google_cloud_run_v2_service.function : id => sort(tolist(service.custom_audiences)) } }
output "test_vpc" { value = { for id, service in google_cloud_run_v2_service.function : id => flatten([for access in service.template[0].vpc_access : [for interface in access.network_interfaces : "\${interface.network}|\${interface.subnetwork}"]]) } }
output "test_operators" { value = sort(keys(google_cloud_run_v2_service_iam_member.operator)) }
output "test_web" { value = { for id, service in google_cloud_run_v2_service.web : id => { iap = service.iap_enabled == true, public = service.invoker_iam_disabled, command = service.template[0].containers[0].command, account = service.template[0].service_account, env = { for env in service.template[0].containers[0].env : env.name => env.value } } } }
output "test_iap" { value = { invokers = sort(keys(google_cloud_run_v2_service_iam_member.iap_invoker)), accessors = sort(keys(google_iap_web_cloud_run_service_iam_member.accessor)), enabled = sort([for id, service in google_cloud_run_v2_service.function : id if service.iap_enabled == true]) } }
output "test_sql_users" { value = sort([for key, user in google_sql_user.iam : "\${user.instance}|\${split("|", key)[0]}"]) }
`;
const delivered = [
  "ERRTRAQ_OIDC_AUDIENCE",
  "ERRTRAQ_PUSH_SERVICE_ACCOUNT",
  "ERRTRAQ_SCHEDULER_SERVICE_ACCOUNT",
  "ERRTRAQ_INGEST_RATE_LIMIT",
  "ERRTRAQ_BOOTSTRAP_SECRET_NAME",
  "ERRTRAQ_POSTGRES_GRANT_USERS",
  "ERRTRAQ_POSTGRES_GRANT_ROLES",
  "ERRTRAQ_MYSQL_GRANT_USERS",
  "ERRTRAQ_MYSQL_GRANT_ROLES",
  "ERRTRAQ_PUBLIC_API_URL",
  "ERRTRAQ_PUBLIC_INGEST_URL",
  "ERRTRAQ_AUTH_CONFIG",
  "ERRTRAQ_RELEASE_URL",
  "ERRTRAQ_ISSUER_CONFIG",
  "ERRTRAQ_API_CORS_ORIGINS",
  "ERRTRAQ_UI_DIR",
  "ERRTRAQ_UI_SHELL",
  "ERRTRAQ_LOG_LEVEL",
];
/** The mocked Google provider the root tests (and the module layout tests) plan with. */
export const googleMock = `mock_provider "google" {
  mock_data "google_client_config" { defaults = { project = "example-project", region = "europe-west1" } }
  mock_data "google_project" { defaults = { number = "123456789012" } }
  mock_resource "google_service_account" { defaults = { email = "mock-account@example-project.iam.gserviceaccount.com", name = "projects/example-project/serviceAccounts/mock-account@example-project.iam.gserviceaccount.com" } }
  mock_resource "google_cloud_run_v2_service" { defaults = { uri = "https://mock-abc123-ew.a.run.app" } }
  # The instance's computed endpoint and server CA (the Memorystore module's outputs).
  mock_resource "google_memorystore_instance" {
    defaults = {
      name              = "projects/example-project/locations/europe-west1/instances/mock-kv"
      endpoints         = [{ connections = [{ psc_auto_connection = [{ connection_type = "CONNECTION_TYPE_DISCOVERY", forwarding_rule = "", ip_address = "10.0.0.5", network = "projects/example-project/global/networks/errtraq-vpc", port = 6379, project_id = "example-project", psc_connection_id = "1", service_attachment = "" }] }] }]
      managed_server_ca = [{ ca_certs = [{ certificates = ["-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----"] }] }]
    }
  }
  # The signing key's binding names the key by its resource id and the version data source returns a real P-256 key.
  mock_resource "google_kms_crypto_key" { defaults = { id = "projects/example-project/locations/europe-west1/keyRings/mock-ring/cryptoKeys/issuer" } }
  mock_data "google_kms_crypto_key_version" { defaults = { name = "projects/example-project/locations/europe-west1/keyRings/mock-ring/cryptoKeys/issuer/cryptoKeyVersions/1", public_key = [{ pem = "-----BEGIN PUBLIC KEY-----\\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEjRz9yGzrBOPCuojJohKKEhWFrzVt\\nrnzPIozegHqR2sLHQ5K9Hr9uN2t7GPae6ycB7QIBINE8WECaOv7bb9rQPQ==\\n-----END PUBLIC KEY-----\\n", algorithm = "EC_SIGN_P256_SHA256" }] } }
}
`;
const test = `${googleMock}variables {
  CLOUD_RUN_IMAGE = "${IMAGE}"
}
# A plan needs every binding document to be known: the for_each keys derive from them.
run "documents_known_at_plan" {
  command = plan
}
run "generated_root" {
  command = apply
  assert {
    condition = alltrue([for id, env in output.expected_env : alltrue([for key, value in env : lookup(module.platform.test_env[id], key, null) == value])])
    error_message = "Function environment differs from the deployment view."
  }
  assert {
    condition = alltrue([for id, env in module.platform.test_env : length(setsubtract(keys(env), setunion(keys(output.expected_env[id]), toset(${JSON.stringify(delivered)})))) == 0])
    error_message = "A function received an environment variable the deployment view does not give it."
  }
  assert {
    condition = alltrue([for id, env in module.platform.test_env : lookup(env, "ERRTRAQ_LOG_LEVEL", null) == output.expected_log_level])
    error_message = "Every service must receive the configured log level."
  }
  assert {
    condition = alltrue([for id, env in module.platform.test_env : lookup(env, "ERRTRAQ_PUSH_SERVICE_ACCOUNT", null) == output.expected_push_account && lookup(env, "ERRTRAQ_SCHEDULER_SERVICE_ACCOUNT", null) == output.expected_scheduler_account])
    error_message = "Every service must verify the configured push and scheduler identities."
  }
  assert {
    condition = alltrue([for id, documents in output.expected_policies : toset(module.platform.test_bindings[id]) == toset(flatten([for document in documents : [for binding in jsondecode(document) : "\${binding.role}|\${binding.resource}"]]))])
    error_message = "Function IAM bindings differ from the deployment view."
  }
  assert {
    condition = jsonencode(module.platform.test_secret_reads) == jsonencode(output.expected_secret_reads)
    error_message = "Secret accessor grants differ from the deployment view."
  }
  assert {
    condition = alltrue([for key, expected in output.expected_queues : module.platform.test_subscriptions[key].name == element(split("/", expected.subscription), 3) && module.platform.test_subscriptions[key].path == expected.path && module.platform.test_subscriptions[key].ordered == expected.ordered && module.platform.test_subscriptions[key].dlq == expected.dlq && module.platform.test_subscriptions[key].function == expected.function && module.platform.test_subscriptions[key].audience == output.expected_audience]) && toset(keys(module.platform.test_subscriptions)) == toset(keys(output.expected_queues))
    error_message = "Push subscriptions differ from the deployment view."
  }
  assert {
    condition = toset(module.platform.test_invokers.push) == toset(output.expected_push_invokers) && toset(module.platform.test_invokers.scheduler) == toset(output.expected_scheduler_invokers) && toset(module.platform.test_invokers.public) == toset(output.expected_public)
    error_message = "run.invoker bindings differ from the deployment view: only HTTP ingest and API skip the invoker check, the invoker identities only on the services they trigger."
  }
  assert {
    condition = alltrue([for id, audiences in module.platform.test_service_audiences : audiences == tolist([output.expected_audience])]) && alltrue([for key, job in module.platform.test_crons : job.audience == output.expected_audience])
    error_message = "Services must accept, and Pub/Sub and Scheduler must send, the configured OIDC audience."
  }
  assert {
    condition = jsonencode(module.platform.test_crons) == jsonencode(output.expected_crons)
    error_message = "Scheduler jobs differ from the deployment view."
  }
  assert {
    condition = jsonencode(sort(module.platform.test_operators)) == jsonencode(sort(output.expected_operators))
    error_message = "Only the configured operator members may invoke the bootstrap service."
  }
  assert {
    condition = jsonencode(module.platform.test_sql_users) == jsonencode(output.expected_sql_users)
    error_message = "Cloud SQL IAM database users differ from the deployment view."
  }
  assert {
    condition = output.ingest_url == "https://mock-abc123-ew.a.run.app" && output.api_url == "https://mock-abc123-ew.a.run.app"
    error_message = "Stack HTTP outputs must be the exposed service URLs."
  }
}
`;

const UI_SHELL_TEMPLATE =
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>\n';
export function prepareGcpRoot(parent, name, version) {
  const stack = gcpFixtures[name];
  if (!stack) throw new Error(`Unknown generated Google root fixture ${name}`);
  const target = resolve(parent, name);
  const modules = resolve(parent, `modules-${name}`);
  mkdirSync(target, { recursive: true });
  cpSync(resolve("infra/modules"), modules, { recursive: true });
  writeFileSync(resolve(modules, "google/cloud-run-app/probe.tf"), probe);
  const view = deriveDeployment(stack);
  const options = {
    outputDirectory: target,
    modulesDirectory: modules,
    generationEnv: {},
    // The UI stacks anchor the build's UI copy on the API service's bundle.
    artifactPaths: Object.fromEntries(
      view.functions.map((fn) => [fn.id, `build/${fn.id}/index.mjs`]),
    ),
    // The hash errtraq infra generate pins from the verified build (ui-shell.tf checks the file).
    buildValues: {
      "ui-shell-template-sha256": createHash("sha256")
        .update(UI_SHELL_TEMPLATE)
        .digest("base64"),
    },
  };
  const generated = generate(stack, options);
  if (generated.kind !== "terraform") throw new Error(generated.reason);
  for (const [file, content] of Object.entries(generated.files))
    writeFileSync(resolve(target, file), content);
  // The unrendered shell `errtraq build` copies next to the bundles; ui-shell.tf reads it.
  if (stack.platform.config.ui) {
    mkdirSync(resolve(target, "build/ui/site"), { recursive: true });
    writeFileSync(
      resolve(target, "build/ui/site/index.html"),
      UI_SHELL_TEMPLATE,
    );
  }
  const providerPath = resolve(target, "providers.tf.json");
  const provider = JSON.parse(readFileSync(providerPath, "utf8"));
  provider.terraform.required_providers.google.version = `= ${version}`;
  writeFileSync(providerPath, `${JSON.stringify(provider, null, 2)}\n`);
  const render = (value, owner) =>
    renderInfraValue(value, owner, stack, options);
  const env = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      Object.fromEntries(
        [...fn.envBindings, ...fn.secretBindings].map((b) => [
          b.binding.name,
          render(b.binding.value, b.selection),
        ]),
      ),
    ]),
  );
  const policies = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      fn.policies.flatMap((p) =>
        p.policyOutput ? [render(p.policyOutput, p.selection)] : [],
      ),
    ]),
  );
  const secretReads = Object.fromEntries(
    view.functions.map((fn) => [
      fn.id,
      // The module's grants are keyed by `<function>|<secret>`, so Terraform lists them sorted.
      fn.secretReads
        .map((item) => render(item.identifier, item.selection))
        .sort(),
    ]),
  );
  const queues = Object.fromEntries(
    view.triggers
      .filter((t) => t.kind === "queue")
      .map((t) => {
        const subscription = render(t.resource, "queue");
        return [
          t.physical,
          {
            subscription,
            path: `/_errtraq/push/${t.physical}`,
            function: t.functionId,
            ordered: t.topics.includes("record"),
            // The dead-letter topic is the topic name plus -dlq, derived from the subscription name.
            dlq: t.settings.dlq?.enabled
              ? `\${replace(${subscription.slice(2, -1)}, "subscriptions", "topics")}-dlq`
              : "",
          },
        ];
      }),
  );
  const invokers = (kind) => [
    ...new Set(
      view.triggers
        .filter((t) => t.kind === kind)
        .map((t) => t.functionId)
        .filter(
          (id) => !view.functions.find((fn) => fn.id === id)?.http.length,
        ),
    ),
  ];
  const crons = Object.fromEntries(
    view.triggers
      .filter((t) => t.kind === "cron")
      .map((t) => [
        t.name,
        {
          schedule: t.schedule,
          time_zone: "UTC",
          function: t.functionId,
          audience: stack.platform.config.oidcAudience,
          path: `/_errtraq/cron/${t.name}`,
        },
      ]),
  );
  const sqlUsers =
    stack.store.infra.module.component === "cloudsql-iam-access"
      ? view.functions
          .filter((fn) => fn.policies.some((p) => p.selection === "store"))
          .map(
            (fn) =>
              `${stack.store.config.instanceConnectionName.split(":").at(-1)}|${fn.id}`,
          )
          .sort()
      : [];
  const memorystoreKv =
    stack.kv.infra.module.provider === "google" &&
    stack.kv.infra.module.component.startsWith("memorystore");
  // Every service that holds a KV grant is bound to roles/memorystore.dbConnectionUser, and no
  // service without one is.
  const kvAssertion = memorystoreKv
    ? `  assert {
    condition = jsonencode({${view.functions
      .map((fn) => {
        const holds = fn.policies.some((p) => p.selection === "kv");
        return `
      ${JSON.stringify(fn.id)} = ${holds ? '["roles/memorystore.dbConnectionUser|projects/example-project"]' : "[]"}`;
      })
      .join(",")}
    }) == jsonencode({ for id, bindings in module.platform.test_bindings : id => [for binding in bindings : binding if startswith(binding, "roles/memorystore.")] })
    error_message = "Exactly the services holding the KV may connect to the instance, as members with the one connection role."
  }
`
    : "";
  // KV slice 5: a service joins the VPC only when it holds the KV (`vpcAttach: "required"`), or
  // every service does (the default). The network is the operator's literals or the instance
  // module's outputs.
  const holders = view.functions
    .filter((fn) => fn.policies.some((p) => p.selection === "kv"))
    .map((fn) => fn.id);
  const vpcConfig = stack.platform.config.vpc;
  const vpcPair =
    vpcConfig && memorystoreKv
      ? vpcConfig.network?.selection === "kv"
        ? `"\${module.kv.network}|\${module.kv.subnetwork}"`
        : JSON.stringify(`${vpcConfig.network}|${vpcConfig.subnetwork}`)
      : undefined;
  const vpcAssertion = vpcPair
    ? `  assert {
    condition = jsonencode({${view.functions
      .map((fn) => {
        const joins =
          stack.platform.config.vpcAttach !== "required" ||
          holders.includes(fn.id);
        return `
      ${JSON.stringify(fn.id)} = ${joins ? `[${vpcPair}]` : "[]"}`;
      })
      .join(",")}\n    }) == jsonencode(module.platform.test_vpc)
    error_message = "Only the services the platform attaches may use Direct VPC egress, on exactly the stack's network and subnetwork."
  }
`
    : "";
  const expectations = {
    expected_env: env,
    expected_log_level: render(stack.platform.config.logLevel, "platform"),
    expected_push_account: `${stack.platform.config.pushServiceAccountId ?? `${stack.name}-push`}@${stack.platform.config.projectId}.iam.gserviceaccount.com`,
    expected_scheduler_account: `${stack.platform.config.schedulerServiceAccountId ?? `${stack.name}-scheduler`}@${stack.platform.config.projectId}.iam.gserviceaccount.com`,
    expected_policies: policies,
    expected_secret_reads: secretReads,
    expected_queues: queues,
    expected_push_invokers: invokers("queue"),
    expected_scheduler_invokers: invokers("cron"),
    // The API service behind IAP keeps the invoker check (IAP is its front door); behind a web
    // front, IAP guards the front and the API service stays public.
    expected_public: view.functions
      .filter(
        (fn) =>
          fn.http.length &&
          !(
            stack.platform.config.iap &&
            stack.platform.config.ui?.service !== "web" &&
            fn.http.includes("api")
          ),
      )
      .map((fn) => fn.id),
    expected_crons: crons,
    expected_sql_users: sqlUsers,
    expected_operators: view.functions
      .filter((fn) => fn.roles.includes("bootstrap"))
      .flatMap((fn) =>
        stack.platform.config.operatorMembers.map(
          (member) => `${fn.id}|${member}`,
        ),
      )
      .sort(),
    expected_audience: stack.platform.config.oidcAudience,
  };
  writeFileSync(
    resolve(target, "expectations.tf.json"),
    `${JSON.stringify({ output: Object.fromEntries(Object.entries(expectations).map(([key, value]) => [key, { value }])) }, null, 2)}\n`,
  );
  mkdirSync(resolve(target, "tests"), { recursive: true });
  // Independent of the deployment view: with per-role database users each service may access
  // its own role's secret only, and the owner's belongs to bootstrap alone.
  const roleSecretEngine = {
    "gcp-postgres-roles": "postgres",
    "gcp-mysql-roles": "mysql",
  }[name];
  const roleSecretAssertion = roleSecretEngine
    ? `  assert {
    condition = jsonencode(module.platform.test_secret_reads) == jsonencode({
${view.functions
  .map((fn) => {
    const secrets = fn.roles.includes("bootstrap")
      ? ["owner", "ingest", "api", "consumer", "cron"]
      : [fn.roles[0]];
    const names = secrets
      .map(
        (role) =>
          `projects/example-project/secrets/errtraq-${roleSecretEngine}-${role}`,
      )
      .sort();
    return `      ${JSON.stringify(fn.id)} = ${JSON.stringify(names)}`;
  })
  .sort()
  .join(",\n")}
    })
    error_message = "Each service may access its own role's database secret only; the owner's secret only the bootstrap service."
  }
`
    : "";
  // M7g2b: the archive service reads, writes and deletes the warehouse bucket and may invoke the
  // catalog; the API only reads the bucket and invokes the catalog (the invoker is part of `read`,
  // since every read goes through the catalog); no other service touches either.
  const archiveStack = name === "gcp-fs-archive";
  const bucket = `projects/_/buckets/${stack.name}-example-project-archive`;
  const catalogService = `projects/example-project/locations/europe-west1/services/${stack.name}-catalog`;
  const role = (capability) =>
    `projects/example-project/roles/${stack.name.replaceAll("-", "_")}_archive_${capability}|${bucket}`;
  const invoker = `roles/run.invoker|${catalogService}`;
  const archiveAssertion = archiveStack
    ? `  assert {
    condition = alltrue([for id, bindings in module.platform.test_bindings : toset([for binding in bindings : binding if endswith(binding, "${bucket}") || endswith(binding, "${catalogService}")]) == toset(lookup({
      archive = ${JSON.stringify([role("read"), role("write"), role("delete"), invoker])},
      api     = ${JSON.stringify([role("read"), invoker])}
    }, id, []))])
    error_message = "Only the archive service may read, write and delete the warehouse bucket, and only it and the API may read it and invoke the catalog."
  }
  assert {
    condition = jsonencode(module.platform.test_invokers.scheduler) == jsonencode(["archive", "cron"]) && jsonencode(module.platform.test_invokers.push) == jsonencode(["archive", "consumer", "record"]) && !contains(module.platform.test_invokers.public, "archive")
    error_message = "The archive service is invoked by Pub/Sub push and Cloud Scheduler through the invoker identities, and is never public."
  }
  assert {
    condition = jsonencode({ for key, job in module.platform.test_crons : key => job.function if job.function == "archive" }) == jsonencode({ archive-planner = "archive", project-delete = "archive", retention = "archive" }) && jsonencode({ for key, subscription in module.platform.test_subscriptions : key => subscription.function if subscription.function == "archive" }) == jsonencode({ archive_project = "archive" })
    error_message = "The planner, project-delete and retention jobs and the archive.project subscription target the archive service."
  }
`
    : "";
  // The web front: IAP on it (not on the API service), the API's URL and the UI directory in its
  // environment, and the API's google-iap proxy trusting the web front's audience.
  const webAssertion =
    name === "gcp-fs-web"
      ? `  assert {
    condition = module.platform.test_web.web.iap && !module.platform.test_web.web.public && jsonencode(module.platform.test_web.web.command) == jsonencode(["node", "/app/web/index.mjs"]) && module.platform.test_web.web.env.ERRTRAQ_WEB_API_URL == "https://mock-abc123-ew.a.run.app" && module.platform.test_web.web.env.ERRTRAQ_UI_DIR == "/app/ui"
    error_message = "The web front runs its own bundle behind IAP and forwards to the API service."
  }
  assert {
    condition = jsonencode(module.platform.test_iap) == jsonencode({ invokers = ["web"], accessors = ["web|user:operator@example.com"], enabled = [] }) && contains(module.platform.test_invokers.public, "api")
    error_message = "IAP guards the web front only; the API service stays public for Bearer JWT clients."
  }
  assert {
    condition = jsondecode(module.platform.test_env.api.ERRTRAQ_AUTH_CONFIG).proxy.audience == "/projects/123456789012/locations/europe-west1/services/${stack.name}-web" && !contains(keys(module.platform.test_env.api), "ERRTRAQ_UI_DIR")
    error_message = "The API trusts IAP assertions for the web front's audience and does not serve the UI."
  }
  assert {
    condition = output.web_url == "https://mock-abc123-ew.a.run.app"
    error_message = "The stack's web_url output is the web front's service URL."
  }
`
      : "";
  // R2b: the release service is public and outside IAP (which guards the API service), receives the
  // sign-in settings but not the release origin (the API does), and alone holds GCS write and delete
  // besides the services that stage artifacts; the API holds the one read grant on the bucket.
  const releaseAssertion =
    name === "gcp-fs-release"
      ? `  assert {
    condition = jsonencode(module.platform.test_iap) == jsonencode({ invokers = ["api"], accessors = ["api|user:operator@example.com"], enabled = ["api"] }) && contains(module.platform.test_invokers.public, "release") && !contains(module.platform.test_invokers.public, "api")
    error_message = "IAP guards the API service only; the release service skips the invoker check like ingest."
  }
  assert {
    condition = module.platform.test_env.api.ERRTRAQ_RELEASE_URL == "https://release.example.test" && !contains(keys(module.platform.test_env.release), "ERRTRAQ_RELEASE_URL") && !contains(keys(module.platform.test_env.ingest), "ERRTRAQ_RELEASE_URL")
    error_message = "Only the API service receives the release origin."
  }
  assert {
    condition = jsondecode(module.platform.test_env.release.ERRTRAQ_AUTH_CONFIG).proxy.preset == jsondecode(module.platform.test_env.api.ERRTRAQ_AUTH_CONFIG).proxy.preset && !contains(keys(module.platform.test_env.release), "ERRTRAQ_UI_DIR") && !contains(keys(module.platform.test_env.ingest), "ERRTRAQ_AUTH_CONFIG")
    error_message = "The release service authenticates with the API's sign-in settings and serves no UI."
  }
  assert {
    condition = alltrue([for id in ["api", "release"] : length([for binding in module.platform.test_bindings[id] : binding if strcontains(binding, "/buckets/")]) == (id == "release" ? 3 : 1)]) && alltrue([for binding in module.platform.test_bindings.api : !strcontains(binding, "write") && !strcontains(binding, "delete") if strcontains(binding, "/buckets/")])
    error_message = "The release service reads, writes and deletes the bucket; the API only reads it."
  }
  assert {
    condition = jsonencode(module.platform.test_service_audiences.release) == jsonencode([output.expected_audience]) && output.release_url == "https://mock-abc123-ew.a.run.app"
    error_message = "The release service has its own URL output."
  }
`
      : "";
  const withKvAssertion =
    kvAssertion + vpcAssertion
      ? test.replace(
          "  assert {\n    condition = output.ingest_url",
          `${kvAssertion}${vpcAssertion}  assert {\n    condition = output.ingest_url`,
        )
      : test;
  if (kvAssertion + vpcAssertion && withKvAssertion === test)
    throw new Error("The KV assertion has no place in the root test");
  const withRoleAssertion =
    roleSecretAssertion + archiveAssertion + webAssertion + releaseAssertion
      ? withKvAssertion.replace(
          "  assert {\n    condition = output.ingest_url",
          `${roleSecretAssertion}${archiveAssertion}${webAssertion}${releaseAssertion}  assert {\n    condition = output.ingest_url`,
        )
      : withKvAssertion;
  if (
    roleSecretAssertion + archiveAssertion + webAssertion + releaseAssertion &&
    withRoleAssertion === withKvAssertion
  )
    throw new Error("The role secret assertion has no place in the root test");
  const fixtureTest =
    name === "gcp-cloudsql" || name === "gcp-cloudsql-mysql"
      ? withRoleAssertion.replace(
          "  CLOUD_RUN_IMAGE = ",
          '  SQL_ADMIN_SECRET = "projects/example-project/secrets/example-sql-admin"\n  CLOUD_RUN_IMAGE = ',
        )
      : name === "gcp-fs-web"
        ? // The errtraq issuer's public key set is a stack variable of this fixture only.
          withRoleAssertion.replace(
            "  CLOUD_RUN_IMAGE = ",
            '  ISSUER_JWKS = "{\\"keys\\":[{\\"kty\\":\\"EC\\",\\"crv\\":\\"P-256\\",\\"alg\\":\\"ES256\\",\\"use\\":\\"sig\\",\\"kid\\":\\"k\\",\\"x\\":\\"BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w\\",\\"y\\":\\"HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8\\"}]}"\n  CLOUD_RUN_IMAGE = ',
          )
        : withRoleAssertion;
  writeFileSync(resolve(target, "tests/root.tftest.hcl"), fixtureTest);
  return target;
}
