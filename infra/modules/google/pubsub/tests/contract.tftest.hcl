mock_provider "google" {}
run "queues_and_policies" {
  command = apply
  variables {
    name       = "example"
    project_id = "example-project"
    region     = "europe-west1"
    physical_queues = {
      shared          = { ack_deadline_sec = 180, min_backoff_sec = 10, max_backoff_sec = 600, dlq_enabled = true, max_delivery_attempts = 5 }
      record          = { ordered = true, ack_deadline_sec = 180, dlq_enabled = true, max_delivery_attempts = 5 }
      plain           = { ack_deadline_sec = 60, dlq_enabled = false }
      ingest          = { ack_deadline_sec = 180, min_backoff_sec = 10, max_backoff_sec = 600, dlq_enabled = true, max_delivery_attempts = 5 }
      archive_project = { ack_deadline_sec = 180, min_backoff_sec = 10, max_backoff_sec = 600, dlq_enabled = true, max_delivery_attempts = 5 }
      notifications   = { ack_deadline_sec = 180, min_backoff_sec = 10, max_backoff_sec = 600, dlq_enabled = true, max_delivery_attempts = 5 }
    }
  }
  assert {
    condition = jsonencode(output.queues) == jsonencode({
      ingest          = { topic = "projects/example-project/topics/example-ingest", subscription = "projects/example-project/subscriptions/example-ingest", dlq_topic = "projects/example-project/topics/example-ingest-dlq", dlq_subscription = "projects/example-project/subscriptions/example-ingest-dlq" }
      archive_project = { topic = "projects/example-project/topics/example-archive_project", subscription = "projects/example-project/subscriptions/example-archive_project", dlq_topic = "projects/example-project/topics/example-archive_project-dlq", dlq_subscription = "projects/example-project/subscriptions/example-archive_project-dlq" }
      notifications   = { topic = "projects/example-project/topics/example-notifications", subscription = "projects/example-project/subscriptions/example-notifications", dlq_topic = "projects/example-project/topics/example-notifications-dlq", dlq_subscription = "projects/example-project/subscriptions/example-notifications-dlq" }
      plain           = { topic = "projects/example-project/topics/example-plain", subscription = "projects/example-project/subscriptions/example-plain", dlq_topic = "", dlq_subscription = "" }
      record          = { topic = "projects/example-project/topics/example-record", subscription = "projects/example-project/subscriptions/example-record", dlq_topic = "projects/example-project/topics/example-record-dlq", dlq_subscription = "projects/example-project/subscriptions/example-record-dlq" }
      shared          = { topic = "projects/example-project/topics/example-shared", subscription = "projects/example-project/subscriptions/example-shared", dlq_topic = "projects/example-project/topics/example-shared-dlq", dlq_subscription = "projects/example-project/subscriptions/example-shared-dlq" }
    })
    error_message = "Topics are <name>-<physical>, dead-letter topics <name>-<physical>-dlq, and the subscription name is reserved as <name>-<physical>."
  }
  assert {
    condition     = toset(keys(google_pubsub_topic.dlq)) == toset(["shared", "record", "ingest", "archive_project", "notifications"]) && toset(keys(google_pubsub_subscription.dlq)) == toset(["shared", "record", "ingest", "archive_project", "notifications"])
    error_message = "Dead-letter topics and their retaining subscriptions exist exactly for queues with a DLQ."
  }
  assert {
    condition     = alltrue([for subscription in values(google_pubsub_subscription.dlq) : subscription.expiration_policy[0].ttl == "" && subscription.message_retention_duration == "1209600s"])
    error_message = "The dead-letter subscription must never expire and keep messages for 14 days."
  }
  assert {
    condition     = alltrue([for topic in concat(values(google_pubsub_topic.queue), values(google_pubsub_topic.dlq)) : toset(topic.message_storage_policy[0].allowed_persistence_regions) == toset(["europe-west1"])])
    error_message = "Messages persist only in the explicit region."
  }
  assert {
    condition = alltrue([for key in ["shared", "record", "plain", "ingest", "archive_project", "notifications"] :
      jsonencode(jsondecode(output.policies.produce[key])) == jsonencode([{ role = "roles/pubsub.publisher", resource = "projects/example-project/topics/example-${key}" }]) &&
      length(jsondecode(output.policies.consume[key])) == 0
    ])
    error_message = "Producers publish on exactly the physical topic; consumers need no binding because push uses run.invoker."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["produce", "consume"]) && alltrue([for policies in values(output.policies) : toset(keys(policies)) == toset(["shared", "record", "plain", "ingest", "archive_project", "notifications"])])
    error_message = "Policy output shape must follow the descriptor."
  }
}
run "dead_letter_alert_policies" {
  command = apply
  variables {
    name       = "example"
    project_id = "example-project"
    region     = "europe-west1"
    physical_queues = {
      ingest        = { ack_deadline_sec = 180, dlq_enabled = true }
      notifications = { ack_deadline_sec = 180, dlq_enabled = true }
      plain         = { ack_deadline_sec = 60, dlq_enabled = false }
    }
  }
  assert {
    condition     = toset(keys(google_monitoring_alert_policy.dlq_messages)) == toset(["ingest", "notifications"])
    error_message = "Exactly the queues with a dead-letter subscription, the notifications queue included, get an alert policy."
  }
  assert {
    condition = alltrue([for key, policy in google_monitoring_alert_policy.dlq_messages :
      policy.display_name == "example-${key}-dlq-messages" &&
      policy.conditions[0].condition_threshold[0].filter == "metric.type=\"pubsub.googleapis.com/subscription/num_undelivered_messages\" AND resource.type=\"pubsub_subscription\" AND resource.labels.subscription_id=\"example-${key}-dlq\"" &&
      policy.conditions[0].condition_threshold[0].comparison == "COMPARISON_GT" &&
      policy.conditions[0].condition_threshold[0].threshold_value == 0 &&
      policy.conditions[0].condition_threshold[0].duration == "0s" &&
      policy.conditions[0].condition_threshold[0].aggregations[0].per_series_aligner == "ALIGN_MAX" &&
      length(policy.notification_channels) == 0
    ])
    error_message = "Each policy must fire on any undelivered message of its own dead-letter subscription and, without channels, notify nobody."
  }
}
run "dead_letter_alert_channels_and_opt_out" {
  command = apply
  variables {
    name                        = "example"
    project_id                  = "example-project"
    region                      = "europe-west1"
    alert_notification_channels = ["projects/example-project/notificationChannels/1234567890"]
    physical_queues = {
      ingest = { ack_deadline_sec = 180, dlq_enabled = true }
    }
  }
  assert {
    condition     = length(google_monitoring_alert_policy.dlq_messages["ingest"].notification_channels) == 1 && tolist(google_monitoring_alert_policy.dlq_messages["ingest"].notification_channels)[0] == "projects/example-project/notificationChannels/1234567890"
    error_message = "The operator's channels must be notified."
  }
}
run "dead_letter_alert_opt_out" {
  command = apply
  variables {
    name              = "example"
    project_id        = "example-project"
    region            = "europe-west1"
    dlq_alert_enabled = false
    physical_queues = {
      ingest = { ack_deadline_sec = 180, dlq_enabled = true }
    }
  }
  assert {
    condition     = length(google_monitoring_alert_policy.dlq_messages) == 0
    error_message = "dlq_alert_enabled = false creates no policy."
  }
}
run "reject_malformed_notification_channel" {
  command = plan
  variables {
    name                        = "example"
    project_id                  = "example-project"
    region                      = "europe-west1"
    alert_notification_channels = ["not-a-channel"]
    physical_queues             = { shared = { ack_deadline_sec = 180, dlq_enabled = false } }
  }
  expect_failures = [var.alert_notification_channels]
}
run "reject_low_delivery_attempts" {
  command = plan
  variables {
    name            = "example"
    project_id      = "example-project"
    region          = "europe-west1"
    physical_queues = { shared = { ack_deadline_sec = 180, dlq_enabled = true, max_delivery_attempts = 4 } }
  }
  expect_failures = [var.physical_queues]
}
run "reject_missing_region" {
  command = plan
  variables {
    name            = "example"
    project_id      = "example-project"
    region          = "europe"
    physical_queues = { shared = { ack_deadline_sec = 180, dlq_enabled = false } }
  }
  expect_failures = [var.region]
}
run "reject_unordered_backoff" {
  command = plan
  variables {
    name            = "example"
    project_id      = "example-project"
    region          = "europe-west1"
    physical_queues = { shared = { ack_deadline_sec = 180, min_backoff_sec = 100, max_backoff_sec = 10, dlq_enabled = false } }
  }
  expect_failures = [var.physical_queues]
}
run "reject_ack_deadline_over_600" {
  command = plan
  variables {
    name            = "example"
    project_id      = "example-project"
    region          = "europe-west1"
    physical_queues = { shared = { ack_deadline_sec = 601, dlq_enabled = false } }
  }
  expect_failures = [var.physical_queues]
}
