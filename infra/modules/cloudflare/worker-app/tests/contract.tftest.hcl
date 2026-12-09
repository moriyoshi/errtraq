mock_provider "cloudflare" {}
variables {
  name       = "example"
  account_id = "0123456789abcdef0123456789abcdef"
}
run "functions_triggers_and_urls" {
  command = apply
  variables {
    functions = {
      ingest = {
        roles    = ["ingest"]
        http     = ["ingest"]
        artifact = "tests/index.mjs"
        exposure = { kind = "custom_domain", hostname = "ingest.example.com", zone_id = "fedcba9876543210fedcba9876543210" }
        vars     = { ERRTRAQ_LOG_LEVEL = "info", ERRTRAQ_INGEST_RATE_LIMIT = "60" }
        d1       = { ERRTRAQ_STORE_D1 = "11111111-1111-1111-1111-111111111111", ERRTRAQ_KV_D1 = "22222222-2222-2222-2222-222222222222" }
        r2       = { ERRTRAQ_BLOB_R2 = "example-blob" }
        queues   = { ERRTRAQ_QUEUE_SHARED = "example-shared" }
      }
      api = {
        roles        = ["api"]
        http         = ["api"]
        artifact     = "tests/index.mjs"
        cpu_ms       = 60000
        subrequests  = 5000
        exposure     = { kind = "workers_dev", subdomain = "operator" }
        d1           = { ERRTRAQ_STORE_D1 = "11111111-1111-1111-1111-111111111111" }
        r2           = { ERRTRAQ_BLOB_R2 = "example-blob" }
        secret_names = ["ERRTRAQ_SECRET_PEPPER"]
      }
      consumer = {
        roles    = ["consumer"]
        http     = []
        artifact = "tests/index.mjs"
        exposure = { kind = "none" }
        vars     = { ERRTRAQ_QUEUE_SOURCE_SHARED = "example-shared" }
        d1       = { ERRTRAQ_STORE_D1 = "11111111-1111-1111-1111-111111111111" }
        r2       = { ERRTRAQ_BLOB_R2 = "example-blob" }
      }
      cron = {
        roles    = ["cron"]
        http     = []
        artifact = "tests/index.mjs"
        exposure = { kind = "none" }
        r2       = { ERRTRAQ_BLOB_R2 = "example-blob" }
        queues   = { ERRTRAQ_QUEUE_SHARED = "example-shared" }
      }
      bootstrap = {
        roles        = ["bootstrap"]
        http         = []
        artifact     = "tests/index.mjs"
        exposure     = { kind = "none" }
        d1           = { ERRTRAQ_STORE_D1 = "11111111-1111-1111-1111-111111111111", ERRTRAQ_KV_D1 = "22222222-2222-2222-2222-222222222222" }
        secret_names = ["ERRTRAQ_BOOTSTRAP_TOKEN"]
      }
    }
    queue_consumers = {
      shared = {
        function_id        = "consumer"
        queue_id           = "33333333333333333333333333333333"
        queue_name         = "example-shared"
        dlq_name           = "example-shared-dlq"
        batch_size         = 25
        max_batch_wait_sec = 2
        max_concurrency    = 4
        max_retries        = 4
        retry_delay_sec    = 30
      }
    }
    cron_schedules = {
      cron = ["*/5 * * * *", "*/15 * * * *"]
    }
  }
  assert {
    condition     = alltrue([for id in ["ingest", "api", "consumer", "cron", "bootstrap"] : cloudflare_workers_script.function[id].script_name == "example-${id}"])
    error_message = "One script per function, named <stack>-<function id>."
  }
  assert {
    condition     = alltrue([for id, script in cloudflare_workers_script.function : script.main_module == "index.mjs" && script.content_file == "tests/index.mjs" && script.content_sha256 == filesha256("tests/index.mjs") && script.compatibility_date == "2026-01-01"])
    error_message = "Each script uploads the built ES module as its main module, with its hash and the compatibility date."
  }
  assert {
    condition     = alltrue([for id, script in cloudflare_workers_script.function : contains(script.keep_bindings, "secret_text")])
    error_message = "Secret bindings are set outside Terraform and must survive every apply."
  }
  assert {
    condition     = length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.type == "plain_text"]) == 2 && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.type == "d1"]) == 2 && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.type == "r2_bucket"]) == 1 && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.type == "queue"]) == 1
    error_message = "Variables and the D1, R2 and queue bindings reach the script."
  }
  assert {
    condition     = one([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_STORE_D1"]).id == "11111111-1111-1111-1111-111111111111" && one([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_BLOB_R2"]).bucket_name == "example-blob" && one([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_QUEUE_SHARED"]).queue_name == "example-shared"
    error_message = "D1 bindings carry the database id, R2 the bucket name and queues the queue name."
  }
  assert {
    condition     = cloudflare_workers_script.function["api"].limits.cpu_ms == 60000 && cloudflare_workers_script.function["api"].limits.subrequests == 5000 && cloudflare_workers_script.function["ingest"].limits == null
    error_message = "Limits are set only when configured."
  }
  assert {
    condition     = toset(keys(cloudflare_workers_custom_domain.function)) == toset(["ingest"]) && cloudflare_workers_custom_domain.function["ingest"].hostname == "ingest.example.com" && cloudflare_workers_custom_domain.function["ingest"].service == "example-ingest" && cloudflare_workers_custom_domain.function["ingest"].zone_id == "fedcba9876543210fedcba9876543210"
    error_message = "Only a custom-domain exposure creates a custom domain."
  }
  assert {
    condition     = cloudflare_workers_script_subdomain.function["api"].enabled == true && alltrue([for id in ["ingest", "consumer", "cron", "bootstrap"] : cloudflare_workers_script_subdomain.function[id].enabled == false]) && alltrue([for id, subdomain in cloudflare_workers_script_subdomain.function : subdomain.previews_enabled == false])
    error_message = "workers.dev is on only for an explicit workers_dev exposure and explicitly off for every other script, previews included."
  }
  assert {
    condition     = cloudflare_queue_consumer.consumer["shared"].script_name == "example-consumer" && cloudflare_queue_consumer.consumer["shared"].type == "worker" && cloudflare_queue_consumer.consumer["shared"].queue_id == "33333333333333333333333333333333" && cloudflare_queue_consumer.consumer["shared"].dead_letter_queue == "example-shared-dlq"
    error_message = "The consumer attaches the consuming script to its queue and dead-letter queue."
  }
  assert {
    condition     = cloudflare_queue_consumer.consumer["shared"].settings.batch_size == 25 && cloudflare_queue_consumer.consumer["shared"].settings.max_wait_time_ms == 2000 && cloudflare_queue_consumer.consumer["shared"].settings.max_concurrency == 4 && cloudflare_queue_consumer.consumer["shared"].settings.max_retries == 4 && cloudflare_queue_consumer.consumer["shared"].settings.retry_delay == 30
    error_message = "Consumer settings reach the resource (wait time in milliseconds)."
  }
  assert {
    condition     = toset(keys(cloudflare_workers_cron_trigger.function)) == toset(["cron"]) && cloudflare_workers_cron_trigger.function["cron"].script_name == "example-cron" && toset([for schedule in cloudflare_workers_cron_trigger.function["cron"].schedules : schedule.cron]) == toset(["*/5 * * * *", "*/15 * * * *"])
    error_message = "One cron trigger per script lists its distinct schedules."
  }
  assert {
    condition     = output.ingest_url == "https://ingest.example.com" && output.api_url == "https://example-api.operator.workers.dev" && output.bootstrap_url == ""
    error_message = "URLs are the custom domain or the workers.dev address; an unrouted Worker has none."
  }
  assert {
    condition     = output.script_names["bootstrap"] == "example-bootstrap" && jsonencode(output.secret_names["bootstrap"]) == jsonencode(["ERRTRAQ_BOOTSTRAP_TOKEN"]) && jsonencode(output.secret_names["api"]) == jsonencode(["ERRTRAQ_SECRET_PEPPER"]) && length(output.secret_names["cron"]) == 0
    error_message = "Outputs name the scripts and the secrets the operator sets."
  }
}
run "no_consumer_or_cron_without_inputs" {
  command = apply
  variables {
    functions = {
      ingest = {
        roles    = ["ingest"]
        http     = ["ingest"]
        artifact = "tests/index.mjs"
        exposure = { kind = "workers_dev", subdomain = "operator" }
      }
    }
  }
  assert {
    condition     = length(cloudflare_queue_consumer.consumer) == 0 && length(cloudflare_workers_cron_trigger.function) == 0 && length(cloudflare_workers_custom_domain.function) == 0
    error_message = "Consumers, cron triggers and domains exist only when asked for."
  }
  assert {
    condition     = length(cloudflare_workers_script.function["ingest"].bindings) == 0
    error_message = "A script with no variables or resources has no bindings."
  }
}
run "a_bootstrap_worker_is_reachable_only_when_the_operator_says_so" {
  command = apply
  variables {
    functions = {
      bootstrap = {
        roles        = ["bootstrap"]
        http         = []
        artifact     = "tests/index.mjs"
        exposure     = { kind = "custom_domain", hostname = "bootstrap.example.com", zone_id = "fedcba9876543210fedcba9876543210" }
        secret_names = ["ERRTRAQ_BOOTSTRAP_TOKEN"]
      }
    }
  }
  assert {
    condition     = output.bootstrap_url == "https://bootstrap.example.com" && output.ingest_url == "" && output.api_url == ""
    error_message = "The bootstrap URL is its configured hostname."
  }
}
run "rejects_a_bootstrap_worker_without_the_token" {
  command = plan
  variables {
    functions = {
      bootstrap = {
        roles    = ["bootstrap"]
        http     = []
        artifact = "tests/index.mjs"
        exposure = { kind = "none" }
      }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_a_bootstrap_worker_that_serves_http" {
  command = plan
  variables {
    functions = {
      bootstrap = {
        roles        = ["bootstrap"]
        http         = ["api"]
        artifact     = "tests/index.mjs"
        exposure     = { kind = "none" }
        secret_names = ["ERRTRAQ_BOOTSTRAP_TOKEN"]
      }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_invalid_account" {
  command = plan
  variables {
    account_id = "nope"
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
  }
  expect_failures = [var.account_id]
}
run "rejects_a_malformed_exposure" {
  command = plan
  variables {
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "custom_domain", hostname = "ingest.example.com" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_unusable_binding_names_and_duplicates" {
  command = plan
  variables {
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "none" }, vars = { "bad-name" = "x" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_a_binding_name_used_twice" {
  command = plan
  variables {
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "none" }, vars = { SAME = "x" }, r2 = { SAME = "bucket" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_a_consumer_of_an_unknown_function" {
  command = plan
  variables {
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
    queue_consumers = {
      shared = { function_id = "missing", queue_id = "q", queue_name = "example-shared" }
    }
  }
  expect_failures = [var.queue_consumers]
}
run "rejects_out_of_range_consumer_settings" {
  command = plan
  variables {
    functions = {
      consumer = { roles = ["consumer"], http = [], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
    queue_consumers = {
      shared = { function_id = "consumer", queue_id = "q", queue_name = "example-shared", batch_size = 101 }
    }
  }
  expect_failures = [var.queue_consumers]
}
run "rejects_cron_for_an_unknown_function_and_bad_expressions" {
  command = plan
  variables {
    functions = {
      cron = { roles = ["cron"], http = [], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
    cron_schedules = { cron = ["every minute"] }
  }
  expect_failures = [var.cron_schedules]
}
run "sign_in_settings_reach_only_the_api_workers" {
  command = apply
  variables {
    auth_config = {
      issuers = [{ preset = "errtraq", issuer = "errtraq:example", jwks = { keys = [] } }]
    }
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
      api    = { roles = ["api"], http = ["api"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
  }
  assert {
    condition     = length([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_AUTH_CONFIG"]) == 1 && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_AUTH_CONFIG"]) == 0
    error_message = "ERRTRAQ_AUTH_CONFIG belongs to the Worker that serves the API only."
  }
  assert {
    condition     = jsondecode(one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_AUTH_CONFIG"]).text).issuers[0].issuer == "errtraq:example"
    error_message = "The sign-in settings are delivered as JSON."
  }
}
run "the_issuer_worker_holds_the_signing_secret_and_its_settings_alone" {
  command = apply
  variables {
    issuer_config = { issuer = "errtraq:example", audience = "errtraq", apiMaxLifetimeSec = 86400, tokenIssuer = { publicUrl = "https://tokens.example.com", clients = [] } }
    functions = {
      api    = { roles = ["api"], http = ["api"], artifact = "tests/index.mjs", exposure = { kind = "none" }, d1 = { ERRTRAQ_STORE_D1 = "11111111-1111-1111-1111-111111111111" } }
      issuer = { roles = ["issuer"], http = ["issuer"], artifact = "tests/index.mjs", exposure = { kind = "custom_domain", hostname = "tokens.example.com", zone_id = "fedcba9876543210fedcba9876543210" }, secret_names = ["ERRTRAQ_SIGNER_JWK"] }
    }
  }
  assert {
    condition     = output.issuer_url == "https://tokens.example.com" && jsonencode(output.secret_names["issuer"]) == jsonencode(["ERRTRAQ_SIGNER_JWK"]) && length(output.secret_names["api"]) == 0
    error_message = "The signing key secret is declared on the issuer Worker only, and the issuer has its own URL."
  }
  assert {
    condition     = length([for binding in cloudflare_workers_script.function["issuer"].bindings : binding if binding.name == "ERRTRAQ_ISSUER_CONFIG"]) == 1 && length([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_ISSUER_CONFIG"]) == 0 && length([for binding in cloudflare_workers_script.function["issuer"].bindings : binding if binding.type == "d1" || binding.type == "r2_bucket" || binding.type == "queue"]) == 0
    error_message = "The issuer settings belong to the issuer Worker, which has no D1, R2 or queue binding."
  }
}
run "rejects_an_issuer_worker_that_shares_a_script" {
  command = plan
  variables {
    issuer_config = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
    functions = {
      shared = { roles = ["api", "issuer"], http = ["api", "issuer"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_an_issuer_worker_sharing_a_script_with_another_role" {
  command = plan
  variables {
    issuer_config = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
    functions = {
      shared = { roles = ["consumer", "issuer"], http = ["issuer"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_an_issuer_worker_without_a_route" {
  command = plan
  variables {
    issuer_config = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
    functions = {
      issuer = { roles = ["issuer"], http = ["issuer"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_issuer_settings_without_an_issuer_worker" {
  command = plan
  variables {
    issuer_config = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
    functions = {
      api = { roles = ["api"], http = ["api"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
  }
  expect_failures = [var.issuer_config]
}
run "rejects_an_issuer_worker_without_settings" {
  command = plan
  variables {
    functions = {
      issuer = { roles = ["issuer"], http = ["issuer"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
    }
  }
  expect_failures = [var.issuer_config]
}
run "the_release_worker_has_its_own_route_and_the_api_learns_its_origin" {
  command = apply
  variables {
    auth_config = {
      issuers = [{ preset = "errtraq", issuer = "errtraq:example", jwks = { keys = [] } }]
    }
    api_cors_origins = ["https://ui.example.com"]
    functions = {
      api     = { roles = ["api"], http = ["api"], artifact = "tests/index.mjs", exposure = { kind = "custom_domain", hostname = "api.example.com", zone_id = "fedcba9876543210fedcba9876543210" }, r2 = { ERRTRAQ_BLOB_R2 = "example-blob" } }
      release = { roles = ["release"], http = ["release"], artifact = "tests/index.mjs", cpu_ms = 60000, exposure = { kind = "custom_domain", hostname = "release.example.com", zone_id = "fedcba9876543210fedcba9876543210" }, d1 = { ERRTRAQ_STORE_D1 = "11111111-1111-1111-1111-111111111111" }, r2 = { ERRTRAQ_BLOB_R2 = "example-blob" } }
    }
  }
  assert {
    condition     = output.release_url == "https://release.example.com" && output.api_url == "https://api.example.com"
    error_message = "The release Worker has its own URL."
  }
  assert {
    condition     = one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_RELEASE_URL"]).text == "https://release.example.com" && length([for binding in cloudflare_workers_script.function["release"].bindings : binding if binding.name == "ERRTRAQ_RELEASE_URL"]) == 0
    error_message = "The API Worker learns the release origin from the module; the release Worker does not need it."
  }
  assert {
    condition     = length([for binding in cloudflare_workers_script.function["release"].bindings : binding if binding.name == "ERRTRAQ_AUTH_CONFIG"]) == 1 && length([for binding in cloudflare_workers_script.function["release"].bindings : binding if binding.name == "ERRTRAQ_API_CORS_ORIGINS"]) == 0
    error_message = "The release Worker gets the sign-in settings but no browser origins."
  }
  assert {
    condition     = cloudflare_workers_script.function["release"].limits.cpu_ms == 60000 && length(cloudflare_workers_custom_domain.function) == 2 && cloudflare_workers_custom_domain.function["release"].hostname == "release.example.com" && cloudflare_workers_custom_domain.function["release"].service == "example-release"
    error_message = "The release script carries its limits and its custom domain."
  }
  assert {
    condition     = length(cloudflare_workers_script.function["release"].bindings) == length([for binding in cloudflare_workers_script.function["release"].bindings : binding if contains(["plain_text", "d1", "r2_bucket"], binding.type)])
    error_message = "The release Worker has variables and D1 and R2 bindings only."
  }
}
run "the_release_origin_follows_a_workers_dev_route" {
  command = apply
  variables {
    functions = {
      api     = { roles = ["api"], http = ["api"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
      release = { roles = ["release"], http = ["release"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
    }
  }
  assert {
    condition     = output.release_url == "https://example-release.operator.workers.dev" && one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_RELEASE_URL"]).text == "https://example-release.operator.workers.dev"
    error_message = "A workers.dev release route yields the script's address."
  }
}
run "no_release_role_means_an_empty_url_and_no_variable" {
  command = apply
  variables {
    functions = {
      api = { roles = ["api"], http = ["api"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
  }
  assert {
    condition     = output.release_url == "" && length([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_RELEASE_URL"]) == 0
    error_message = "Without the role there is no release URL and the API gets no variable."
  }
}
run "rejects_a_release_worker_that_shares_a_script" {
  command = plan
  variables {
    functions = {
      shared = { roles = ["api", "release"], http = ["api", "release"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_a_release_worker_without_a_route" {
  command = plan
  variables {
    functions = {
      release = { roles = ["release"], http = ["release"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_two_release_workers" {
  command = plan
  variables {
    functions = {
      one = { roles = ["release"], http = ["release"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
      two = { roles = ["release"], http = ["release"], artifact = "tests/index.mjs", exposure = { kind = "workers_dev", subdomain = "operator" } }
    }
  }
  expect_failures = [var.functions]
}
run "the_api_worker_serves_the_ui_as_static_assets" {
  command = apply
  variables {
    api_cors_origins         = ["https://ui.example.com"]
    ui_config                = { auth = "proxy", proxyLogoutUrl = "https://team.cloudflareaccess.com/cdn-cgi/access/logout" }
    ui_shell_template_sha256 = "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE="
    functions = {
      ingest = { roles = ["ingest"], http = ["ingest"], artifact = "tests/index.mjs", exposure = { kind = "none" } }
      api = {
        roles    = ["api"]
        http     = ["api"]
        artifact = "tests/build/api/index.mjs"
        exposure = { kind = "none" }
        assets = {
          run_worker_first = ["/", "/index.html", "/api", "/api/*", "/_errtraq/*"]
          headers          = "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n"
        }
      }
    }
  }
  assert {
    condition     = one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_UI_SHELL"]).text == "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"connect-src 'self'\"><script type=\"application/json\" id=\"errtraq-config\">{\"auth\":\"proxy\",\"proxyLogoutUrl\":\"https://team.cloudflareaccess.com/cdn-cgi/access/logout\"}</script>\n" && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_UI_SHELL"]) == 0
    error_message = "The Worker with the assets carries the shell rendered with the UI settings, and no other Worker does."
  }
  assert {
    condition     = cloudflare_workers_script.function["api"].assets.directory == "tests/build/ui/workers" && cloudflare_workers_script.function["ingest"].assets == null
    error_message = "Only the API Worker gets the UI, from <build>/ui/workers beside the function directories."
  }
  assert {
    condition     = jsonencode(cloudflare_workers_script.function["api"].assets.config.run_worker_first) == jsonencode(["/", "/index.html", "/api", "/api/*", "/_errtraq/*"]) && cloudflare_workers_script.function["api"].assets.config.not_found_handling == "none" && cloudflare_workers_script.function["api"].assets.config.html_handling == "auto-trailing-slash"
    error_message = "The shell, the API and internal routes run the Worker first, and Cloudflare never answers a missing file with the shell itself."
  }
  assert {
    condition     = can(regex("immutable", cloudflare_workers_script.function["api"].assets.config.headers))
    error_message = "The _headers rules reach the asset configuration."
  }
  assert {
    condition     = one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_UI_ASSETS_SHA256"]).text == sha256("assets/app-abc123.js:${filesha256("tests/build/ui/workers/assets/app-abc123.js")}\nindex.html:${filesha256("tests/build/ui/workers/index.html")}") && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_UI_ASSETS_SHA256"]) == 0
    error_message = "The content hash of the uploaded files changes the script when any file changes."
  }
  assert {
    condition     = jsondecode(one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_API_CORS_ORIGINS"]).text)[0] == "https://ui.example.com" && length([for binding in cloudflare_workers_script.function["ingest"].bindings : binding if binding.name == "ERRTRAQ_API_CORS_ORIGINS"]) == 0
    error_message = "The CORS origins belong to the Worker that serves the API only."
  }
}
run "rejects_assets_on_a_worker_that_also_serves_ingest" {
  command = plan
  variables {
    functions = {
      shared = {
        roles    = ["ingest", "api"]
        http     = ["ingest", "api"]
        artifact = "tests/build/api/index.mjs"
        exposure = { kind = "none" }
        assets   = { run_worker_first = ["/api/*"] }
      }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_run_worker_first_rules_that_cannot_route" {
  command = plan
  variables {
    functions = {
      api = {
        roles    = ["api"]
        http     = ["api"]
        artifact = "tests/build/api/index.mjs"
        exposure = { kind = "none" }
        assets   = { run_worker_first = ["api/*"] }
      }
    }
  }
  expect_failures = [var.functions]
}
run "rejects_run_worker_first_with_only_negative_rules" {
  command = plan
  variables {
    functions = {
      api = {
        roles    = ["api"]
        http     = ["api"]
        artifact = "tests/build/api/index.mjs"
        exposure = { kind = "none" }
        assets   = { run_worker_first = ["!/assets/*"] }
      }
    }
  }
  expect_failures = [var.functions]
}
# The cron Worker watches the dead-letter queues through a producer binding named ERRTRAQ_DLQ_<KEY>; it is an
# ordinary queue binding to the dead-letter queue, so no other Worker (here, the consumer) gets it.
run "cron_holds_dead_letter_queue_bindings" {
  command = apply
  variables {
    functions = {
      consumer = {
        roles    = ["consumer"]
        http     = []
        artifact = "tests/index.mjs"
        exposure = { kind = "none" }
        queues   = {}
      }
      cron = {
        roles    = ["cron"]
        http     = []
        artifact = "tests/index.mjs"
        exposure = { kind = "none" }
        queues   = { ERRTRAQ_QUEUE_SHARED = "example-shared", ERRTRAQ_DLQ_SHARED = "example-shared-dlq", ERRTRAQ_DLQ_NOTIFICATIONS = "example-notifications-dlq" }
      }
    }
  }
  assert {
    condition     = one([for binding in cloudflare_workers_script.function["cron"].bindings : binding if binding.name == "ERRTRAQ_DLQ_NOTIFICATIONS"]).type == "queue" && one([for binding in cloudflare_workers_script.function["cron"].bindings : binding if binding.name == "ERRTRAQ_DLQ_NOTIFICATIONS"]).queue_name == "example-notifications-dlq" && one([for binding in cloudflare_workers_script.function["cron"].bindings : binding if binding.name == "ERRTRAQ_DLQ_SHARED"]).queue_name == "example-shared-dlq"
    error_message = "The cron Worker's dead-letter bindings are queue bindings to the dead-letter queues."
  }
  assert {
    condition     = length([for binding in cloudflare_workers_script.function["consumer"].bindings : binding if startswith(binding.name, "ERRTRAQ_DLQ_")]) == 0
    error_message = "A Worker without the binding in its input has no dead-letter binding."
  }
}
run "hyperdrive_binding_enables_nodejs_compat_for_that_worker_only" {
  command = apply
  variables {
    functions = {
      api = {
        roles      = ["api"]
        http       = ["api"]
        artifact   = "tests/index.mjs"
        exposure   = { kind = "workers_dev", subdomain = "operator" }
        hyperdrive = { ERRTRAQ_STORE_HYPERDRIVE = "0123456789abcdef0123456789abcdef" }
      }
      cron = {
        roles    = ["cron"]
        http     = []
        artifact = "tests/index.mjs"
        exposure = { kind = "none" }
      }
    }
  }
  assert {
    condition     = one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_STORE_HYPERDRIVE"]).type == "hyperdrive" && one([for binding in cloudflare_workers_script.function["api"].bindings : binding if binding.name == "ERRTRAQ_STORE_HYPERDRIVE"]).id == "0123456789abcdef0123456789abcdef"
    error_message = "A Hyperdrive binding carries the configuration id."
  }
  assert {
    condition     = toset(cloudflare_workers_script.function["api"].compatibility_flags) == toset(["nodejs_compat"]) && length(cloudflare_workers_script.function["cron"].compatibility_flags) == 0
    error_message = "mysql2 needs nodejs_compat, which only a Worker with a Hyperdrive binding gets."
  }
}
run "rejects_duplicate_binding_names_across_hyperdrive_and_d1" {
  command = plan
  variables {
    functions = {
      api = {
        roles      = ["api"]
        http       = ["api"]
        artifact   = "tests/index.mjs"
        exposure   = { kind = "none" }
        d1         = { SAME = "11111111-1111-1111-1111-111111111111" }
        hyperdrive = { SAME = "0123456789abcdef0123456789abcdef" }
      }
    }
  }
  expect_failures = [var.functions]
}
run "the_ui_shell_refuses_a_template_other_than_the_verified_one" {
  command = plan
  variables {
    ui_config                = { auth = "proxy" }
    ui_shell_template_sha256 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
    functions = {
      api = {
        roles    = ["api"]
        http     = ["api"]
        artifact = "tests/build/api/index.mjs"
        exposure = { kind = "none" }
        assets   = { run_worker_first = ["/", "/index.html", "/api", "/api/*", "/_errtraq/*"] }
      }
    }
  }
  expect_failures = [terraform_data.ui_shell]
}
