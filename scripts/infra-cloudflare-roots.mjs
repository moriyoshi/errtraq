import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deriveDeployment } from "../packages/core/dist/index.js";
import {
  generate,
  renderInfraValue,
} from "../packages/infra-gen/dist/index.js";
import { UI_ASSET_HEADERS } from "../packages/platforms/cloudflare/dist/stack.js";

/**
 * Generated Cloudflare roots for `pnpm infra:validate`. Each root is the real generator output for
 * an example stack, with the worker-app module's resources read back through a probe so the root
 * test can compare them with the deployment view the platform derived.
 */
const load = async (file) =>
  (await import(pathToFileURL(resolve("stacks", file)).href)).default;
export const cloudflareFixtures = {
  cloudflare: await load("cloudflare.ts"),
  "cloudflare-bootstrap": await load("cloudflare-bootstrap.ts"),
  "cloudflare-per-topic": await load("cloudflare-per-topic.ts"),
  // M6k5: the native archive (R2 Data Catalog on a warehouse bucket) and the `archive` Worker.
  "cloudflare-archive": await load("cloudflare-archive.ts"),
  // M4k3 / M6g: erasure by subject; the secrets are Worker secret names set outside Terraform.
  "cloudflare-erasure": await load("cloudflare-erasure.ts"),
  // M6h: the web UI as static assets of the API Worker, Access sign-in and the browser origins.
  "cloudflare-ui": await load("cloudflare-ui.ts"),
  // M7d: alerts add the `notifier` Worker, the `notifications` queue consumer and the channel
  // secret names (secret_text bindings set outside Terraform).
  "cloudflare-alerts": await load("cloudflare-alerts.ts"),
  // TI-c: the token issuer Worker (its own route, the signing key as a Worker secret, no resource bindings).
  "cloudflare-issuer": await load("cloudflare-issuer.ts"),
  // R2b: the release Worker (its own route, outside Access); the API learns its origin from the module.
  "cloudflare-release": await load("cloudflare-release.ts"),
  // MySQL through Hyperdrive: the Hyperdrive configuration (password from a sensitive variable) and
  // its binding, with nodejs_compat, on every Worker that holds the store.
  "cloudflare-hyperdrive": await load("cloudflare-hyperdrive.ts"),
};
// The sign-in, CORS, UI-hash and UI-shell variables are compared by name (their values are JSON,
// a hash and the rendered page; the shell's bytes are pinned by ui-shell-parity.test.ts).
const generatedVariables = `["ERRTRAQ_AUTH_CONFIG", "ERRTRAQ_API_CORS_ORIGINS", "ERRTRAQ_UI_ASSETS_SHA256", "ERRTRAQ_UI_SHELL", "ERRTRAQ_ISSUER_CONFIG", "ERRTRAQ_RELEASE_URL"]`;
const probe = `
output "test_bindings" {
  value = { for id, script in cloudflare_workers_script.function : id => sort([for b in script.bindings : "\${b.name}|\${b.type}|\${b.type == "assets" ? "" : b.type == "plain_text" ? b.text : b.type == "d1" || b.type == "hyperdrive" ? b.id : b.type == "r2_bucket" ? b.bucket_name : b.queue_name}" if !contains(${generatedVariables}, b.name)]) }
}
output "test_compatibility_flags" {
  value = { for id, script in cloudflare_workers_script.function : id => sort(tolist(script.compatibility_flags)) }
}
output "test_generated_variables" {
  value = { for id, script in cloudflare_workers_script.function : id => sort([for b in script.bindings : b.name if contains(${generatedVariables}, b.name)]) }
}
# Read from the module's inputs: touching the provider's assets object as a whole reports its
# deprecated serve_directly attribute (the module's own contract test checks the resource).
output "test_assets" {
  value = { for id, fn in var.functions : id => { directory = local.asset_directories[id], first = fn.assets.run_worker_first, not_found = fn.assets.not_found_handling, headers = fn.assets.headers } if fn.assets != null }
}
output "test_scripts" { value = { for id, script in cloudflare_workers_script.function : id => { name = script.script_name, file = script.content_file, keep = sort(tolist(script.keep_bindings)) } } }
output "test_consumers" { value = { for key, consumer in cloudflare_queue_consumer.consumer : key => { script = consumer.script_name, dlq = consumer.dead_letter_queue, batch = consumer.settings.batch_size, wait = consumer.settings.max_wait_time_ms, retries = consumer.settings.max_retries } } }
output "test_crons" { value = { for id, trigger in cloudflare_workers_cron_trigger.function : id => sort([for schedule in trigger.schedules : schedule.cron]) } }
output "test_domains" { value = { for id, domain in cloudflare_workers_custom_domain.function : id => "\${domain.hostname}|\${domain.service}" } }
output "test_workers_dev" { value = sort([for id, subdomain in cloudflare_workers_script_subdomain.function : id if subdomain.enabled]) }
`;
/** The mocked Cloudflare provider the root tests (and the module layout test) plan with. */
export const cloudflareMock = `mock_provider "cloudflare" {
  mock_resource "cloudflare_d1_database" { defaults = { id = "11111111-2222-3333-4444-555555555555" } }
  mock_resource "cloudflare_hyperdrive_config" { defaults = { id = "66666666666666666666666666666666" } }
  mock_resource "cloudflare_queue" { defaults = { queue_id = "0123456789abcdef0123456789abcdef" } }
}
`;
const test = `${cloudflareMock}variables {
  public_ingest_url = "https://ingest.example.com"
  mysql_password    = "errtraq-sensitive-canary"
  ISSUER_JWKS       = "{\\"keys\\":[{\\"kty\\":\\"EC\\",\\"crv\\":\\"P-256\\",\\"alg\\":\\"ES256\\",\\"use\\":\\"sig\\",\\"kid\\":\\"k\\",\\"x\\":\\"BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w\\",\\"y\\":\\"HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8\\"}]}"
}
# A plan needs every binding to be known: the script bindings derive from module outputs.
run "bindings_known_at_plan" {
  command = plan
}
run "generated_root" {
  command = apply
  assert {
    condition     = alltrue([for id, expected in output.expected_bindings : jsonencode(sort(expected)) == jsonencode(module.platform.test_bindings[id])]) && toset(keys(output.expected_bindings)) == toset(keys(module.platform.test_bindings))
    error_message = "Worker bindings differ from the deployment view: the variables, the D1, R2 and queue bindings by name, and no secret binding."
  }
  assert {
    condition     = alltrue([for id, script in module.platform.test_scripts : script.name == "\${output.expected_name}-\${id}" && script.file == output.expected_files[id] && jsonencode(script.keep) == jsonencode(["secret_text"])])
    error_message = "Each script must upload its built artifact and keep the secrets set outside Terraform."
  }
  assert {
    condition     = jsonencode(module.platform.test_generated_variables) == jsonencode(output.expected_generated_variables) && jsonencode(module.platform.test_assets) == jsonencode(output.expected_assets)
    error_message = "The UI assets, the sign-in settings and the CORS origins reach only the Worker that serves the API."
  }
  assert {
    condition     = jsonencode(module.platform.test_compatibility_flags) == jsonencode(output.expected_compatibility_flags)
    error_message = "Only a Worker with a Hyperdrive binding gets nodejs_compat."
  }
  assert {
    condition     = jsonencode(module.platform.test_consumers) == jsonencode(output.expected_consumers)
    error_message = "Queue consumers differ from the deployment view."
  }
  assert {
    condition     = jsonencode(module.platform.test_crons) == jsonencode(output.expected_crons)
    error_message = "Cron triggers differ from the deployment view."
  }
  assert {
    condition     = jsonencode(module.platform.test_domains) == jsonencode(output.expected_domains) && jsonencode(module.platform.test_workers_dev) == jsonencode(output.expected_workers_dev)
    error_message = "Only the configured exposures are routed."
  }
  assert {
    condition     = jsonencode(module.platform.secret_names) == jsonencode(output.expected_secret_names)
    error_message = "The secrets the operator must set differ from the deployment view."
  }
  assert {
    condition     = output.ingest_url == output.expected_ingest_url && output.api_url == output.expected_api_url && module.platform.release_url == output.expected_release_url
    error_message = "Stack HTTP outputs must be the exposed Worker URLs."
  }
}
`;
/** The unrendered shell of the fixture build copy (ui/site/index.html), which ui-shell.tf reads. */
const UI_SHELL_TEMPLATE =
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>\n';
export function prepareCloudflareRoot(parent, name, version) {
  const stack = cloudflareFixtures[name];
  if (!stack)
    throw new Error(`Unknown generated Cloudflare root fixture ${name}`);
  const target = resolve(parent, name);
  const modules = resolve(parent, `modules-${name}`);
  mkdirSync(target, { recursive: true });
  cpSync(resolve("infra/modules"), modules, { recursive: true });
  writeFileSync(resolve(modules, "cloudflare/worker-app/probe.tf"), probe);
  const view = deriveDeployment(stack);
  // The built bundles: a placeholder module per function, content-hashed by the module.
  mkdirSync(resolve(target, "artifacts"), { recursive: true });
  // `errtraq build` writes the upload directory next to the function directories.
  if (stack.platform.config.ui) {
    // The unrendered shell, which ui-shell.tf reads, beside the upload directory.
    mkdirSync(resolve(target, "ui/site"), { recursive: true });
    writeFileSync(resolve(target, "ui/site/index.html"), UI_SHELL_TEMPLATE);
    mkdirSync(resolve(target, "ui/workers/assets"), { recursive: true });
    writeFileSync(
      resolve(target, "ui/workers/index.html"),
      "<!doctype html>\n",
    );
    writeFileSync(
      resolve(target, "ui/workers/assets/app-abc123.js"),
      "export {};\n",
    );
  }
  const artifactPaths = Object.fromEntries(
    view.functions.map((fn) => [fn.id, `artifacts/${fn.id}.mjs`]),
  );
  for (const [id, path] of Object.entries(artifactPaths))
    writeFileSync(
      resolve(target, path),
      `export default { fetch() { return new Response(${JSON.stringify(id)}); } };\n`,
    );
  const options = {
    outputDirectory: target,
    modulesDirectory: modules,
    generationEnv: {},
    artifactPaths,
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
  const providerPath = resolve(target, "providers.tf.json");
  const provider = JSON.parse(readFileSync(providerPath, "utf8"));
  provider.terraform.required_providers.cloudflare.version = `= ${version}`;
  writeFileSync(providerPath, `${JSON.stringify(provider, null, 2)}\n`);
  const render = (value, owner) =>
    renderInfraValue(value, owner, stack, options);
  const config = stack.platform.config;
  const bindingType = {
    d1: "d1",
    hyperdrive: "hyperdrive",
    r2: "r2_bucket",
    queue: "queue",
  };
  const expectedBindings = Object.fromEntries(
    view.functions.map((fn) => {
      const items = [
        ...fn.envBindings.map((b) => [
          b.binding.name,
          "plain_text",
          render(b.binding.value, b.selection),
        ]),
        ...fn.platformBindings.map((b) => [
          b.binding.name,
          bindingType[b.binding.platformType],
          render(b.binding.value, b.selection),
        ]),
        // The cron Worker alone holds a producer binding to each dead-letter queue.
        ...(fn.roles.includes("cron")
          ? view.triggers
              .filter((t) => t.kind === "queue" && t.settings.dlq?.enabled)
              .map((t) => [
                `ERRTRAQ_DLQ_${t.physical.toUpperCase()}`,
                "queue",
                render(
                  { ...t.resource, path: [t.physical, "dlq_name"] },
                  "queue",
                ),
              ])
          : []),
        [
          "ERRTRAQ_LOG_LEVEL",
          "plain_text",
          render(config.logLevel, "platform"),
        ],
        ...((fn.http.includes("api") || fn.roles.includes("notifier")) &&
        config.publicApiUrl
          ? [
              [
                "ERRTRAQ_PUBLIC_API_URL",
                "plain_text",
                render(config.publicApiUrl, "platform"),
              ],
            ]
          : []),
        ...(fn.http.includes("api") && config.publicIngestUrl
          ? [
              [
                "ERRTRAQ_PUBLIC_INGEST_URL",
                "plain_text",
                render(config.publicIngestUrl, "platform"),
              ],
            ]
          : []),
        // The Access hostname gate: the API Worker honours the assertion on its own domain only.
        ...(fn.http.includes("api") &&
        config.proxyAuth?.kind === "signed" &&
        config.proxyAuth.preset === "cloudflare-access"
          ? [
              [
                "ERRTRAQ_PROXY_HOSTNAMES",
                "plain_text",
                JSON.stringify(
                  config.exposure.api?.hostname
                    ? [config.exposure.api.hostname]
                    : [],
                ),
              ],
            ]
          : []),
      ];
      return [fn.id, items.map(([n, t, v]) => `${n}|${t}|${v}`)];
    }),
  );
  const queues = Object.fromEntries(
    view.triggers
      .filter((t) => t.kind === "queue")
      .map((t) => [
        t.physical,
        {
          script: `${stack.name}-${t.functionId}`,
          dlq: t.settings.dlq?.enabled
            ? render({ ...t.resource, path: [t.physical, "dlq_name"] }, "queue")
            : null,
          batch: t.settings.batchSize ?? 10,
          wait: (t.settings.extras?.maxBatchWaitSec ?? 5) * 1000,
          retries:
            (t.settings.extras?.maxDeliveryAttempts ??
              t.settings.dlq?.maxReceiveCount ??
              5) - 1,
        },
      ]),
  );
  const crons = {};
  for (const t of view.triggers.filter((item) => item.kind === "cron"))
    crons[t.functionId] = [
      ...new Set([...(crons[t.functionId] ?? []), t.schedule]),
    ].sort();
  const exposed = (fn) =>
    fn.roles
      .filter((role) => fn.http.includes(role) || role === "bootstrap")
      .map((role) => config.exposure[role])
      .find(Boolean);
  const domains = Object.fromEntries(
    view.functions.flatMap((fn) => {
      const item = exposed(fn);
      return item?.hostname
        ? [[fn.id, `${item.hostname}|${stack.name}-${fn.id}`]]
        : [];
    }),
  );
  const urlOf = (role) => {
    const fn = view.functions.find((item) => item.http.includes(role));
    const item = fn && exposed(fn);
    return item?.hostname ? `https://${item.hostname}` : "";
  };
  const expectations = {
    expected_name: stack.name,
    expected_files: artifactPaths,
    expected_bindings: expectedBindings,
    expected_consumers: queues,
    expected_compatibility_flags: Object.fromEntries(
      view.functions.map((fn) => [
        fn.id,
        fn.platformBindings.some(
          (item) => item.binding.platformType === "hyperdrive",
        )
          ? ["nodejs_compat"]
          : [],
      ]),
    ),
    expected_crons: crons,
    expected_domains: domains,
    expected_workers_dev: [],
    expected_secret_names: Object.fromEntries(
      view.functions.map((fn) => [
        fn.id,
        [
          ...new Set([
            ...fn.secretReads.map((item) => item.identifier),
            // Value secrets (the archive catalog token) are set on the script like the others.
            ...fn.secretBindings.map((item) => item.binding.name),
            ...(fn.roles.includes("bootstrap")
              ? ["ERRTRAQ_BOOTSTRAP_TOKEN"]
              : []),
          ]),
        ].sort(),
      ]),
    ),
    expected_generated_variables: Object.fromEntries(
      view.functions.map((fn) => [
        fn.id,
        [
          ...((fn.http.includes("api") || fn.http.includes("release")) &&
          (config.issuers || config.proxyAuth)
            ? ["ERRTRAQ_AUTH_CONFIG"]
            : []),
          // R2b: the release origin, derived by the module from the release Worker's route.
          ...(fn.http.includes("api") && config.exposure.release
            ? ["ERRTRAQ_RELEASE_URL"]
            : []),
          ...(fn.http.includes("api") && config.apiCorsOrigins
            ? ["ERRTRAQ_API_CORS_ORIGINS"]
            : []),
          ...(fn.http.includes("api") && config.ui
            ? ["ERRTRAQ_UI_ASSETS_SHA256", "ERRTRAQ_UI_SHELL"]
            : []),
          ...(fn.roles.includes("issuer") ? ["ERRTRAQ_ISSUER_CONFIG"] : []),
        ].sort(),
      ]),
    ),
    expected_assets: Object.fromEntries(
      view.functions
        .filter((fn) => config.ui && fn.http.includes("api"))
        .map((fn) => [
          fn.id,
          {
            directory: "./ui/workers",
            first: ["/", "/index.html", "/api", "/api/*", "/_errtraq/*"],
            not_found: "none",
            headers: UI_ASSET_HEADERS,
          },
        ]),
    ),
    expected_ingest_url: urlOf("ingest"),
    expected_api_url: urlOf("api"),
    expected_release_url: urlOf("release"),
  };
  writeFileSync(
    resolve(target, "expectations.tf.json"),
    `${JSON.stringify({ output: Object.fromEntries(Object.entries(expectations).map(([key, value]) => [key, { value }])) }, null, 2)}\n`,
  );
  mkdirSync(resolve(target, "tests"), { recursive: true });
  // The issuer key set is a stack variable of the issuer fixture only.
  writeFileSync(
    resolve(target, "tests/root.tftest.hcl"),
    (name === "cloudflare-issuer"
      ? test
      : test.replace(/^ {2}ISSUER_JWKS .*\n/m, "")
    ).replace(
      name === "cloudflare-hyperdrive" ? /$^/ : /^ {2}mysql_password .*\n/m,
      "",
    ),
  );
  return target;
}
