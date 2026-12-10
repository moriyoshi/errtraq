mock_provider "google" {
  mock_data "google_project" { defaults = { number = "123456789012" } }
  mock_resource "google_service_account" {
    defaults = {
      email = "mock-account@example-project.iam.gserviceaccount.com"
      name  = "projects/example-project/serviceAccounts/mock-account@example-project.iam.gserviceaccount.com"
    }
  }
  mock_resource "google_cloud_run_v2_service" { defaults = { uri = "https://mock-service-abc123-ew.a.run.app" } }
}
override_resource {
  target = google_service_account.push
  values = {
    email = "push-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/push-sa@example-project.iam.gserviceaccount.com"
  }
}
override_resource {
  target = google_service_account.scheduler
  values = {
    email = "scheduler-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/scheduler-sa@example-project.iam.gserviceaccount.com"
  }
}
override_resource {
  target = google_service_account.function["ingest"]
  values = {
    email = "ingest-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/ingest-sa@example-project.iam.gserviceaccount.com"
  }
}
override_resource {
  target = google_service_account.function["api"]
  values = {
    email = "api-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/api-sa@example-project.iam.gserviceaccount.com"
  }
}
override_resource {
  target = google_service_account.function["consumer"]
  values = {
    email = "consumer-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/consumer-sa@example-project.iam.gserviceaccount.com"
  }
}
override_resource {
  target = google_service_account.function["cron"]
  values = {
    email = "cron-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/cron-sa@example-project.iam.gserviceaccount.com"
  }
}
override_resource {
  target = google_service_account.function["bootstrap"]
  values = {
    email = "bootstrap-sa@example-project.iam.gserviceaccount.com"
    name  = "projects/example-project/serviceAccounts/bootstrap-sa@example-project.iam.gserviceaccount.com"
  }
}
variables {
  name                         = "example"
  project_id                   = "example-project"
  region                       = "europe-west1"
  image                        = "europe-west1-docker.pkg.dev/example-project/errtraq/app@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  oidc_audience                = "errtraq-push"
  push_service_account_id      = "errtraq-push"
  scheduler_service_account_id = "errtraq-scheduler"
  operator_members             = ["user:operator@example.test"]
  labels                       = { app = "errtraq" }
  functions = {
    ingest = {
      roles         = ["ingest"]
      http          = ["ingest"]
      public        = true
      command       = ["node", "/app/ingest/index.mjs"]
      memory_mb     = 512
      cpu           = 1
      timeout_sec   = 30
      concurrency   = 80
      min_instances = 0
      max_instances = 20
      ingress       = "all"
      vpc_egress    = "private-ranges-only"
      environment   = { ERRTRAQ_BLOB_BUCKET = "bucket", ERRTRAQ_LOG_LEVEL = "debug" }
      secrets       = {}
      policies = [
        jsonencode([{ role = "projects/example-project/roles/example_blob_write", resource = "projects/_/buckets/bucket" }]),
        jsonencode([{ role = "roles/pubsub.publisher", resource = "projects/example-project/topics/example-shared" }]),
      ]
      secret_reads = []
    }
    api = {
      roles         = ["api"]
      http          = ["api"]
      public        = true
      command       = ["node", "/app/api/index.mjs"]
      memory_mb     = 512
      cpu           = 1
      timeout_sec   = 30
      concurrency   = 80
      min_instances = 0
      max_instances = 20
      ingress       = "all"
      vpc_egress    = "all-traffic"
      environment   = { ERRTRAQ_POSTGRES_INSTANCE = "example-project:europe-west1:example-sql", ERRTRAQ_POSTGRES_SOCKET_DIR = "/cloudsql" }
      secrets       = { ERRTRAQ_SOME_SECRET = "projects/example-project/secrets/api-token" }
      policies = [jsonencode([
        { role = "roles/cloudsql.instanceUser", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" }, iam_database_user = { project = "example-project", instance = "example-sql" } },
        { role = "roles/cloudsql.client", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" } },
        ]),
        # A second capability that resolves to the same bindings (Cloud SQL read and write): deduplicated.
        jsonencode([
          { role = "roles/cloudsql.instanceUser", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" }, iam_database_user = { project = "example-project", instance = "example-sql" } },
          { role = "roles/cloudsql.client", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" } },
      ])]
      secret_reads = ["projects/example-project/secrets/api-token"]
    }
    consumer = {
      roles         = ["consumer"]
      http          = []
      public        = false
      command       = ["node", "/app/consumer/index.mjs"]
      memory_mb     = 1024
      cpu           = 2
      timeout_sec   = 30
      concurrency   = 8
      min_instances = 1
      max_instances = 5
      ingress       = "internal"
      vpc_egress    = "private-ranges-only"
      environment   = {}
      secrets       = {}
      policies      = [jsonencode([]), jsonencode([{ role = "projects/example-project/roles/example_fs_store_read", resource = "projects/example-project", condition = { title = "t", expression = "resource.name == \"projects/example-project/databases/example-store\"" } }])]
      secret_reads  = []
    }
    cron = {
      roles         = ["cron"]
      http          = []
      public        = false
      command       = ["node", "/app/cron/index.mjs"]
      memory_mb     = 512
      cpu           = 1
      timeout_sec   = 30
      concurrency   = 1
      min_instances = 0
      max_instances = 20
      ingress       = "all"
      vpc_egress    = "private-ranges-only"
      environment   = {}
      secrets       = {}
      policies      = []
      secret_reads  = []
    }
    bootstrap = {
      roles         = ["bootstrap"]
      http          = []
      public        = false
      command       = ["node", "/app/bootstrap/index.mjs"]
      memory_mb     = 512
      cpu           = 1
      timeout_sec   = 120
      concurrency   = 1
      min_instances = 0
      max_instances = 1
      ingress       = "all"
      vpc_egress    = "private-ranges-only"
      environment   = { ERRTRAQ_BOOTSTRAP_SECRET_NAME = "errtraq-bootstrap" }
      secrets       = {}
      policies = [jsonencode([
        { role = "roles/cloudsql.instanceUser", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" }, iam_database_user = { project = "example-project", instance = "example-sql" } },
      ])]
      secret_reads = []
    }
  }
  queue_triggers = {
    shared = {
      function_id           = "consumer"
      subscription          = "projects/example-project/subscriptions/example-shared"
      topics                = ["ingest"]
      push_path             = "/_errtraq/push/shared"
      ack_deadline_sec      = 180
      ordered               = false
      min_backoff_sec       = 10
      max_backoff_sec       = 600
      dlq_enabled           = true
      max_delivery_attempts = 5
    }
    record = {
      function_id      = "consumer"
      subscription     = "projects/example-project/subscriptions/example-record"
      topics           = ["record"]
      push_path        = "/_errtraq/push/record"
      ack_deadline_sec = 120
      ordered          = true
    }
  }
  cron_triggers = {
    "bundle-cleanup" = { function_id = "cron", schedule = "*/15 * * * *", time_zone = "UTC", path = "/_errtraq/cron/bundle-cleanup", retry_count = 3 }
  }
}
run "functions_triggers_and_urls" {
  command = apply
  assert {
    condition     = output.ingest_url == "https://mock-service-abc123-ew.a.run.app" && output.api_url == output.ingest_url && output.bootstrap_url == output.ingest_url && toset(keys(output.service_account_emails)) == toset(["ingest", "api", "consumer", "cron", "bootstrap"])
    error_message = "URLs and per-function service accounts must be exposed."
  }
  assert {
    condition     = toset([for id, account in google_service_account.function : account.account_id]) == toset(["example-ingest", "example-api", "example-consumer", "example-cron", "example-bootstrap"]) && google_service_account.push.account_id == "errtraq-push" && google_service_account.scheduler.account_id == "errtraq-scheduler"
    error_message = "One service account per function plus the two invoker accounts, created from their ids."
  }
  assert {
    condition = alltrue([for id, service in google_cloud_run_v2_service.function :
      toset(service.custom_audiences) == toset(["errtraq-push"]) && service.template[0].containers[0].image == var.image && service.project == "example-project" && service.location == "europe-west1" && service.deletion_protection == false
    ])
    error_message = "Every service accepts the OIDC audience, runs the pinned image and lives in the explicit project and region."
  }
  assert {
    condition = alltrue([
      google_cloud_run_v2_service.function["consumer"].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY",
      google_cloud_run_v2_service.function["ingest"].ingress == "INGRESS_TRAFFIC_ALL",
      google_cloud_run_v2_service.function["consumer"].template[0].max_instance_request_concurrency == 8,
      google_cloud_run_v2_service.function["consumer"].template[0].scaling[0].min_instance_count == 1,
      google_cloud_run_v2_service.function["consumer"].template[0].scaling[0].max_instance_count == 5,
      google_cloud_run_v2_service.function["consumer"].template[0].containers[0].resources[0].limits["cpu"] == "2000m",
      google_cloud_run_v2_service.function["consumer"].template[0].containers[0].resources[0].limits["memory"] == "1024Mi",
      google_cloud_run_v2_service.function["bootstrap"].template[0].timeout == "120s",
      alltrue([for id, service in google_cloud_run_v2_service.function : join(" ", service.template[0].containers[0].command) == "node /app/${id}/index.mjs"]),
    ])
    error_message = "Ingress, concurrency, scaling, resources, timeout and command come from the function settings."
  }
  assert {
    condition     = one([for env in google_cloud_run_v2_service.function["ingest"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_LOG_LEVEL"]) == "debug"
    error_message = "The service receives the log level from its generated environment."
  }
  assert {
    condition     = alltrue([for id, service in google_cloud_run_v2_service.function : service.template[0].service_account == google_service_account.function[id].email])
    error_message = "Each service runs as its own service account, never the default compute account."
  }
  assert {
    condition = alltrue([
      length(google_cloud_run_v2_service.function["ingest"].template[0].vpc_access) == 0,
      length(google_cloud_run_v2_service.function["api"].template[0].volumes) == 1,
      toset(one(google_cloud_run_v2_service.function["api"].template[0].volumes).cloud_sql_instance[0].instances) == toset(["example-project:europe-west1:example-sql"]),
      one(google_cloud_run_v2_service.function["api"].template[0].containers[0].volume_mounts).mount_path == "/cloudsql",
      length(google_cloud_run_v2_service.function["ingest"].template[0].volumes) == 0,
    ])
    error_message = "Only a function bound to a Cloud SQL instance mounts the socket volume."
  }
  assert {
    condition = alltrue([
      toset([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.name]) == toset(["ERRTRAQ_POSTGRES_INSTANCE", "ERRTRAQ_POSTGRES_SOCKET_DIR", "ERRTRAQ_SOME_SECRET", "ERRTRAQ_PUSH_SERVICE_ACCOUNT", "ERRTRAQ_SCHEDULER_SERVICE_ACCOUNT"]),
      one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_SOME_SECRET"]) == "projects/example-project/secrets/api-token",
    ])
    error_message = "Secret bindings deliver the secret resource name, never a value, alongside the environment."
  }
  assert {
    condition = alltrue([
      toset([for id, service in google_cloud_run_v2_service.function : id if service.invoker_iam_disabled]) == toset(["ingest", "api"]),
      toset(keys(google_cloud_run_v2_service_iam_member.push)) == toset(["consumer"]),
      toset(keys(google_cloud_run_v2_service_iam_member.scheduler)) == toset(["cron"]),
      toset(keys(google_cloud_run_v2_service_iam_member.operator)) == toset(["bootstrap|user:operator@example.test"]),
      google_cloud_run_v2_service_iam_member.operator["bootstrap|user:operator@example.test"].member == "user:operator@example.test",
      google_cloud_run_v2_service_iam_member.push["consumer"].member == "serviceAccount:${google_service_account.push.email}",
      google_cloud_run_v2_service_iam_member.scheduler["cron"].member == "serviceAccount:${google_service_account.scheduler.email}",
    ])
    error_message = "Only the HTTP ingest and API services skip the invoker check; internal services admit only the push, scheduler and operator identities that trigger them."
  }
  assert {
    condition = alltrue([
      toset(keys(google_pubsub_subscription.push)) == toset(["shared", "record"]),
      google_pubsub_subscription.push["shared"].name == "example-shared",
      google_pubsub_subscription.push["shared"].topic == "projects/example-project/topics/example-shared",
      google_pubsub_subscription.push["shared"].ack_deadline_seconds == 180,
      !google_pubsub_subscription.push["shared"].enable_message_ordering,
      google_pubsub_subscription.push["record"].enable_message_ordering,
      google_pubsub_subscription.push["shared"].push_config[0].push_endpoint == "https://mock-service-abc123-ew.a.run.app/_errtraq/push/shared",
      google_pubsub_subscription.push["shared"].push_config[0].oidc_token[0].audience == "errtraq-push",
      google_pubsub_subscription.push["shared"].push_config[0].oidc_token[0].service_account_email == google_service_account.push.email,
      google_pubsub_subscription.push["shared"].retry_policy[0].minimum_backoff == "10s",
      google_pubsub_subscription.push["shared"].retry_policy[0].maximum_backoff == "600s",
      google_pubsub_subscription.push["shared"].dead_letter_policy[0].dead_letter_topic == "projects/example-project/topics/example-shared-dlq",
      google_pubsub_subscription.push["shared"].dead_letter_policy[0].max_delivery_attempts == 5,
      length(google_pubsub_subscription.push["record"].dead_letter_policy) == 0,
      length(google_pubsub_subscription.push["record"].retry_policy) == 0,
      google_pubsub_subscription.push["shared"].expiration_policy[0].ttl == "",
      google_pubsub_subscription.push["shared"].message_retention_duration == "604800s",
    ])
    error_message = "Push subscriptions use the reserved names with OIDC, ack deadline, ordering, retry and dead-letter settings."
  }
  assert {
    condition = alltrue([
      toset(keys(google_pubsub_topic_iam_member.dead_letter_publisher)) == toset(["shared"]),
      google_pubsub_topic_iam_member.dead_letter_publisher["shared"].topic == "projects/example-project/topics/example-shared-dlq",
      google_pubsub_topic_iam_member.dead_letter_publisher["shared"].role == "roles/pubsub.publisher",
      google_pubsub_topic_iam_member.dead_letter_publisher["shared"].member == "serviceAccount:service-123456789012@gcp-sa-pubsub.iam.gserviceaccount.com",
      toset(keys(google_pubsub_subscription_iam_member.dead_letter_subscriber)) == toset(["shared"]),
      google_pubsub_subscription_iam_member.dead_letter_subscriber["shared"].role == "roles/pubsub.subscriber",
      google_pubsub_subscription_iam_member.dead_letter_subscriber["shared"].member == "serviceAccount:service-123456789012@gcp-sa-pubsub.iam.gserviceaccount.com",
    ])
    error_message = "The Pub/Sub service agent can publish dead letters and subscribe to the source, only for dead-lettering queues."
  }
  assert {
    condition = alltrue([
      toset(keys(google_cloud_scheduler_job.cron)) == toset(["bundle-cleanup"]),
      google_cloud_scheduler_job.cron["bundle-cleanup"].name == "example-bundle-cleanup",
      google_cloud_scheduler_job.cron["bundle-cleanup"].time_zone == "UTC",
      google_cloud_scheduler_job.cron["bundle-cleanup"].schedule == "*/15 * * * *",
      google_cloud_scheduler_job.cron["bundle-cleanup"].retry_config[0].retry_count == 3,
      google_cloud_scheduler_job.cron["bundle-cleanup"].http_target[0].uri == "https://mock-service-abc123-ew.a.run.app/_errtraq/cron/bundle-cleanup",
      google_cloud_scheduler_job.cron["bundle-cleanup"].http_target[0].oidc_token[0].audience == "errtraq-push",
      google_cloud_scheduler_job.cron["bundle-cleanup"].http_target[0].oidc_token[0].service_account_email == google_service_account.scheduler.email,
    ])
    error_message = "Scheduler jobs call the cron route in UTC with the scheduler identity's OIDC token."
  }
  assert {
    condition = alltrue([
      toset(keys(google_secret_manager_secret_iam_member.read)) == toset(["api|projects/example-project/secrets/api-token"]),
      one(values(google_secret_manager_secret_iam_member.read)).secret_id == "api-token",
      one(values(google_secret_manager_secret_iam_member.read)).role == "roles/secretmanager.secretAccessor",
    ])
    error_message = "Secret accessor is bound per function on exactly the declared secret."
  }
  assert {
    condition = alltrue([
      toset(keys(google_project_iam_member.bootstrap_secret)) == toset(["bootstrap"]),
      toset(google_project_iam_custom_role.bootstrap_secret[0].permissions) == toset(["secretmanager.secrets.create", "secretmanager.secrets.get", "secretmanager.secrets.update", "secretmanager.versions.add", "secretmanager.versions.access"]),
      google_project_iam_member.bootstrap_secret["bootstrap"].condition[0].expression == "resource.name == \"projects/123456789012/secrets/errtraq-bootstrap\" || resource.name.startsWith(\"projects/123456789012/secrets/errtraq-bootstrap/\")",
      google_project_iam_member.bootstrap_secret["bootstrap"].member == "serviceAccount:${google_service_account.function["bootstrap"].email}",
    ])
    error_message = "The bootstrap function may create and use only its named secret."
  }
  assert {
    condition = alltrue([
      toset(keys(google_storage_bucket_iam_member.binding)) == toset(["ingest|0|0"]),
      google_storage_bucket_iam_member.binding["ingest|0|0"].bucket == "bucket",
      google_storage_bucket_iam_member.binding["ingest|0|0"].role == "projects/example-project/roles/example_blob_write",
      toset(keys(google_pubsub_topic_iam_member.binding)) == toset(["ingest|1|0"]),
      google_pubsub_topic_iam_member.binding["ingest|1|0"].topic == "example-shared",
      google_pubsub_topic_iam_member.binding["ingest|1|0"].role == "roles/pubsub.publisher",
      toset(keys(google_project_iam_member.binding)) == toset(["api|0|0", "api|0|1", "bootstrap|0|0", "consumer|1|0"]),
      google_project_iam_member.binding["api|0|0"].role == "roles/cloudsql.instanceUser",
      google_project_iam_member.binding["api|0|0"].condition[0].expression == "resource.name == 'projects/example-project/instances/example-sql'",
      google_project_iam_member.binding["consumer|1|0"].role == "projects/example-project/roles/example_fs_store_read",
      alltrue([for key, member in google_project_iam_member.binding : member.member == "serviceAccount:${google_service_account.function[split("|", key)[0]].email}"]),
    ])
    error_message = "Each distinct binding document entry binds its role to the owning function's service account on the resource it names, with its condition; an identical entry from another document is bound once."
  }
  assert {
    condition = alltrue([
      toset(keys(google_sql_user.iam)) == toset(["api|example-project|example-sql", "bootstrap|example-project|example-sql"]),
      alltrue([for user in values(google_sql_user.iam) : user.type == "CLOUD_IAM_SERVICE_ACCOUNT" && user.instance == "example-sql"]),
      toset([for user in values(google_sql_user.iam) : user.name]) == toset(["api-sa@example-project.iam", "bootstrap-sa@example-project.iam"]),
    ])
    error_message = "One IAM database user per function service account that holds the Cloud SQL login."
  }
  assert {
    condition = alltrue([
      [for env in google_cloud_run_v2_service.function["bootstrap"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_POSTGRES_GRANT_USERS"] == ["api-sa@example-project.iam,bootstrap-sa@example-project.iam"],
      alltrue([for id in ["ingest", "api", "consumer", "cron"] : length([for env in google_cloud_run_v2_service.function[id].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_POSTGRES_GRANT_USERS"]) == 0]),
    ])
    error_message = "Only the bootstrap role learns the list of function database users to grant data access to."
  }
  assert {
    condition = alltrue([
      [for env in google_cloud_run_v2_service.function["bootstrap"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_POSTGRES_GRANT_ROLES"] == ["api-sa@example-project.iam=api,bootstrap-sa@example-project.iam=bootstrap"],
      alltrue([for id in ["ingest", "api", "consumer", "cron"] : length([for env in google_cloud_run_v2_service.function[id].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_POSTGRES_GRANT_ROLES"]) == 0]),
    ])
    error_message = "Only the bootstrap role learns which store roles each function database user hosts, and each user is paired with exactly its own function's roles."
  }
}

# MySQL: the same Cloud SQL login documents with engine = "mysql" in the database user request.
run "cloudsql_mysql_users_and_socket" {
  command = apply
  variables {
    functions = {
      api = {
        roles         = ["api"]
        http          = []
        public        = false
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 8
        min_instances = 0
        max_instances = 2
        ingress       = "internal"
        vpc_egress    = "private-ranges-only"
        environment   = { ERRTRAQ_MYSQL_INSTANCE = "example-project:europe-west1:example-sql", ERRTRAQ_MYSQL_SOCKET_DIR = "/cloudsql", ERRTRAQ_MYSQL_DATABASE = "errtraq" }
        secrets       = {}
        policies = [jsonencode([
          { role = "roles/cloudsql.instanceUser", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" }, iam_database_user = { project = "example-project", instance = "example-sql", engine = "mysql" } },
          { role = "roles/cloudsql.client", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" } },
        ])]
        secret_reads = []
      }
      bootstrap = {
        roles         = ["bootstrap"]
        http          = []
        public        = false
        command       = ["node", "/app/bootstrap/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 8
        min_instances = 0
        max_instances = 2
        ingress       = "internal"
        vpc_egress    = "private-ranges-only"
        environment   = { ERRTRAQ_MYSQL_INSTANCE = "example-project:europe-west1:example-sql", ERRTRAQ_MYSQL_SOCKET_DIR = "/cloudsql", ERRTRAQ_MYSQL_DATABASE = "errtraq" }
        secrets       = {}
        policies = [jsonencode([
          { role = "roles/cloudsql.instanceUser", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" }, iam_database_user = { project = "example-project", instance = "example-sql", engine = "mysql" } },
          { role = "roles/cloudsql.client", resource = "projects/example-project", condition = { title = "t", description = "d", expression = "resource.name == 'projects/example-project/instances/example-sql'" } },
        ])]
        secret_reads = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  assert {
    condition = alltrue([
      toset(keys(google_sql_user.iam)) == toset(["api|example-project|example-sql", "bootstrap|example-project|example-sql"]),
      alltrue([for user in values(google_sql_user.iam) : user.type == "CLOUD_IAM_SERVICE_ACCOUNT" && user.instance == "example-sql"]),
      toset([for user in values(google_sql_user.iam) : user.name]) == toset(["api-sa", "bootstrap-sa"]),
    ])
    error_message = "A MySQL IAM database user is the service account email truncated at the @, one per function."
  }
  assert {
    condition = alltrue([
      length(google_cloud_run_v2_service.function["api"].template[0].volumes) == 1,
      toset(one(google_cloud_run_v2_service.function["api"].template[0].volumes).cloud_sql_instance[0].instances) == toset(["example-project:europe-west1:example-sql"]),
      one(google_cloud_run_v2_service.function["api"].template[0].containers[0].volume_mounts).mount_path == "/cloudsql",
    ])
    error_message = "The MySQL adapter's bindings mount the Cloud SQL socket volume as the PostgreSQL adapter's do."
  }
  assert {
    condition = alltrue([
      [for env in google_cloud_run_v2_service.function["bootstrap"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_MYSQL_GRANT_USERS"] == ["api-sa,bootstrap-sa"],
      [for env in google_cloud_run_v2_service.function["bootstrap"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_MYSQL_GRANT_ROLES"] == ["api-sa=api,bootstrap-sa=bootstrap"],
      length([for env in google_cloud_run_v2_service.function["bootstrap"].template[0].containers[0].env : env.name if startswith(env.name, "ERRTRAQ_POSTGRES_")]) == 0,
      length([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.name if endswith(env.name, "_GRANT_USERS") || endswith(env.name, "_GRANT_ROLES")]) == 0,
    ])
    error_message = "Only the bootstrap role learns the MySQL users to grant, under the MySQL setting names, with each user paired with its own function's roles."
  }
}
run "derived_invoker_account_ids" {
  command = apply
  variables {
    name                         = "abcdefghijklmnopqrs-"
    push_service_account_id      = null
    scheduler_service_account_id = null
  }
  assert {
    condition = alltrue([
      google_service_account.push.account_id == "abcdefghijklmnopqrs--push",
      google_service_account.scheduler.account_id == "abcdefghijklmnopqrs--scheduler",
      one([for env in google_cloud_run_v2_service.function["ingest"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_PUSH_SERVICE_ACCOUNT"]) == "abcdefghijklmnopqrs--push@example-project.iam.gserviceaccount.com",
      one([for env in google_cloud_run_v2_service.function["ingest"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_SCHEDULER_SERVICE_ACCOUNT"]) == "abcdefghijklmnopqrs--scheduler@example-project.iam.gserviceaccount.com",
    ])
    error_message = "Default account ids and verifier identities must derive from the stack name, including the 20-character edge."
  }
}
run "short_stack_invoker_account_ids" {
  command = apply
  variables {
    name                         = "ab"
    push_service_account_id      = null
    scheduler_service_account_id = null
  }
  assert {
    condition     = google_service_account.push.account_id == "ab-push" && google_service_account.scheduler.account_id == "ab-scheduler"
    error_message = "Short stack names must still produce valid distinct account ids."
  }
}
run "colliding_invoker_account_ids" {
  command = plan
  variables {
    push_service_account_id      = "example-scheduler"
    scheduler_service_account_id = null
  }
  expect_failures = [google_service_account.push]
}
run "vpc_egress_and_extras" {
  command = apply
  variables {
    vpc_network    = "projects/example-project/global/networks/main"
    vpc_subnetwork = "projects/example-project/regions/europe-west1/subnetworks/main"
  }
  assert {
    condition = alltrue([for id, service in google_cloud_run_v2_service.function :
      service.template[0].vpc_access[0].network_interfaces[0].network == "projects/example-project/global/networks/main" && service.template[0].vpc_access[0].egress == (id == "api" ? "ALL_TRAFFIC" : "PRIVATE_RANGES_ONLY")
    ])
    error_message = "Direct VPC egress follows each function's egress setting."
  }
}
run "vpc_only_for_services_that_opt_in" {
  command = apply
  variables {
    vpc_network    = "projects/example-project/global/networks/main"
    vpc_subnetwork = "projects/example-project/regions/europe-west1/subnetworks/main"
    functions      = merge(var.functions, { ingest = merge(var.functions["ingest"], { vpc = false }) })
  }
  assert {
    condition     = length(google_cloud_run_v2_service.function["ingest"].template[0].vpc_access) == 0 && alltrue([for id, service in google_cloud_run_v2_service.function : length(service.template[0].vpc_access) == 1 && service.template[0].vpc_access[0].network_interfaces[0].subnetwork == "projects/example-project/regions/europe-west1/subnetworks/main" if id != "ingest"])
    error_message = "A service with vpc = false stays outside the network while the others use Direct VPC egress."
  }
}
run "reject_unsupported_binding_form" {
  command = plan
  variables {
    functions = {
      ingest = {
        roles         = ["ingest"]
        http          = ["ingest"]
        public        = true
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = [jsonencode([{ role = "roles/viewer", resource = "folders/123" }])]
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [terraform_data.binding_forms]
}
run "reject_public_internal_function" {
  command = plan
  variables {
    functions = {
      consumer = {
        roles         = ["consumer"]
        http          = []
        public        = true
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 8
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
run "reject_tag_image" {
  command = plan
  variables {
    image = "europe-west1-docker.pkg.dev/example-project/errtraq/app:latest"
  }
  expect_failures = [var.image]
}
run "reject_bootstrap_trigger" {
  command = plan
  variables {
    queue_triggers = {
      shared = {
        function_id      = "bootstrap"
        subscription     = "projects/example-project/subscriptions/example-shared"
        topics           = ["ingest"]
        push_path        = "/_errtraq/push/shared"
        ack_deadline_sec = 180
      }
    }
  }
  expect_failures = [var.queue_triggers]
}
run "public_service_with_a_trigger_keeps_allusers_only" {
  command = plan
  variables {
    queue_triggers = {
      shared = {
        function_id      = "ingest"
        subscription     = "projects/example-project/subscriptions/example-shared"
        topics           = ["ingest"]
        push_path        = "/_errtraq/push/shared"
        ack_deadline_sec = 180
      }
    }
    cron_triggers = {}
  }
  assert {
    condition     = !contains(keys(google_cloud_run_v2_service_iam_member.push), "ingest") && length(google_cloud_run_v2_service_iam_member.push) == 0 && length(google_cloud_run_v2_service_iam_member.scheduler) == 0
    error_message = "A public service needs no invoker grant for the trigger identities, and a service without triggers gets none."
  }
}
run "reject_bootstrap_sharing_a_function" {
  command = plan
  variables {
    functions = {
      bootstrap = {
        roles         = ["bootstrap", "consumer"]
        http          = []
        public        = false
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 1
        min_instances = 0
        max_instances = 1
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
# M7d: the notifier stands alone and serves no HTTP.
run "reject_notifier_sharing_a_function" {
  command = plan
  variables {
    functions = {
      notifier = {
        roles         = ["notifier", "consumer"]
        http          = []
        public        = false
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 1
        min_instances = 0
        max_instances = 1
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
# M7d: the notifier stands alone and serves no HTTP.
run "reject_notifier_exposed_over_http" {
  command = plan
  variables {
    functions = {
      notifier = {
        roles         = ["notifier"]
        http          = ["api"]
        public        = true
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 1
        min_instances = 0
        max_instances = 1
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
run "api_settings_reach_only_the_api_service" {
  command = apply
  variables {
    ingest_public_url = "https://ingest.example.com"
    public_api_url    = "https://errtraq.example.com"
    api_cors_origins  = ["https://ui.example.com"]
    auth_config = {
      oidc  = { issuer = "https://idp.example.com", audience = "errtraq" }
      proxy = { kind = "signed", preset = "google-iap", audience = "/projects/1/global/backendServices/2" }
    }
  }
  assert {
    condition = alltrue([
      for id, service in google_cloud_run_v2_service.function : (
        join(",", sort([for env in service.template[0].containers[0].env : env.name if startswith(env.name, "ERRTRAQ_PUBLIC_") || env.name == "ERRTRAQ_AUTH_CONFIG" || env.name == "ERRTRAQ_API_CORS_ORIGINS"])) ==
        (id == "api" ? "ERRTRAQ_API_CORS_ORIGINS,ERRTRAQ_AUTH_CONFIG,ERRTRAQ_PUBLIC_API_URL,ERRTRAQ_PUBLIC_INGEST_URL" : "")
      )
    ])
    error_message = "Public URLs, CORS origins and sign-in settings are delivered to the API service only."
  }
  assert {
    condition = alltrue([
      one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_API_CORS_ORIGINS"]) == jsonencode(["https://ui.example.com"]),
      one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_PUBLIC_API_URL"]) == "https://errtraq.example.com",
      jsondecode(one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_AUTH_CONFIG"])).proxy.audience == "/projects/1/global/backendServices/2",
      length(google_iap_web_cloud_run_service_iam_member.accessor) == 0,
      alltrue([for id, service in google_cloud_run_v2_service.function : service.iap_enabled == null || service.iap_enabled == false]),
    ])
    error_message = "The values are delivered as given (JSON for the list and the settings), and IAP stays off without var.iap."
  }
}
# TI-c: the issuer service holds the signing-key binding (on the one key), and nothing else does.
run "issuer_service_with_the_signing_key_binding" {
  command = apply
  override_resource {
    target = google_service_account.function["issuer"]
    values = {
      email = "issuer-sa@example-project.iam.gserviceaccount.com"
      name  = "projects/example-project/serviceAccounts/issuer-sa@example-project.iam.gserviceaccount.com"
    }
  }
  variables {
    functions = {
      api = {
        roles         = ["api"]
        http          = ["api"]
        public        = true
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
      issuer = {
        roles         = ["issuer"]
        http          = ["issuer"]
        public        = true
        command       = ["node", "/app/issuer/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = { ERRTRAQ_SIGNER_KEY_VERSION = "projects/example-project/locations/europe-west1/keyRings/example-token-signing/cryptoKeys/issuer/cryptoKeyVersions/1" }
        secrets       = {}
        policies      = [jsonencode([{ role = "roles/cloudkms.signerVerifier", resource = "projects/example-project/locations/europe-west1/keyRings/example-token-signing/cryptoKeys/issuer" }])]
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
    issuer_config  = { issuer = "errtraq:example", audience = "errtraq", apiMaxLifetimeSec = 86400, tokenIssuer = { publicUrl = "https://tokens.example.com", clients = [] } }
  }
  assert {
    condition = (
      length(google_kms_crypto_key_iam_member.binding) == 1 &&
      one(values(google_kms_crypto_key_iam_member.binding)).crypto_key_id == "projects/example-project/locations/europe-west1/keyRings/example-token-signing/cryptoKeys/issuer" &&
      one(values(google_kms_crypto_key_iam_member.binding)).role == "roles/cloudkms.signerVerifier" &&
      one(values(google_kms_crypto_key_iam_member.binding)).member == "serviceAccount:issuer-sa@example-project.iam.gserviceaccount.com" &&
      length(google_project_iam_member.binding) == 0
    )
    error_message = "The issuer service account alone gets signerVerifier, on the one key (a cryptoKeys binding, never project-wide)."
  }
  assert {
    condition = (
      google_cloud_run_v2_service.function["issuer"].invoker_iam_disabled == true &&
      output.issuer_url == "https://mock-service-abc123-ew.a.run.app" &&
      length(google_cloud_run_v2_service_iam_member.push) == 0 && length(google_cloud_run_v2_service_iam_member.scheduler) == 0
    )
    error_message = "The issuer service is public through invoker_iam_disabled and has its own URL (no allUsers grant)."
  }
  assert {
    condition = alltrue([
      for id, service in google_cloud_run_v2_service.function : (
        length([for env in service.template[0].containers[0].env : env.name if env.name == "ERRTRAQ_ISSUER_CONFIG" || env.name == "ERRTRAQ_SIGNER_KEY_VERSION"]) == (id == "issuer" ? 2 : 0)
      )
    ])
    error_message = "The issuer settings and the key version reach the issuer service only."
  }
}
# R2b: the release service is public (like ingest), has its own URL, never sits behind IAP and shares nothing.
run "release_service_on_its_own_public_url" {
  command = apply
  variables {
    functions = {
      api = {
        roles         = ["api"]
        http          = ["api"]
        public        = false
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
      release = {
        roles         = ["release"]
        http          = ["release"]
        public        = true
        command       = ["node", "/app/release/index.mjs"]
        memory_mb     = 1024
        cpu           = 1
        timeout_sec   = 120
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers     = {}
    cron_triggers      = {}
    release_public_url = "https://release.example.com"
    auth_config        = { issuers = [{ issuer = "https://idp.example.com", audience = "errtraq" }], proxy = { preset = "google-iap" } }
    iap                = { members = ["user:operator@example.com"] }
  }
  assert {
    condition     = google_cloud_run_v2_service.function["release"].invoker_iam_disabled == true && google_cloud_run_v2_service.function["release"].iap_enabled == null && google_cloud_run_v2_service.function["api"].iap_enabled == true && output.release_url == "https://mock-service-abc123-ew.a.run.app" && jsonencode(sort(keys(google_cloud_run_v2_service_iam_member.iap_invoker))) == jsonencode(["api"])
    error_message = "The release service is public through invoker_iam_disabled, outside IAP (which guards the API service only), and has its own URL."
  }
  assert {
    condition = (
      one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_RELEASE_URL"]) == "https://release.example.com" &&
      length([for env in google_cloud_run_v2_service.function["release"].template[0].containers[0].env : env.name if env.name == "ERRTRAQ_RELEASE_URL"]) == 0
    )
    error_message = "Only the API service receives the release origin."
  }
  assert {
    condition     = alltrue([for id in ["api", "release"] : length([for env in google_cloud_run_v2_service.function[id].template[0].containers[0].env : env.name if env.name == "ERRTRAQ_AUTH_CONFIG"]) == 1])
    error_message = "The release service authenticates callers with the same sign-in settings as the API."
  }
  assert {
    condition     = google_cloud_run_v2_service.function["release"].template[0].timeout == "120s" && google_cloud_run_v2_service.function["release"].template[0].containers[0].resources[0].limits.memory == "1024Mi"
    error_message = "The release service carries the sizing the stack gives it."
  }
}
run "release_url_is_empty_without_the_role" {
  command = plan
  variables {
    functions = {
      api = {
        roles         = ["api"]
        http          = ["api"]
        public        = true
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  assert {
    condition     = output.release_url == ""
    error_message = "release_url is empty without a release service."
  }
}
run "reject_a_private_release" {
  command = plan
  variables {
    functions = {
      release = {
        roles         = ["release"]
        http          = ["release"]
        public        = false
        command       = ["node", "/app/release/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
run "reject_a_grouped_release" {
  command = plan
  variables {
    functions = {
      shared = {
        roles         = ["api", "release"]
        http          = ["api", "release"]
        public        = true
        command       = ["node", "/app/shared/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
run "reject_a_release_sharing_a_service_with_another_role" {
  command = plan
  variables {
    functions = {
      shared = {
        roles         = ["consumer", "release"]
        http          = ["release"]
        public        = true
        command       = ["node", "/app/shared/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
run "reject_a_release_without_its_url" {
  command = plan
  variables {
    functions = {
      release = {
        roles         = ["release"]
        http          = []
        public        = false
        command       = ["node", "/app/release/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.functions]
}
run "reject_a_release_public_url_with_a_path" {
  command = plan
  variables {
    functions = {
      api = {
        roles         = ["api"]
        http          = ["api"]
        public        = true
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers     = {}
    cron_triggers      = {}
    release_public_url = "https://release.example.com/path"
  }
  expect_failures = [var.release_public_url]
}
run "reject_a_key_ring_wide_binding" {
  command = plan
  variables {
    functions = {
      issuer = {
        roles         = ["issuer"]
        http          = ["issuer"]
        public        = true
        command       = ["node", "/app/issuer/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = [jsonencode([{ role = "roles/cloudkms.signerVerifier", resource = "projects/example-project/locations/europe-west1/keyRings/example-token-signing" }])]
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
    issuer_config  = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
  }
  expect_failures = [terraform_data.binding_forms]
}
run "accept_an_underscored_queue_key" {
  command = plan
  variables {
    queue_triggers = merge(var.queue_triggers, {
      archive_project = {
        function_id           = "consumer"
        subscription          = "projects/example-project/subscriptions/example-archive_project"
        topics                = ["archive.project"]
        push_path             = "/_errtraq/push/archive_project"
        ack_deadline_sec      = 600
        min_backoff_sec       = 10
        max_backoff_sec       = 600
        dlq_enabled           = true
        max_delivery_attempts = 5
      }
    })
  }
  assert {
    condition     = google_pubsub_subscription.push["archive_project"].name == "example-archive_project" && google_pubsub_subscription.push["archive_project"].ack_deadline_seconds == 600
    error_message = "The archive.project queue is named with an underscore (as the pubsub module names it) and keeps its 600 s ack deadline."
  }
}
run "bind_run_invoker_on_the_catalog_service" {
  command = apply
  override_resource {
    target = google_service_account.function["archive"]
    values = {
      email = "archive-sa@example-project.iam.gserviceaccount.com"
      name  = "projects/example-project/serviceAccounts/archive-sa@example-project.iam.gserviceaccount.com"
    }
  }
  variables {
    functions = {
      archive = {
        roles         = ["archive"]
        http          = []
        public        = false
        command       = ["node", "/app/archive/index.mjs"]
        memory_mb     = 1024
        cpu           = 1
        timeout_sec   = 300
        concurrency   = 1
        min_instances = 0
        max_instances = 5
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = [jsonencode([{ role = "roles/run.invoker", resource = "projects/example-project/locations/europe-west1/services/example-catalog" }])]
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  assert {
    condition = (
      length(google_cloud_run_v2_service_iam_member.binding) == 1 &&
      one(values(google_cloud_run_v2_service_iam_member.binding)).name == "example-catalog" &&
      one(values(google_cloud_run_v2_service_iam_member.binding)).location == "europe-west1" &&
      one(values(google_cloud_run_v2_service_iam_member.binding)).role == "roles/run.invoker" &&
      one(values(google_cloud_run_v2_service_iam_member.binding)).member == "serviceAccount:archive-sa@example-project.iam.gserviceaccount.com" &&
      length(google_project_iam_member.binding) == 0 && length(google_storage_bucket_iam_member.binding) == 0
    )
    error_message = "A services/<name> binding is run.invoker on that one service for the function's service account only."
  }
}
run "reject_a_service_binding_with_a_wildcard_name" {
  command = plan
  variables {
    functions = {
      archive = {
        roles         = ["archive"]
        http          = []
        public        = false
        command       = ["node", "/app/archive/index.mjs"]
        memory_mb     = 1024
        cpu           = 1
        timeout_sec   = 300
        concurrency   = 1
        min_instances = 0
        max_instances = 5
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = [jsonencode([{ role = "roles/run.invoker", resource = "projects/example-project/locations/europe-west1/services/*" }])]
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [terraform_data.binding_forms]
}
run "reject_a_private_issuer" {
  command = plan
  variables {
    functions = {
      issuer = {
        roles         = ["issuer"]
        http          = ["issuer"]
        public        = false
        command       = ["node", "/app/issuer/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
    issuer_config  = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
  }
  expect_failures = [var.functions]
}
run "reject_a_grouped_issuer" {
  command = plan
  variables {
    functions = {
      shared = {
        roles         = ["api", "issuer"]
        http          = ["api", "issuer"]
        public        = true
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
    issuer_config  = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
  }
  expect_failures = [var.functions]
}
run "reject_an_issuer_sharing_a_service_with_another_role" {
  command = plan
  variables {
    functions = {
      shared = {
        roles         = ["consumer", "issuer"]
        http          = ["issuer"]
        public        = true
        command       = ["node", "/app/shared/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
    issuer_config  = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
  }
  expect_failures = [var.functions]
}
run "reject_issuer_settings_without_an_issuer" {
  command = plan
  variables {
    issuer_config = { issuer = "errtraq:example", audience = "errtraq", tokenIssuer = {} }
  }
  expect_failures = [var.issuer_config]
}
run "reject_an_issuer_without_settings" {
  command = plan
  variables {
    functions = {
      issuer = {
        roles         = ["issuer"]
        http          = ["issuer"]
        public        = true
        command       = ["node", "/app/issuer/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 10
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  expect_failures = [var.issuer_config]
}
# M7d: the notifier renders issue links, so it receives the public API origin too; no other service does.
run "public_api_url_reaches_the_notifier" {
  command = apply
  variables {
    public_api_url = "https://errtraq.example.com"
    functions = {
      api = {
        roles         = ["api"]
        http          = ["api"]
        public        = true
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
      consumer = {
        roles         = ["consumer"]
        http          = []
        public        = false
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 1
        min_instances = 0
        max_instances = 1
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
      notifier = {
        roles         = ["notifier"]
        http          = []
        public        = false
        command       = ["node", "x"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 1
        min_instances = 0
        max_instances = 1
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  assert {
    condition = alltrue([
      for id, service in google_cloud_run_v2_service.function : (
        join(",", [for env in service.template[0].containers[0].env : env.name if env.name == "ERRTRAQ_PUBLIC_API_URL"]) ==
        (id == "api" || id == "notifier" ? "ERRTRAQ_PUBLIC_API_URL" : "")
      )
    ])
    error_message = "The API and notifier services receive the public API origin; the consumer does not."
  }
}
run "reject_a_public_api_origin_with_a_path" {
  command = plan
  variables {
    public_api_url = "https://errtraq.example.com/app"
  }
  expect_failures = [var.public_api_url]
}
run "reject_a_wildcard_cors_origin" {
  command = plan
  variables {
    api_cors_origins = ["*"]
  }
  expect_failures = [var.api_cors_origins]
}
run "iap_on_the_api_service" {
  command = apply
  variables {
    iap = { members = ["user:alice@example.test", "group:team@example.test"] }
    auth_config = {
      proxy = { kind = "signed", preset = "google-iap" }
    }
    functions = {
      ingest = {
        roles         = ["ingest"]
        http          = ["ingest"]
        public        = true
        command       = ["node", "/app/ingest/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
      api = {
        roles         = ["api"]
        http          = ["api"]
        public        = false
        command       = ["node", "/app/api/index.mjs"]
        memory_mb     = 512
        cpu           = 1
        timeout_sec   = 30
        concurrency   = 80
        min_instances = 0
        max_instances = 20
        ingress       = "all"
        vpc_egress    = "private-ranges-only"
        environment   = {}
        secrets       = {}
        policies      = []
        secret_reads  = []
      }
    }
    queue_triggers = {}
    cron_triggers  = {}
  }
  assert {
    condition = alltrue([
      google_cloud_run_v2_service.function["api"].iap_enabled == true,
      google_cloud_run_v2_service.function["api"].invoker_iam_disabled == false,
      google_cloud_run_v2_service.function["api"].ingress == "INGRESS_TRAFFIC_ALL",
      # Ingest keeps its public invoker, ingress and no IAP: SDK clients cannot pass IAP.
      google_cloud_run_v2_service.function["ingest"].invoker_iam_disabled == true,
      google_cloud_run_v2_service.function["ingest"].iap_enabled == null || google_cloud_run_v2_service.function["ingest"].iap_enabled == false,
      google_cloud_run_v2_service.function["ingest"].ingress == "INGRESS_TRAFFIC_ALL",
      toset(keys(google_cloud_run_v2_service_iam_member.iap_invoker)) == toset(["api"]),
      toset(keys(google_cloud_run_v2_service_iam_member.push)) == toset([]),
      google_cloud_run_v2_service_iam_member.iap_invoker["api"].role == "roles/run.invoker",
      google_cloud_run_v2_service_iam_member.iap_invoker["api"].member == "serviceAccount:service-123456789012@gcp-sa-iap.iam.gserviceaccount.com",
    ])
    error_message = "IAP is enabled on the API service, which then keeps the invoker check for the IAP service agent only."
  }
  assert {
    condition = alltrue([
      toset(keys(google_iap_web_cloud_run_service_iam_member.accessor)) == toset(["api|user:alice@example.test", "api|group:team@example.test"]),
      alltrue([for key, grant in google_iap_web_cloud_run_service_iam_member.accessor : grant.role == "roles/iap.httpsResourceAccessor" && grant.cloud_run_service_name == "example-api" && grant.location == "europe-west1"]),
    ])
    error_message = "Exactly the listed members pass IAP, through the accessor role."
  }
  assert {
    condition     = jsondecode(one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_AUTH_CONFIG"])).proxy.audience == "/projects/123456789012/locations/europe-west1/services/example-api"
    error_message = "A google-iap proxy without an audience gets the IAP audience of the service."
  }
}
run "reject_iap_on_a_public_api_service" {
  command = plan
  variables {
    iap = { members = ["user:alice@example.test"] }
  }
  expect_failures = [var.functions]
}
run "reject_iap_for_everyone" {
  command = plan
  variables {
    iap = { members = ["allUsers"] }
  }
  expect_failures = [var.iap]
}
run "the_api_service_sends_the_rendered_ui_shell" {
  command = apply
  variables {
    ui_build_anchor          = "tests/build/api/index.mjs"
    ui_config                = { auth = "token", oidc = { issuer = "https://accounts.example.com", clientId = "errtraq-ui", token = "id" }, connectSrc = ["https://oauth2.example.com/token"] }
    ui_shell_template_sha256 = "YmXcTEvqdEUK4kACDTTOyec4+8YdAJtJtOJ+zl210tE="
  }
  assert {
    condition     = one([for env in google_cloud_run_v2_service.function["api"].template[0].containers[0].env : env.value if env.name == "ERRTRAQ_UI_SHELL"]) == "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"connect-src 'self' https://accounts.example.com https://oauth2.example.com\"><script type=\"application/json\" id=\"errtraq-config\">{\"auth\":\"token\",\"connectSrc\":[\"https://oauth2.example.com/token\"],\"oidc\":{\"clientId\":\"errtraq-ui\",\"issuer\":\"https://accounts.example.com\",\"token\":\"id\"}}</script>\n"
    error_message = "The API service carries the shell rendered from the UI settings and the build's template."
  }
  assert {
    condition     = alltrue([for id in ["ingest", "consumer", "cron", "bootstrap"] : length([for env in google_cloud_run_v2_service.function[id].template[0].containers[0].env : env if env.name == "ERRTRAQ_UI_SHELL"]) == 0])
    error_message = "Only the service that serves the UI carries its shell."
  }
}
run "the_ui_shell_refuses_a_template_other_than_the_verified_one" {
  command = plan
  variables {
    ui_build_anchor          = "tests/build/api/index.mjs"
    ui_config                = { auth = "token" }
    ui_shell_template_sha256 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
  }
  expect_failures = [terraform_data.ui_shell]
}
