locals {
  script_names = { for id in keys(var.functions) : id => "${var.name}-${id}" }
  custom_domains = {
    for id, fn in var.functions : id => fn.exposure if fn.exposure.kind == "custom_domain"
  }
  urls = {
    for id, fn in var.functions : id => (
      fn.exposure.kind == "custom_domain" ? "https://${fn.exposure.hostname}" :
      fn.exposure.kind == "workers_dev" ? "https://${local.script_names[id]}.${fn.exposure.subdomain}.workers.dev" :
      ""
    )
  }
  ingest_urls    = [for id in sort(keys(var.functions)) : local.urls[id] if contains(var.functions[id].http, "ingest") && local.urls[id] != ""]
  api_urls       = [for id in sort(keys(var.functions)) : local.urls[id] if contains(var.functions[id].http, "api") && local.urls[id] != ""]
  issuer_urls    = [for id in sort(keys(var.functions)) : local.urls[id] if contains(var.functions[id].http, "issuer") && local.urls[id] != ""]
  release_urls   = [for id in sort(keys(var.functions)) : local.urls[id] if contains(var.functions[id].http, "release") && local.urls[id] != ""]
  bootstrap_urls = [for id in sort(keys(var.functions)) : local.urls[id] if contains(var.functions[id].roles, "bootstrap") && local.urls[id] != ""]
  # The sign-in settings reach the Workers that serve the API or the release surface; the browser
  # origins reach the API only. The release origin is derived from the release Worker's own route
  # (a script name and a hostname, never an attribute of its resource), so the API's variable
  # creates no dependency cycle; it tells the API where to send a refused release write.
  release_url_vars = length(local.release_urls) > 0 ? { ERRTRAQ_RELEASE_URL = local.release_urls[0] } : {}
  auth_vars        = var.auth_config == null ? {} : { ERRTRAQ_AUTH_CONFIG = jsonencode(var.auth_config) }
  # The issuer settings reach only the Worker that has the issuer role.
  issuer_vars = var.issuer_config == null ? {} : { ERRTRAQ_ISSUER_CONFIG = jsonencode(var.issuer_config) }
  cors_vars   = var.api_cors_origins == null ? {} : { ERRTRAQ_API_CORS_ORIGINS = jsonencode(var.api_cors_origins) }
  # The built UI (`errtraq build` writes <build>/ui/workers: the identity copy of every file, nothing
  # precompressed) sits beside the function directories, like the Lambda static site's copy. The
  # provider has no input that detects a changed file, so the content hash of the directory rides in
  # a variable of the script: a changed UI changes the script, and applying it uploads the directory.
  asset_directories = { for id, fn in var.functions : id => "${dirname(dirname(fn.artifact))}/ui/workers" if fn.assets != null }
  asset_hashes = {
    for id, directory in local.asset_directories : id => sha256(join("\n", [
      for file in sort(tolist(fileset(directory, "**"))) : "${file}:${filesha256("${directory}/${file}")}"
    ]))
  }
  # The unrendered shell of the UI's Worker (see ui-shell.tf); the Worker answers navigations with
  # the rendered one, carried as a variable.
  ui_shell_template = join("", [for id, fn in var.functions : file("${dirname(dirname(fn.artifact))}/ui/site/index.html") if fn.assets != null])
  ui_vars           = { for id, hash in local.asset_hashes : id => merge({ ERRTRAQ_UI_ASSETS_SHA256 = hash }, local.ui_shell == null ? {} : { ERRTRAQ_UI_SHELL = local.ui_shell }) }
  vars = {
    for id, fn in var.functions : id => merge(
      fn.vars,
      contains(fn.http, "api") ? merge(local.auth_vars, local.cors_vars, local.release_url_vars) : {},
      contains(fn.http, "release") && !contains(fn.http, "api") ? local.auth_vars : {},
      contains(fn.roles, "issuer") ? local.issuer_vars : {},
      lookup(local.ui_vars, id, {}),
    )
  }
  # A Worker with a Hyperdrive binding talks to MySQL through mysql2, which needs the Node.js
  # built-ins (net, tls, crypto, ...) that the `nodejs_compat` flag provides.
  compatibility_flags = {
    for id, fn in var.functions : id => length(fn.hyperdrive) == 0 ? [] : ["nodejs_compat"]
  }
  # Plain-text variables and resource bindings; secret_text bindings are deliberately absent (see
  # keep_bindings on the script).
  bindings = {
    for id, fn in var.functions : id => concat(
      [for name in sort(keys(local.vars[id])) : { type = "plain_text", name = name, text = local.vars[id][name] }],
      [for name in sort(keys(fn.d1)) : { type = "d1", name = name, id = fn.d1[name] }],
      [for name in sort(keys(fn.hyperdrive)) : { type = "hyperdrive", name = name, id = fn.hyperdrive[name] }],
      [for name in sort(keys(fn.r2)) : { type = "r2_bucket", name = name, bucket_name = fn.r2[name] }],
      [for name in sort(keys(fn.queues)) : { type = "queue", name = name, queue_name = fn.queues[name] }],
    )
  }
}
# The script is the uploaded ES module built by `errtraq build`. Secret values never pass through
# Terraform: the operator sets each secret_text binding named in `secret_names` with the Workers
# API or dashboard, and keep_bindings stops the next apply from removing it.
resource "cloudflare_workers_script" "function" {
  for_each            = var.functions
  account_id          = var.account_id
  script_name         = local.script_names[each.key]
  main_module         = "index.mjs"
  content_file        = each.value.artifact
  content_sha256      = filesha256(each.value.artifact)
  compatibility_date  = var.compatibility_date
  compatibility_flags = local.compatibility_flags[each.key]
  bindings            = local.bindings[each.key]
  keep_bindings       = ["secret_text"]
  # Static assets (the web UI) of the API Worker. Cloudflare answers a file request from the assets
  # without running the Worker, except for the run_worker_first routes (the shell, the API and the
  # internal routes, which no file may shadow). A request that matches no file runs the Worker, which
  # sends the rendered shell (ERRTRAQ_UI_SHELL) for navigations only: not_found_handling stays "none"
  # because the provider's single-page-application mode answers every unmatched request with the
  # shell once run_worker_first rules exist. Provider 5.29 schema: assets.directory, assets.config.
  assets = each.value.assets == null ? null : {
    directory = local.asset_directories[each.key]
    config = {
      html_handling      = each.value.assets.html_handling
      not_found_handling = each.value.assets.not_found_handling
      run_worker_first   = each.value.assets.run_worker_first
      headers            = each.value.assets.headers
    }
  }
  limits = each.value.cpu_ms == null && each.value.subrequests == null ? null : {
    cpu_ms      = each.value.cpu_ms
    subrequests = each.value.subrequests
  }
}
# Every script states its workers.dev route explicitly, so a Worker without an exposure entry is
# not reachable by accident (the bootstrap Worker above all).
resource "cloudflare_workers_script_subdomain" "function" {
  for_each         = var.functions
  account_id       = var.account_id
  script_name      = cloudflare_workers_script.function[each.key].script_name
  enabled          = each.value.exposure.kind == "workers_dev"
  previews_enabled = false
}
resource "cloudflare_workers_custom_domain" "function" {
  for_each   = local.custom_domains
  account_id = var.account_id
  hostname   = each.value.hostname
  service    = cloudflare_workers_script.function[each.key].script_name
  zone_id    = each.value.zone_id
}
# The consumer is attached here, beside its script: a consumer needs an existing script, and the
# queues module cannot depend on this one (the script's producer bindings need the queue names).
resource "cloudflare_queue_consumer" "consumer" {
  for_each          = var.queue_consumers
  account_id        = var.account_id
  queue_id          = each.value.queue_id
  type              = "worker"
  script_name       = cloudflare_workers_script.function[each.value.function_id].script_name
  dead_letter_queue = each.value.dlq_name
  settings = {
    batch_size       = each.value.batch_size
    max_wait_time_ms = each.value.max_batch_wait_sec * 1000
    max_concurrency  = each.value.max_concurrency
    max_retries      = each.value.max_retries
    retry_delay      = each.value.retry_delay_sec
  }
}
resource "cloudflare_workers_cron_trigger" "function" {
  for_each    = var.cron_schedules
  account_id  = var.account_id
  script_name = cloudflare_workers_script.function[each.key].script_name
  schedules   = [for cron in each.value : { cron = cron }]
}
