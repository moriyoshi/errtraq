variable "name" {
  type        = string
  description = "Stack name used as the resource name prefix."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,19}$", var.name))
    error_message = "name must be 1-20 lowercase letters, digits or hyphens and start with a letter (service account ids hold <name>-<function id> within 30 characters)."
  }
}
variable "labels" {
  type        = map(string)
  description = "Labels applied to Cloud Run services and Scheduler jobs."
  default     = {}
  validation {
    condition     = alltrue([for key, value in var.labels : can(regex("^[a-z][a-z0-9_-]{0,62}$", key)) && can(regex("^[a-z0-9_-]{0,63}$", value))])
    error_message = "Label keys and values must follow GCP label rules (lowercase letters, digits, underscores, hyphens)."
  }
}
variable "project_id" {
  type        = string
  description = "Project that owns every resource. Required and never defaulted."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a GCP project id."
  }
}
variable "region" {
  type        = string
  description = "Region of the services, subscriptions' push targets and Scheduler jobs. Required and never defaulted."
  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]+$", var.region))
    error_message = "region must be a GCP region identifier such as europe-west1."
  }
}
variable "image" {
  type        = string
  description = "Container image of every function, pinned by digest (registry/path@sha256:...)."
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]*(:[0-9]+)?/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$", var.image))
    error_message = "image must be a registry path pinned by sha256 digest."
  }
}
variable "vpc_network" {
  type        = string
  description = "Optional network for Direct VPC egress; set together with vpc_subnetwork."
  default     = null
}
variable "vpc_subnetwork" {
  type        = string
  description = "Optional subnetwork for Direct VPC egress; set together with vpc_network."
  default     = null
  validation {
    condition     = (var.vpc_network == null) == (var.vpc_subnetwork == null)
    error_message = "vpc_network and vpc_subnetwork must be set together."
  }
}
variable "oidc_audience" {
  type        = string
  description = "Audience of the OIDC tokens Pub/Sub and Cloud Scheduler attach. Not a URL: every service lists it as a custom audience so Cloud Run accepts it."
  validation {
    condition     = length(var.oidc_audience) >= 1 && length(var.oidc_audience) <= 256
    error_message = "oidc_audience must be 1-256 characters."
  }
}
variable "push_service_account_id" {
  type        = string
  description = "Account id (not the email) of the service account Pub/Sub pushes as; invoker only on the services its subscriptions feed."
  default     = null
  validation {
    condition     = var.push_service_account_id == null ? true : can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.push_service_account_id))
    error_message = "push_service_account_id must be a 6-30 character service account id."
  }
}
variable "scheduler_service_account_id" {
  type        = string
  description = "Account id (not the email) of the service account Cloud Scheduler calls as; invoker only on the services its jobs call."
  default     = null
  validation {
    condition     = var.scheduler_service_account_id == null ? true : can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.scheduler_service_account_id))
    error_message = "scheduler_service_account_id must be a 6-30 character service account id different from the push one."
  }
}
variable "operator_members" {
  type        = list(string)
  description = "IAM members (for example user:...) allowed to invoke the authenticated bootstrap service; empty leaves it invocable by no one."
  default     = []
}
variable "deletion_protection" {
  type        = bool
  description = "Cloud Run deletion protection. Services are stateless, so the default allows teardown."
  default     = false
}
variable "ingest_public_url" {
  type        = string
  description = "Operator-supplied public ingest URL (for example a custom domain in front of the ingest service); delivered to the API service as ERRTRAQ_PUBLIC_INGEST_URL so the key list can show DSNs. It cannot be derived from the ingest service URL output: that would make the API service's environment depend on a sibling and, for a shared service, on itself."
  default     = null
  validation {
    condition     = var.ingest_public_url == null ? true : can(regex("^https?://[^/?#@]+(/[^?#]*)?$", var.ingest_public_url))
    error_message = "ingest_public_url must be an HTTP(S) URL without credentials, query or fragment."
  }
}
variable "public_api_url" {
  type        = string
  description = "Operator-supplied public origin of the API and UI (for example https://errtraq.example.com); delivered to the API and notifier services as ERRTRAQ_PUBLIC_API_URL so Link headers, issue permalinks and alert links use it instead of the service URL. Never derived from a request header."
  default     = null
  validation {
    condition     = var.public_api_url == null ? true : can(regex("^https?://[^/?#@]+$", var.public_api_url))
    error_message = "public_api_url must be an HTTP(S) origin without a path, credentials, query or fragment."
  }
}
variable "api_cors_origins" {
  type        = list(string)
  description = "Exact browser origins allowed to call /api/0/* when the UI is hosted elsewhere; delivered to the API service as a JSON array in ERRTRAQ_API_CORS_ORIGINS and enforced by the application (Cloud Run has no URL-level CORS, so ingest on the same service keeps its own policy)."
  default     = []
  validation {
    condition     = length(var.api_cors_origins) <= 20 && alltrue([for origin in var.api_cors_origins : can(regex("^https?://[^/?#@*]+$", origin))])
    error_message = "api_cors_origins must be at most 20 exact HTTP(S) origins without a path or wildcard."
  }
  validation {
    condition     = length(var.api_cors_origins) == 0 || anytrue([for fn in values(var.functions) : contains(fn.http, "api")])
    error_message = "api_cors_origins needs the API exposed over HTTP."
  }
}
variable "auth_config" {
  type        = any
  description = "Sign-in settings for the API service (OIDC Bearer JWT verification and identity-aware proxy assertions), delivered as JSON in ERRTRAQ_AUTH_CONFIG to the service that exposes the API. The platform validates the shape; Cloud Run limits one environment variable to 32 KB. With var.iap, a google-iap proxy without an audience gets the service's IAP audience."
  default     = null
  validation {
    condition     = var.auth_config == null ? true : length(jsonencode(var.auth_config)) <= 30720
    error_message = "auth_config must serialize to at most 30720 bytes (Cloud Run limits one environment variable to 32 KB)."
  }
}
variable "iap" {
  type = object({
    members = list(string)
  })
  description = "Identity-Aware Proxy directly on a Cloud Run service (iap_enabled, no load balancer): the API service, or the web front when web is set. That service stops skipping the invoker check, the IAP service agent gets run.invoker, and members get roles/iap.httpsResourceAccessor. On the API service, the API must be a service of its own: IAP is enforced before Cloud Run IAM, so Pub/Sub, Cloud Scheduler, DSN clients and API-token clients could not reach a shared service, and API-token clients cannot reach the API at all; the web front keeps the API service public for them."
  default     = null
  validation {
    condition     = var.iap == null ? true : length(var.iap.members) > 0 && alltrue([for member in var.iap.members : can(regex("^(user|group|serviceAccount):[^@:]+@[^@:]+$|^domain:[A-Za-z0-9.-]+$", member))])
    error_message = "iap.members must name principals (user:, group:, serviceAccount: or domain:); public principals would undo the protection."
  }
}
variable "web" {
  type = object({
    memory_mb     = number
    cpu           = number
    timeout_sec   = number
    concurrency   = number
    min_instances = number
    max_instances = number
    log_level     = string
    public_url    = optional(string)
  })
  description = "The web front: a service of its own (<name>-web, runtime service account without grants) that serves the UI from the image and forwards /api/0/* to the API service. iap, when set, guards it instead of the API service, which stays public for Bearer JWT clients. public_url is its origin for links meant for people (the notifier's issue links); absent, its deterministic run.app URL."
  default     = null
  validation {
    condition     = var.web == null ? true : (var.web.public_url == null ? true : can(regex("^https?://[^/?#@]+$", var.web.public_url)))
    error_message = "web.public_url must be an HTTP(S) origin without a path, credentials, query or fragment."
  }
}
variable "functions" {
  description = "Physical functions with their scoped bindings. policies are JSON binding documents ({ role, resource, condition? } lists); secret_reads are Secret Manager secret resource names."
  type = map(object({
    roles         = list(string)
    http          = list(string)
    public        = bool
    command       = list(string)
    memory_mb     = number
    cpu           = number
    timeout_sec   = number
    concurrency   = number
    min_instances = number
    max_instances = number
    ingress       = string
    vpc_egress    = string
    # Joins the network when vpc_network and vpc_subnetwork are set; false keeps the service outside it
    # (default internet egress, no NAT needed) while the others are attached.
    vpc          = optional(bool, true)
    environment  = map(string)
    secrets      = map(string)
    policies     = list(string)
    secret_reads = list(string)
  }))
  validation {
    condition = alltrue([for id, fn in var.functions :
      can(regex("^[a-z][a-z0-9]{0,8}$", id)) &&
      length(fn.roles) > 0 && alltrue([for role in fn.roles : contains(["ingest", "api", "consumer", "record", "cron", "archive", "notifier", "bootstrap", "issuer", "release"], role)]) &&
      alltrue([for role in fn.http : contains(["ingest", "api", "issuer", "release"], role) && contains(fn.roles, role)]) &&
      length(fn.command) > 0 &&
      fn.memory_mb >= 128 && fn.memory_mb <= 32768 && floor(fn.memory_mb) == fn.memory_mb &&
      fn.cpu >= 0.08 && fn.cpu <= 8 &&
      fn.timeout_sec >= 1 && fn.timeout_sec <= 3600 && floor(fn.timeout_sec) == fn.timeout_sec &&
      fn.concurrency >= 1 && fn.concurrency <= 1000 && floor(fn.concurrency) == fn.concurrency &&
      fn.min_instances >= 0 && fn.max_instances >= 1 && fn.min_instances <= fn.max_instances &&
      contains(["all", "internal", "internal-and-cloud-load-balancing"], fn.ingress) &&
      contains(["private-ranges-only", "all-traffic"], fn.vpc_egress) &&
      # Only functions that serve ingest or API are reachable without credentials; the API service
      # behind IAP serves HTTP but is not public (see var.iap).
      (!fn.public || length(fn.http) > 0) && (!contains(fn.http, "ingest") || fn.public) &&
      length(setintersection(toset(keys(fn.environment)), toset(keys(fn.secrets)))) == 0 &&
      alltrue([for secret in fn.secret_reads : can(regex("^projects/[^/]+/secrets/[^/]+(/versions/[^/]+)?$", secret))]) &&
      alltrue([for secret in values(fn.secrets) : contains(fn.secret_reads, secret)]) &&
      # The bootstrap role is operator-invoked only: its own function, never exposed or triggered.
      (!contains(fn.roles, "bootstrap") || (length(fn.roles) == 1 && length(fn.http) == 0)) &&
      # The notifier role (M7) is its own service: the only one that calls out to operator-chosen hosts and reads
      # the channel secrets. It serves no HTTP and is reached only by its Pub/Sub push subscription.
      (!contains(fn.roles, "notifier") || (length(fn.roles) == 1 && length(fn.http) == 0 && !fn.public)) &&
      # The issuer role (TI-c) is its own public service: it alone may sign tokens, so no other role shares it,
      # and the app authenticates its clients (private_key_jwt) like ingest and API do. Public here means the
      # run.invoker check is skipped (invoker_iam_disabled), never a grant to allUsers.
      (!contains(fn.roles, "issuer") || (length(fn.roles) == 1 && length(fn.http) == 1 && contains(fn.http, "issuer") && fn.public && !contains(keys(fn.environment), "ERRTRAQ_ISSUER_CONFIG") && !contains(keys(fn.secrets), "ERRTRAQ_ISSUER_CONFIG"))) &&
      # The release role (R2b) is its own public service: it alone holds the bundle blob write grant, so no other
      # role shares it, it must be reachable (sentry-cli needs its origin), and it is never behind IAP (CI sends a
      # Bearer token). Public means the run.invoker check is skipped, never a grant to allUsers.
      (!contains(fn.roles, "release") || (length(fn.roles) == 1 && length(fn.http) == 1 && contains(fn.http, "release") && fn.public))
    ])
    error_message = "Functions need a short lowercase id (service account ids hold <name>-<id> within 30 characters), valid roles, limits, ingress, distinct bindings and Secret Manager resource names for their secret reads; bootstrap and notifier stand alone."
  }
  validation {
    condition     = alltrue([for role in ["ingest", "api", "issuer", "release"] : length([for fn in values(var.functions) : fn if contains(fn.http, role)]) <= 1])
    error_message = "Each HTTP role may be exposed by at most one function."
  }
  validation {
    condition     = alltrue([for id, fn in var.functions : length("${var.name}-${id}") <= 30])
    error_message = "<name>-<function id> must fit a service account id (30 characters)."
  }
  validation {
    condition = var.iap == null || var.web != null ? alltrue([for fn in values(var.functions) : !contains(fn.http, "api") || fn.public]) : (
      length([for fn in values(var.functions) : fn if contains(fn.http, "api")]) == 1 &&
      alltrue([for fn in values(var.functions) : !contains(fn.http, "api") || (!fn.public && length(fn.roles) == 1 && length(fn.http) == 1 && fn.ingress == "all")])
    )
    error_message = "With iap on the API service, the API is one non-public service of its own with ingress all; without iap, or with iap on the web front, an API service is public."
  }
  validation {
    condition     = var.web == null || length([for fn in values(var.functions) : fn if contains(fn.http, "api")]) == 1
    error_message = "The web front forwards to one function with the api role exposed over HTTP."
  }
  validation {
    condition     = var.web == null || !contains(keys(var.functions), "web")
    error_message = "No function may be called web when the web front is set: its service and account use that name."
  }
  validation {
    condition     = length([for fn in values(var.functions) : fn if contains(fn.roles, "bootstrap")]) <= 1
    error_message = "At most one function may have the bootstrap role."
  }
}
variable "issuer_config" {
  type        = any
  description = "Settings of the token issuer service (TI-c): the `iss` and `aud` of the tokens it signs, the API's lifetime cap and the policy (publicUrl, lifetimes, the client registry), delivered as JSON in ERRTRAQ_ISSUER_CONFIG to the service that has the issuer role. Public keys and ids only, never a secret. Required exactly when an issuer service exists."
  default     = null
  validation {
    condition     = var.issuer_config == null ? true : length(jsonencode(var.issuer_config)) <= 3072
    error_message = "issuer_config must serialize to at most 3072 bytes."
  }
  validation {
    condition     = (var.issuer_config != null) == anytrue([for fn in values(var.functions) : contains(fn.roles, "issuer")])
    error_message = "issuer_config is required with an issuer service and invalid without one."
  }
}
variable "release_public_url" {
  type        = string
  description = "Origin of the release role (R2b) delivered to the API service as ERRTRAQ_RELEASE_URL, so the API answers release-surface writes with a 404 naming it. Operator-supplied: the API service's environment cannot reference the release service URL (the services are one resource block, so the reference is a cycle)."
  default     = null
  validation {
    condition     = var.release_public_url == null ? true : can(regex("^https?://[^/?#@]+$", var.release_public_url))
    error_message = "release_public_url must be an HTTP(S) origin without a path, credentials, query or fragment."
  }
}
variable "queue_triggers" {
  description = "Push subscriptions keyed by physical queue. subscription is the full reserved name projects/<project>/subscriptions/<name>-<physical>; the topic is projects/<project>/topics/<same name> and the dead-letter topic projects/<project>/topics/<same name>-dlq (the pubsub module's naming contract)."
  type = map(object({
    function_id           = string
    subscription          = string
    topics                = list(string)
    push_path             = string
    ack_deadline_sec      = number
    ordered               = optional(bool, false)
    min_backoff_sec       = optional(number)
    max_backoff_sec       = optional(number)
    dlq_enabled           = optional(bool, false)
    max_delivery_attempts = optional(number)
  }))
  default = {}
  validation {
    condition = alltrue([for trigger in values(var.queue_triggers) :
      contains(keys(var.functions), trigger.function_id) && !contains(try(var.functions[trigger.function_id].roles, []), "bootstrap") &&
      can(regex("^projects/[^/]+/subscriptions/[a-z][a-z0-9_-]{2,254}$", trigger.subscription)) &&
      startswith(trigger.push_path, "/_errtraq/push/") &&
      trigger.ack_deadline_sec >= 10 && trigger.ack_deadline_sec <= 600 && floor(trigger.ack_deadline_sec) == trigger.ack_deadline_sec &&
      (trigger.min_backoff_sec == null ? true : trigger.min_backoff_sec >= 0 && trigger.min_backoff_sec <= 600) &&
      (trigger.max_backoff_sec == null ? true : trigger.max_backoff_sec >= 0 && trigger.max_backoff_sec <= 600) &&
      (trigger.min_backoff_sec == null || trigger.max_backoff_sec == null ? true : trigger.min_backoff_sec <= trigger.max_backoff_sec) &&
      (!trigger.dlq_enabled || (trigger.max_delivery_attempts != null && try(trigger.max_delivery_attempts >= 5 && trigger.max_delivery_attempts <= 100 && floor(trigger.max_delivery_attempts) == trigger.max_delivery_attempts, false)))
    ])
    error_message = "Queue triggers need a non-bootstrap function, a reserved subscription name, an internal push path, an ack deadline of 10-600 seconds, ordered backoffs and 5-100 delivery attempts with a dead-letter queue."
  }
}
variable "cron_triggers" {
  description = "Cloud Scheduler jobs keyed by job name; schedules are five-field cron expressions in the given time zone."
  type = map(object({
    function_id = string
    schedule    = string
    time_zone   = optional(string, "UTC")
    path        = string
    retry_count = optional(number, 3)
  }))
  default = {}
  validation {
    condition = alltrue([for job, trigger in var.cron_triggers :
      can(regex("^[a-zA-Z0-9_-]{1,40}$", job)) && contains(keys(var.functions), trigger.function_id) && !contains(try(var.functions[trigger.function_id].roles, []), "bootstrap") &&
      length(split(" ", trigger.schedule)) == 5 && startswith(trigger.path, "/_errtraq/cron/") &&
      trigger.retry_count >= 0 && trigger.retry_count <= 5 && floor(trigger.retry_count) == trigger.retry_count
    ])
    error_message = "Cron jobs need a non-bootstrap function, a five-field schedule, an internal cron path and 0-5 retries."
  }
}

variable "ui_build_anchor" {
  type        = string
  description = "Build-output path of a function artifact (<build>/<function id>/...): the UI copy errtraq build wrote is <build>/ui next to it, and ui-shell.tf renders its index.html. Set with ui_config when the stack serves the web UI."
  default     = null
}
variable "ui_config" {
  type        = any
  description = "The web UI's settings (UiConfig in @moriyoshi/errtraq-core: auth, oidc or signin, proxyLogoutUrl, connectSrc) rendered into its index.html by ui-shell.tf and delivered as ERRTRAQ_UI_SHELL to the service that serves the UI (the API service, or the web front)."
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
