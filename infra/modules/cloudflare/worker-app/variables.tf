variable "name" {
  type        = string
  description = "Stack name; each Worker script is named <name>-<function id>."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "account_id" {
  type        = string
  description = "Cloudflare account identifier (32 hexadecimal characters) that owns the Workers."
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account identifier."
  }
}
variable "compatibility_date" {
  type        = string
  description = "compatibility_date of every script."
  default     = "2026-01-01"
  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", var.compatibility_date))
    error_message = "compatibility_date must be a YYYY-MM-DD date."
  }
}
variable "functions" {
  type = map(object({
    roles       = list(string)
    http        = list(string)
    artifact    = string
    cpu_ms      = optional(number)
    subrequests = optional(number)
    exposure = object({
      kind      = string
      subdomain = optional(string)
      hostname  = optional(string)
      zone_id   = optional(string)
    })
    assets = optional(object({
      html_handling      = optional(string, "auto-trailing-slash")
      not_found_handling = optional(string, "none")
      run_worker_first   = list(string)
      headers            = optional(string)
    }))
    vars         = optional(map(string), {})
    d1           = optional(map(string), {})
    hyperdrive   = optional(map(string), {})
    r2           = optional(map(string), {})
    queues       = optional(map(string), {})
    secret_names = optional(list(string), [])
  }))
  description = "Workers keyed by physical function id: roles, HTTP exposure, the uploaded ES module (artifact path), limits, plain-text variables and the D1, Hyperdrive, R2 and queue bindings (binding name to database id, Hyperdrive configuration id, bucket name and queue name). secret_names lists the secret_text bindings the operator sets outside Terraform."
  validation {
    condition = length(var.functions) > 0 && alltrue([for id, fn in var.functions :
      can(regex("^[a-z][a-z0-9_-]{0,19}$", id)) &&
      contains(["none", "workers_dev", "custom_domain"], fn.exposure.kind) &&
      (fn.exposure.kind != "workers_dev" || (fn.exposure.subdomain != null && can(regex("^[a-z0-9][a-z0-9-]{0,62}$", coalesce(fn.exposure.subdomain, "-"))))) &&
      (fn.exposure.kind != "custom_domain" || (fn.exposure.hostname != null && fn.exposure.zone_id != null && can(regex("^[0-9a-f]{32}$", coalesce(fn.exposure.zone_id, "-"))))) &&
      (fn.cpu_ms == null || (coalesce(fn.cpu_ms, 1) >= 1 && coalesce(fn.cpu_ms, 1) <= 300000 && floor(coalesce(fn.cpu_ms, 1)) == coalesce(fn.cpu_ms, 1))) &&
      (fn.subrequests == null || (coalesce(fn.subrequests, 1) >= 1 && floor(coalesce(fn.subrequests, 1)) == coalesce(fn.subrequests, 1)))
    ])
    error_message = "functions need lowercase identifier keys (a script name <name>-<id> is then at most 61 characters), an exposure of none, workers_dev (with a subdomain) or custom_domain (with a hostname and a 32-character zone_id), cpu_ms of 1-300000 and a positive integer subrequests."
  }
  validation {
    condition = alltrue(flatten([for id, fn in var.functions : [
      for name in concat(keys(fn.vars), keys(fn.d1), keys(fn.hyperdrive), keys(fn.r2), keys(fn.queues), fn.secret_names) : can(regex("^[A-Za-z_][A-Za-z0-9_]{0,63}$", name))
    ]]))
    error_message = "Binding names must be identifiers of at most 64 characters."
  }
  validation {
    condition = alltrue([for id, fn in var.functions :
      length(concat(keys(fn.vars), keys(fn.d1), keys(fn.hyperdrive), keys(fn.r2), keys(fn.queues), fn.secret_names)) == length(distinct(concat(keys(fn.vars), keys(fn.d1), keys(fn.hyperdrive), keys(fn.r2), keys(fn.queues), fn.secret_names))) &&
      length(concat(keys(fn.vars), keys(fn.d1), keys(fn.hyperdrive), keys(fn.r2), keys(fn.queues), fn.secret_names)) <= 128
    ])
    error_message = "A Worker's binding names must be distinct and at most 128 in all (variables, secrets, D1, Hyperdrive, R2 and queue bindings)."
  }
  validation {
    condition = alltrue([for id, fn in var.functions :
      fn.assets == null || (
        contains(fn.http, "api") && !contains(fn.http, "ingest") &&
        contains(["auto-trailing-slash", "force-trailing-slash", "drop-trailing-slash", "none"], fn.assets.html_handling) &&
        contains(["none", "404-page", "single-page-application"], fn.assets.not_found_handling) &&
        length(fn.assets.run_worker_first) > 0 &&
        alltrue([for rule in fn.assets.run_worker_first : can(regex("^!?/", rule))]) &&
        anytrue([for rule in fn.assets.run_worker_first : startswith(rule, "/")])
      )
    ])
    error_message = "Static assets belong to a Worker that serves the API and not ingest, with a known html_handling and not_found_handling and run_worker_first rules that start with / or !/ (at least one without the !)."
  }
  validation {
    condition = alltrue([for id, fn in var.functions :
      # The issuer role (TI-c) is its own Worker on its own route, and the only one that holds the signing key secret.
      !contains(fn.roles, "issuer") || (length(fn.roles) == 1 && length(fn.http) == 1 && contains(fn.http, "issuer") && fn.exposure.kind != "none")
    ])
    error_message = "The issuer Worker serves the issuer role alone, over HTTP, on a route of its own (workers_dev or custom_domain)."
  }
  validation {
    condition     = length([for fn in values(var.functions) : fn if contains(fn.http, "issuer")]) <= 1
    error_message = "At most one Worker may serve the issuer role."
  }
  validation {
    condition = alltrue([for id, fn in var.functions :
      # The release role (R2b) is its own Worker on its own route, outside Cloudflare Access: CI authenticates with a Bearer token.
      !contains(fn.roles, "release") || (length(fn.roles) == 1 && length(fn.http) == 1 && contains(fn.http, "release") && fn.exposure.kind != "none")
    ])
    error_message = "The release Worker serves the release role alone, over HTTP, on a route of its own (workers_dev or custom_domain)."
  }
  validation {
    condition     = length([for fn in values(var.functions) : fn if contains(fn.http, "release")]) <= 1
    error_message = "At most one Worker may serve the release role."
  }
  validation {
    condition = alltrue([for id, fn in var.functions :
      !contains(fn.roles, "bootstrap") || (contains(fn.secret_names, "ERRTRAQ_BOOTSTRAP_TOKEN") && length(fn.http) == 0)
    ])
    error_message = "The bootstrap Worker serves no ingest or API role and needs the ERRTRAQ_BOOTSTRAP_TOKEN secret."
  }
}
variable "api_cors_origins" {
  type        = any
  description = "Origins allowed to call the API from a browser (a list of exact origins); delivered as the JSON variable ERRTRAQ_API_CORS_ORIGINS to every Worker that serves the API. Null adds no CORS headers."
  default     = null
}
variable "issuer_config" {
  type        = any
  description = "Settings of the token issuer Worker (TI-c): the `iss` and `aud` of the tokens it signs, the API's lifetime cap and the policy (publicUrl, lifetimes, the client registry); delivered as the JSON variable ERRTRAQ_ISSUER_CONFIG to the Worker that has the issuer role. Public keys and ids only. Required exactly when an issuer Worker exists."
  default     = null
  validation {
    condition     = var.issuer_config == null ? true : length(jsonencode(var.issuer_config)) <= 4096
    error_message = "issuer_config must serialize to at most 4096 bytes (Workers limit one variable to 5 KB)."
  }
  validation {
    condition     = (var.issuer_config != null) == anytrue([for fn in values(var.functions) : contains(fn.roles, "issuer")])
    error_message = "issuer_config is required with an issuer Worker and invalid without one."
  }
}
variable "queue_consumers" {
  type = map(object({
    function_id        = string
    queue_id           = string
    queue_name         = string
    dlq_name           = optional(string)
    batch_size         = optional(number, 10)
    max_batch_wait_sec = optional(number, 5)
    max_concurrency    = optional(number)
    max_retries        = optional(number, 4)
    retry_delay_sec    = optional(number)
  }))
  description = "Queue consumers keyed by physical queue: the Worker that consumes it, the queue id and name (queue_name is informational), the dead-letter queue name and the consumer settings. max_retries counts redeliveries."
  default     = {}
  validation {
    condition = alltrue([for key, consumer in var.queue_consumers :
      contains(keys(var.functions), consumer.function_id) &&
      consumer.batch_size >= 1 && consumer.batch_size <= 100 && floor(consumer.batch_size) == consumer.batch_size &&
      consumer.max_batch_wait_sec >= 0 && consumer.max_batch_wait_sec <= 60 && floor(consumer.max_batch_wait_sec) == consumer.max_batch_wait_sec &&
      (consumer.max_concurrency == null || (coalesce(consumer.max_concurrency, 1) >= 1 && coalesce(consumer.max_concurrency, 1) <= 250 && floor(coalesce(consumer.max_concurrency, 1)) == coalesce(consumer.max_concurrency, 1))) &&
      consumer.max_retries >= 0 && consumer.max_retries <= 100 && floor(consumer.max_retries) == consumer.max_retries &&
      (consumer.retry_delay_sec == null || (coalesce(consumer.retry_delay_sec, 0) >= 0 && coalesce(consumer.retry_delay_sec, 0) <= 86400 && floor(coalesce(consumer.retry_delay_sec, 0)) == coalesce(consumer.retry_delay_sec, 0)))
    ])
    error_message = "Each consumer must name an existing function, a batch size of 1-100, a batch wait of 0-60 s, concurrency of 1-250, 0-100 retries and a retry delay of 0-86400 s."
  }
}
variable "cron_schedules" {
  type        = map(list(string))
  description = "Cron expressions (UTC) per function id. One trigger resource per script lists them; the Worker runs every hosted job whose schedule fired."
  default     = {}
  validation {
    condition = alltrue([for id, schedules in var.cron_schedules :
      contains(keys(var.functions), id) && length(schedules) > 0 && length(schedules) == length(distinct(schedules)) &&
      alltrue([for cron in schedules : can(regex("^[0-9*/,-]+( [0-9*/,A-Za-z?#LW-]+){4}$", cron))])
    ])
    error_message = "cron_schedules must name existing functions and list distinct five-field cron expressions."
  }
}
variable "auth_config" {
  type        = any
  description = "Sign-in settings (issuers and proxy) of the API; delivered as the JSON variable ERRTRAQ_AUTH_CONFIG to every Worker that serves the API. Null leaves the API refusing every request."
  default     = null
}

variable "ui_config" {
  type        = any
  description = "The web UI's settings (UiConfig in @moriyoshi/errtraq-core: auth, oidc or signin, proxyLogoutUrl, connectSrc) rendered into its index.html by ui-shell.tf and delivered as the ERRTRAQ_UI_SHELL variable of the Worker that has the static assets, which answers / and every navigation with it."
  default     = null
  validation {
    condition     = var.ui_config == null ? true : contains(["token", "proxy"], try(var.ui_config.auth, "")) && length(setsubtract(keys(var.ui_config), ["auth", "oidc", "signin", "proxyLogoutUrl", "apiBase", "connectSrc"])) == 0
    error_message = "ui_config is the UI settings document: auth (token or proxy) and optionally oidc or signin, proxyLogoutUrl, apiBase and connectSrc."
  }
}
variable "ui_shell_template_sha256" {
  type        = string
  description = "SHA-256 (base64) of the UI shell template (<build>/ui/site/index.html) that errtraq infra generate verified against the build's UI manifest. Required with ui_config: ui-shell.tf refuses a different template."
  default     = null
  validation {
    condition     = var.ui_shell_template_sha256 == null ? true : can(regex("^[A-Za-z0-9+/]{43}=$", var.ui_shell_template_sha256))
    error_message = "ui_shell_template_sha256 must be a base64 SHA-256 digest."
  }
}
