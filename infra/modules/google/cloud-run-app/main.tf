data "google_project" "this" {
  project_id = var.project_id
}
locals {
  ingress = {
    "all"                               = "INGRESS_TRAFFIC_ALL"
    "internal"                          = "INGRESS_TRAFFIC_INTERNAL_ONLY"
    "internal-and-cloud-load-balancing" = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  }
  vpc_egress = {
    "private-ranges-only" = "PRIVATE_RANGES_ONLY"
    "all-traffic"         = "ALL_TRAFFIC"
  }
  vpc = var.vpc_network != null
  # Stack names are at most 20 characters, so both suffixes fit the 30-character IAM limit.
  push_account_id      = coalesce(var.push_service_account_id, "${var.name}-push")
  scheduler_account_id = coalesce(var.scheduler_service_account_id, "${var.name}-scheduler")
  # The web front (var.web): it serves the UI and forwards /api/0/* to the API service.
  web    = var.web != null
  api_id = one([for id, fn in var.functions : id if contains(fn.http, "api")])
  # The web front as a one-entry map, so its service reads the public flag and the IAP selection the
  # way every other service does: public only without IAP.
  web_services = local.web ? { web = { public = var.iap == null } } : {}
  # Its run.app URL is deterministic (https://<service>-<project number>.<region>.run.app), so the
  # notifier can link to it without depending on the service resource.
  web_url = "https://${var.name}-web-${data.google_project.this.number}.${var.region}.run.app"
  # The service IAP guards: the web front when there is one, else the API service. IAP signs
  # assertions for this audience (https://docs.cloud.google.com/iap/docs/signed-headers-howto).
  iap_services = var.iap == null ? {} : (local.web ? { web = "/projects/${data.google_project.this.number}/locations/${var.region}/services/${var.name}-web" } : { for id, fn in var.functions : id => "/projects/${data.google_project.this.number}/locations/${var.region}/services/${var.name}-${id}" if contains(fn.http, "api") })
  iap_agent    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-iap.iam.gserviceaccount.com"
  # A google-iap proxy without an audience gets the IAP audience of the guarded service.
  # (Both branches are JSON strings: object types of the two shapes would not unify.)
  auth_config_json = var.auth_config == null ? null : (length(local.iap_services) == 0 ? jsonencode(var.auth_config) : try(
    jsonencode(merge(var.auth_config, { proxy = merge({ audience = one(values(local.iap_services)) }, var.auth_config.proxy) })),
    jsonencode(var.auth_config),
  ))
  # Functions that mount the Cloud SQL socket: the Cloud SQL adapter's bindings say which instance.
  # PostgreSQL and MySQL adapters name the same two settings after their engine.
  cloudsql_env = {
    for id, fn in var.functions : id => (
      contains(keys(fn.environment), "ERRTRAQ_POSTGRES_INSTANCE") && contains(keys(fn.environment), "ERRTRAQ_POSTGRES_SOCKET_DIR") ? {
        instance   = fn.environment["ERRTRAQ_POSTGRES_INSTANCE"]
        socket_dir = fn.environment["ERRTRAQ_POSTGRES_SOCKET_DIR"]
        } : (
        contains(keys(fn.environment), "ERRTRAQ_MYSQL_INSTANCE") && contains(keys(fn.environment), "ERRTRAQ_MYSQL_SOCKET_DIR") ? {
          instance   = fn.environment["ERRTRAQ_MYSQL_INSTANCE"]
          socket_dir = fn.environment["ERRTRAQ_MYSQL_SOCKET_DIR"]
        } : null
      )
    )
  }
  cloudsql     = { for id, item in local.cloudsql_env : id => item.instance if item != null }
  cloudsql_dir = { for id, item in local.cloudsql_env : id => item.socket_dir if item != null }
  # The bootstrap role creates one secret, and only that name may be created or read by it.
  bootstrap_secrets = {
    for id, fn in var.functions : id => fn.environment["ERRTRAQ_BOOTSTRAP_SECRET_NAME"]
    if contains(fn.roles, "bootstrap") && contains(keys(fn.environment), "ERRTRAQ_BOOTSTRAP_SECRET_NAME")
  }
}
resource "google_service_account" "push" {
  project      = var.project_id
  account_id   = local.push_account_id
  display_name = "${var.name} Pub/Sub push (invoker only)"
  lifecycle {
    precondition {
      condition     = local.push_account_id != local.scheduler_account_id
      error_message = "Push and scheduler service account ids must differ."
    }
  }
}
resource "google_service_account" "scheduler" {
  project      = var.project_id
  account_id   = local.scheduler_account_id
  display_name = "${var.name} Cloud Scheduler (invoker only)"
}
# One service account per physical function, so grants are separable per role like AWS roles.
resource "google_service_account" "function" {
  for_each     = var.functions
  project      = var.project_id
  account_id   = "${var.name}-${each.key}"
  display_name = "${var.name} ${each.key} (${join(", ", each.value.roles)})"
}
# Settings only the API service receives, delivered like the Lambda module does. The public API
# origin also reaches the notifier, which builds issue links with it; behind a web front those links
# are for people, so the notifier gets the web front's origin instead.
locals {
  people_url = local.web ? coalesce(var.web.public_url, local.web_url) : var.public_api_url
  public_api_env = {
    for id, fn in var.functions : id => (
      contains(fn.http, "api") && var.public_api_url != null ? { ERRTRAQ_PUBLIC_API_URL = var.public_api_url } :
      contains(fn.roles, "notifier") && local.people_url != null ? { ERRTRAQ_PUBLIC_API_URL = local.people_url } : {}
    )
  }
  # The issuer settings reach the issuer service only.
  issuer_env = {
    for id, fn in var.functions : id => contains(fn.roles, "issuer") && var.issuer_config != null ? { ERRTRAQ_ISSUER_CONFIG = jsonencode(var.issuer_config) } : {}
  }
  # The release service authenticates callers with the API's sign-in settings (never behind IAP, so the
  # proxy audience of local.auth_config_json is the API's and harmless here: no assertion arrives).
  release_env = {
    for id, fn in var.functions : id => contains(fn.http, "release") && local.auth_config_json != null ? { ERRTRAQ_AUTH_CONFIG = local.auth_config_json } : {}
  }
  api_env = {
    for id, fn in var.functions : id => contains(fn.http, "api") ? merge(
      var.ingest_public_url != null ? { ERRTRAQ_PUBLIC_INGEST_URL = var.ingest_public_url } : {},
      length(var.api_cors_origins) > 0 ? { ERRTRAQ_API_CORS_ORIGINS = jsonencode(var.api_cors_origins) } : {},
      local.auth_config_json != null ? { ERRTRAQ_AUTH_CONFIG = local.auth_config_json } : {},
      var.release_public_url != null ? { ERRTRAQ_RELEASE_URL = var.release_public_url } : {},
      # The API service serves the UI unless a web front does; either sends this shell as it is.
      !local.web && local.ui_shell != null ? { ERRTRAQ_UI_SHELL = local.ui_shell } : {},
    ) : {}
  }
  # The unrendered shell errtraq build copied next to the function artifacts (see ui-shell.tf).
  ui_shell_template = var.ui_build_anchor == null ? "" : file("${dirname(dirname(var.ui_build_anchor))}/ui/site/index.html")
}
resource "google_cloud_run_v2_service" "function" {
  for_each = var.functions
  project  = var.project_id
  location = var.region
  name     = "${var.name}-${each.key}"
  labels   = var.labels
  ingress  = local.ingress[each.value.ingress]
  # Public services skip the run.invoker check instead of granting it to allUsers: an organization
  # policy restricting IAM members to its own domain rejects allUsers (found in the first real run).
  invoker_iam_disabled = each.value.public
  # IAP directly on the service (provider google >= 8.0.0, GA field iap_enabled).
  iap_enabled         = contains(keys(local.iap_services), each.key) ? true : null
  deletion_protection = var.deletion_protection
  # Pub/Sub and Scheduler tokens carry this audience instead of the service URL, which would be a
  # module cycle (the subscription needs the URL, the function needs the name).
  custom_audiences = [var.oidc_audience]
  template {
    service_account                  = google_service_account.function[each.key].email
    timeout                          = "${each.value.timeout_sec}s"
    max_instance_request_concurrency = each.value.concurrency
    scaling {
      min_instance_count = each.value.min_instances
      max_instance_count = each.value.max_instances
    }
    containers {
      image   = var.image
      command = each.value.command
      resources {
        limits = {
          cpu    = "${floor(each.value.cpu * 1000)}m"
          memory = "${each.value.memory_mb}Mi"
        }
      }
      ports {
        container_port = 8080
      }
      # Secret bindings carry the secret's resource name: the runtime reads the value through the
      # Secret Manager API, so the value never appears in the service configuration.
      dynamic "env" {
        for_each = merge(each.value.environment, each.value.secrets, local.grant_users_env[each.key], local.api_env[each.key], local.issuer_env[each.key], local.release_env[each.key], local.public_api_env[each.key], { ERRTRAQ_PUSH_SERVICE_ACCOUNT = "${local.push_account_id}@${var.project_id}.iam.gserviceaccount.com", ERRTRAQ_SCHEDULER_SERVICE_ACCOUNT = "${local.scheduler_account_id}@${var.project_id}.iam.gserviceaccount.com" })
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "volume_mounts" {
        for_each = contains(keys(local.cloudsql), each.key) ? [1] : []
        content {
          name       = "cloudsql"
          mount_path = local.cloudsql_dir[each.key]
        }
      }
    }
    dynamic "volumes" {
      for_each = contains(keys(local.cloudsql), each.key) ? [1] : []
      content {
        name = "cloudsql"
        cloud_sql_instance {
          instances = [local.cloudsql[each.key]]
        }
      }
    }
    # Only the services that opt in (the default) join the network; the others keep default internet egress.
    dynamic "vpc_access" {
      for_each = local.vpc && each.value.vpc ? [1] : []
      content {
        egress = local.vpc_egress[each.value.vpc_egress]
        network_interfaces {
          network    = var.vpc_network
          subnetwork = var.vpc_subnetwork
        }
      }
    }
  }
  lifecycle {
    precondition {
      condition     = !contains(keys(local.cloudsql), each.key) || can(regex("^/cloudsql$", lookup(local.cloudsql_dir, each.key, "")))
      error_message = "Cloud Run mounts Cloud SQL instances at /cloudsql only."
    }
  }
}

# The web front: the UI from the image and a forwarder for /api/0/* to the API service. It holds no
# adapter, so its service account gets no grant; the API service authenticates what it forwards.
resource "google_service_account" "web" {
  for_each     = local.web_services
  project      = var.project_id
  account_id   = "${var.name}-${each.key}"
  display_name = "${var.name} web front (no grants)"
}
resource "google_cloud_run_v2_service" "web" {
  for_each = local.web_services
  project  = var.project_id
  location = var.region
  name     = "${var.name}-${each.key}"
  labels   = var.labels
  # IAP is enforced at the run.app URL, so ingress stays open; without IAP the front is public.
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = each.value.public
  iap_enabled          = contains(keys(local.iap_services), each.key) ? true : null
  deletion_protection  = var.deletion_protection
  template {
    service_account                  = google_service_account.web[each.key].email
    timeout                          = "${var.web.timeout_sec}s"
    max_instance_request_concurrency = var.web.concurrency
    scaling {
      min_instance_count = var.web.min_instances
      max_instance_count = var.web.max_instances
    }
    containers {
      image   = var.image
      command = ["node", "/app/web/index.mjs"]
      resources {
        limits = {
          cpu    = "${floor(var.web.cpu * 1000)}m"
          memory = "${var.web.memory_mb}Mi"
        }
      }
      ports {
        container_port = 8080
      }
      env {
        name  = "ERRTRAQ_WEB_API_URL"
        value = try(google_cloud_run_v2_service.function[local.api_id].uri, "")
      }
      env {
        name  = "ERRTRAQ_UI_DIR"
        value = "/app/ui"
      }
      dynamic "env" {
        for_each = local.ui_shell == null ? {} : { ERRTRAQ_UI_SHELL = local.ui_shell }
        content {
          name  = env.key
          value = env.value
        }
      }
      env {
        name  = "ERRTRAQ_LOG_LEVEL"
        value = var.web.log_level
      }
    }
  }
  lifecycle {
    precondition {
      condition     = local.api_id != null
      error_message = "The web front needs a function with the api role exposed over HTTP."
    }
  }
}

# Invocation. HTTP ingest and API are public through invoker_iam_disabled on the service (the app
# authenticates DSN keys and tokens, the posture of a Lambda URL with auth NONE); every other service
# accepts only the identities that trigger it.
resource "google_cloud_run_v2_service_iam_member" "push" {
  for_each = { for id, fn in var.functions : id => fn if !fn.public && contains([for trigger in values(var.queue_triggers) : trigger.function_id], id) }
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.function[each.key].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.push.email}"
}
resource "google_cloud_run_v2_service_iam_member" "scheduler" {
  for_each = { for id, fn in var.functions : id => fn if !fn.public && contains([for trigger in values(var.cron_triggers) : trigger.function_id], id) }
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.function[each.key].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler.email}"
}
resource "google_cloud_run_v2_service_iam_member" "operator" {
  for_each = { for pair in setproduct([for id, fn in var.functions : id if contains(fn.roles, "bootstrap")], var.operator_members) : "${pair[0]}|${pair[1]}" => pair }
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.function[each.value[0]].name
  role     = "roles/run.invoker"
  member   = each.value[1]
}

# IAP on the guarded service (the web front, or the API service): the IAP service agent invokes it,
# and only the listed members pass IAP.
locals {
  service_names     = merge({ for id, service in google_cloud_run_v2_service.function : id => service.name }, { for id, service in google_cloud_run_v2_service.web : id => service.name })
  iap_service_names = { for id in keys(local.iap_services) : id => local.service_names[id] }
}
resource "google_cloud_run_v2_service_iam_member" "iap_invoker" {
  for_each = local.iap_services
  project  = var.project_id
  location = var.region
  name     = local.iap_service_names[each.key]
  role     = "roles/run.invoker"
  member   = local.iap_agent
}
resource "google_iap_web_cloud_run_service_iam_member" "accessor" {
  for_each               = { for pair in setproduct(keys(local.iap_services), var.iap == null ? [] : var.iap.members) : "${pair[0]}|${pair[1]}" => pair }
  project                = var.project_id
  location               = var.region
  cloud_run_service_name = local.iap_service_names[each.value[0]]
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = each.value[1]
}

# Pub/Sub push subscriptions, created under the names the pubsub module reserves.
locals {
  subscription_names = { for key, trigger in var.queue_triggers : key => element(split("/", trigger.subscription), 3) }
  topic_ids          = { for key, trigger in var.queue_triggers : key => "projects/${element(split("/", trigger.subscription), 1)}/topics/${local.subscription_names[key]}" }
  dlq_topic_ids      = { for key, trigger in var.queue_triggers : key => "${local.topic_ids[key]}-dlq" if trigger.dlq_enabled }
}
# The Pub/Sub service agent forwards dead letters and mints the OIDC tokens. google_project_service_identity
# is a google-beta resource (never used here), so the agent address derives from the project number; the
# agent exists once the Pub/Sub API is enabled (`gcloud beta services identity create --service=pubsub.googleapis.com`
# creates it explicitly).
locals {
  pubsub_agent = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}
resource "google_pubsub_subscription" "push" {
  for_each                   = var.queue_triggers
  project                    = var.project_id
  name                       = local.subscription_names[each.key]
  topic                      = local.topic_ids[each.key]
  labels                     = var.labels
  ack_deadline_seconds       = each.value.ack_deadline_sec
  enable_message_ordering    = each.value.ordered
  message_retention_duration = "604800s"
  expiration_policy {
    ttl = ""
  }
  push_config {
    push_endpoint = "${google_cloud_run_v2_service.function[each.value.function_id].uri}${each.value.push_path}"
    oidc_token {
      service_account_email = google_service_account.push.email
      audience              = var.oidc_audience
    }
  }
  dynamic "retry_policy" {
    for_each = each.value.min_backoff_sec != null && each.value.max_backoff_sec != null ? [1] : []
    content {
      minimum_backoff = "${each.value.min_backoff_sec}s"
      maximum_backoff = "${each.value.max_backoff_sec}s"
    }
  }
  dynamic "dead_letter_policy" {
    for_each = each.value.dlq_enabled ? [1] : []
    content {
      dead_letter_topic     = local.dlq_topic_ids[each.key]
      max_delivery_attempts = each.value.max_delivery_attempts
    }
  }
  depends_on = [google_cloud_run_v2_service_iam_member.push]
}
resource "google_pubsub_topic_iam_member" "dead_letter_publisher" {
  for_each = local.dlq_topic_ids
  project  = var.project_id
  topic    = each.value
  role     = "roles/pubsub.publisher"
  member   = local.pubsub_agent
}
resource "google_pubsub_subscription_iam_member" "dead_letter_subscriber" {
  for_each     = local.dlq_topic_ids
  project      = var.project_id
  subscription = google_pubsub_subscription.push[each.key].name
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_agent
}
# Cloud Scheduler jobs (UTC unless a schedule says otherwise), authenticated with an OIDC token.
resource "google_cloud_scheduler_job" "cron" {
  for_each         = var.cron_triggers
  project          = var.project_id
  region           = var.region
  name             = "${var.name}-${each.key}"
  description      = "errtraq ${each.key}"
  schedule         = each.value.schedule
  time_zone        = each.value.time_zone
  attempt_deadline = "${min(max(var.functions[each.value.function_id].timeout_sec, 15), 1800)}s"
  retry_config {
    retry_count = each.value.retry_count
  }
  http_target {
    http_method = "POST"
    uri         = "${google_cloud_run_v2_service.function[each.value.function_id].uri}${each.value.path}"
    oidc_token {
      service_account_email = google_service_account.scheduler.email
      audience              = var.oidc_audience
    }
  }
  depends_on = [google_cloud_run_v2_service_iam_member.scheduler]
}

# Secret reads: accessor on exactly the declared secret, per function.
resource "google_secret_manager_secret_iam_member" "read" {
  for_each = { for pair in flatten([for id, fn in var.functions : [for secret in distinct(fn.secret_reads) : { id = id, secret = secret }]]) : "${pair.id}|${pair.secret}" => pair }
  project  = element(split("/", each.value.secret), 1)
  # A pinned version still grants on the secret, the unit IAM applies to.
  secret_id = element(split("/", each.value.secret), 3)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.function[each.value.id].email}"
}
# The bootstrap function creates the one secret that carries the DSN.
resource "google_project_iam_custom_role" "bootstrap_secret" {
  count       = length(local.bootstrap_secrets) > 0 ? 1 : 0
  project     = var.project_id
  role_id     = "${replace(var.name, "-", "_")}_bootstrap_secret"
  title       = "errtraq ${var.name} bootstrap secret"
  description = "Create, read, version and re-point the bootstrap secret; bound with a condition on its name."
  permissions = ["secretmanager.secrets.create", "secretmanager.secrets.get", "secretmanager.secrets.update", "secretmanager.versions.add", "secretmanager.versions.access"]
  stage       = "GA"
}
resource "google_project_iam_member" "bootstrap_secret" {
  for_each = local.bootstrap_secrets
  project  = var.project_id
  role     = google_project_iam_custom_role.bootstrap_secret[0].name
  member   = "serviceAccount:${google_service_account.function[each.key].email}"
  condition {
    title       = "errtraq bootstrap secret"
    description = "Limits the grant to the ${each.value} secret."
    # Secret Manager names resources by project number in conditions.
    expression = "resource.name == \"projects/${data.google_project.this.number}/secrets/${each.value}\" || resource.name.startsWith(\"projects/${data.google_project.this.number}/secrets/${each.value}/\")"
  }
}

# Binding documents from the adapters' policy outputs: JSON lists of { role, resource, condition?,
# iam_database_user? } applied to the function's service account. The resource form selects the
# Terraform resource; an unknown form fails the plan instead of being skipped.
locals {
  # Different capabilities can resolve to the same binding (Cloud SQL read and write are both
  # instanceUser plus client), and IAM holds one binding per member, role and condition. Keep only the
  # first copy: duplicates would share one IAM binding, so destroying any copy would revoke it for all.
  bindings = [for fingerprint, copies in { for b in local.binding_list : b.fingerprint => b... } : copies[0]]
  binding_list = flatten([
    for id, fn in var.functions : [
      for policy_index, document in fn.policies : [
        for binding_index, binding in jsondecode(document) : merge(binding, {
          function    = id
          key         = "${id}|${policy_index}|${binding_index}"
          fingerprint = jsonencode([id, binding.role, binding.resource, try(binding.condition.expression, null)])
          condition   = try(binding.condition, null)
          kind = (
            can(regex("^projects/[^/]+$", binding.resource)) ? "project" :
            can(regex("^projects/_/buckets/[^/]+$", binding.resource)) ? "bucket" :
            can(regex("^projects/[^/]+/locations/[a-z0-9-]+/keyRings/[A-Za-z0-9_-]+/cryptoKeys/[A-Za-z0-9_-]+$", binding.resource)) ? "crypto_key" :
            can(regex("^projects/[^/]+/topics/[^/]+$", binding.resource)) ? "topic" :
            can(regex("^projects/[^/]+/locations/[a-z0-9-]+/services/[a-z][a-z0-9-]*$", binding.resource)) ? "service" :
            "unsupported"
          )
        })
      ]
    ]
  ])
  project_bindings = { for b in local.bindings : b.key => b if b.kind == "project" }
  bucket_bindings  = { for b in local.bindings : b.key => b if b.kind == "bucket" }
  topic_bindings   = { for b in local.bindings : b.key => b if b.kind == "topic" }
  key_bindings     = { for b in local.bindings : b.key => b if b.kind == "crypto_key" }
  service_bindings = { for b in local.bindings : b.key => b if b.kind == "service" }
  unsupported      = [for b in local.bindings : b.resource if b.kind == "unsupported"]
  # Cloud SQL IAM database users: one per function service account and instance. The engine
  # (PostgreSQL unless the document says mysql) decides how the user is named.
  sql_users = {
    for pair in distinct(flatten([
      for b in local.bindings : [{ function = b.function, project = b.iam_database_user.project, instance = b.iam_database_user.instance, engine = try(b.iam_database_user.engine, "postgres") }]
      if can(b.iam_database_user)
    ])) : "${pair.function}|${pair.project}|${pair.instance}" => pair
  }
}
# The bootstrap role grants data access to the users of every function (the migrating user owns the
# tables). Derived from the service account emails, not from google_sql_user, so the services stay
# independent of the user resources.
locals {
  # PostgreSQL: the email without .gserviceaccount.com. MySQL: the email truncated at the @ (a MySQL
  # user name is at most 32 characters, which a service account id of at most 30 always fits).
  sql_user_name = {
    for key, user in local.sql_users : key => user.engine == "mysql" ? split("@", google_service_account.function[user.function].email)[0] : trimsuffix(google_service_account.function[user.function].email, ".gserviceaccount.com")
  }
  sql_user_names = sort(distinct(values(local.sql_user_name)))
  # The store roles each of those functions hosts, as user=role+role: the bootstrap role grants every
  # user the privilege matrix of exactly those roles instead of blanket data access.
  sql_user_roles = sort(distinct([for key, user in local.sql_users : "${local.sql_user_name[key]}=${join("+", var.functions[user.function].roles)}"]))
  # One store engine per stack, so the grant settings carry that engine's name.
  sql_engine_env = anytrue([for key, user in local.sql_users : user.engine == "mysql"]) ? "MYSQL" : "POSTGRES"
  grant_users_env = {
    for id, fn in var.functions : id => contains(fn.roles, "bootstrap") && length(local.sql_user_names) > 0 ? {
      "ERRTRAQ_${local.sql_engine_env}_GRANT_USERS" = join(",", local.sql_user_names)
      "ERRTRAQ_${local.sql_engine_env}_GRANT_ROLES" = join(",", local.sql_user_roles)
    } : {}
  }
}
resource "terraform_data" "binding_forms" {
  lifecycle {
    precondition {
      condition     = length(local.unsupported) == 0
      error_message = "Unsupported binding resource form: ${join(", ", local.unsupported)}."
    }
  }
}
resource "google_project_iam_member" "binding" {
  for_each = local.project_bindings
  project  = element(split("/", each.value.resource), 1)
  role     = each.value.role
  member   = "serviceAccount:${google_service_account.function[each.value.function].email}"
  dynamic "condition" {
    for_each = each.value.condition == null ? [] : [each.value.condition]
    content {
      title       = condition.value.title
      description = try(condition.value.description, null)
      expression  = condition.value.expression
    }
  }
  depends_on = [terraform_data.binding_forms]
}
resource "google_storage_bucket_iam_member" "binding" {
  for_each = local.bucket_bindings
  bucket   = element(split("/", each.value.resource), 3)
  role     = each.value.role
  member   = "serviceAccount:${google_service_account.function[each.value.function].email}"
  dynamic "condition" {
    for_each = each.value.condition == null ? [] : [each.value.condition]
    content {
      title       = condition.value.title
      description = try(condition.value.description, null)
      expression  = condition.value.expression
    }
  }
  depends_on = [terraform_data.binding_forms]
}
resource "google_pubsub_topic_iam_member" "binding" {
  for_each = local.topic_bindings
  project  = element(split("/", each.value.resource), 1)
  topic    = element(split("/", each.value.resource), 3)
  role     = each.value.role
  member   = "serviceAccount:${google_service_account.function[each.value.function].email}"
  dynamic "condition" {
    for_each = each.value.condition == null ? [] : [each.value.condition]
    content {
      title       = condition.value.title
      description = try(condition.value.description, null)
      expression  = condition.value.expression
    }
  }
  depends_on = [terraform_data.binding_forms]
}
# Another Cloud Run service (the archive catalog's `invoke` document): the grant is on that one service,
# role roles/run.invoker by the module that owns it. Conditions are not applied to it.
resource "google_cloud_run_v2_service_iam_member" "binding" {
  for_each   = local.service_bindings
  project    = element(split("/", each.value.resource), 1)
  location   = element(split("/", each.value.resource), 3)
  name       = element(split("/", each.value.resource), 5)
  role       = each.value.role
  member     = "serviceAccount:${google_service_account.function[each.value.function].email}"
  depends_on = [terraform_data.binding_forms]
}
# A Cloud KMS key (the token issuer's signing key): the binding is on that one key, never on the key ring or
# the project, so the service account can use only it.
resource "google_kms_crypto_key_iam_member" "binding" {
  for_each      = local.key_bindings
  crypto_key_id = each.value.resource
  role          = each.value.role
  member        = "serviceAccount:${google_service_account.function[each.value.function].email}"
  dynamic "condition" {
    for_each = each.value.condition == null ? [] : [each.value.condition]
    content {
      title       = condition.value.title
      description = try(condition.value.description, null)
      expression  = condition.value.expression
    }
  }
  depends_on = [terraform_data.binding_forms]
}
# IAM database users are named after the service account email: without the .gserviceaccount.com
# suffix on PostgreSQL, truncated at the @ on MySQL.
resource "google_sql_user" "iam" {
  for_each = local.sql_users
  project  = each.value.project
  instance = each.value.instance
  name     = local.sql_user_name[each.key]
  type     = "CLOUD_IAM_SERVICE_ACCOUNT"
  lifecycle {
    precondition {
      condition     = each.value.engine != "mysql" || length(local.sql_user_name[each.key]) <= 32
      error_message = "A MySQL user name is at most 32 characters."
    }
  }
}
