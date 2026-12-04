locals {
  queues_with_dlq = { for key, queue in var.physical_queues : key => queue if queue.dlq_enabled }
}
# Naming contract shared with the platform module, which derives names from the subscription name:
#   topic              <name>-<physical>
#   dead-letter topic  <name>-<physical>-dlq
#   subscription       <name>-<physical>   (reserved here, created by the platform module)
resource "google_pubsub_topic" "queue" {
  for_each = var.physical_queues
  project  = var.project_id
  name     = "${var.name}-${each.key}"
  labels   = var.labels
  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }
}
resource "google_pubsub_topic" "dlq" {
  for_each = local.queues_with_dlq
  project  = var.project_id
  name     = "${var.name}-${each.key}-dlq"
  labels   = var.labels
  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }
}
# The dead-letter topic retains messages in a pull subscription so an operator can inspect and redrive
# them; without it dead-lettered messages would be dropped. Messages are kept for 14 days and the
# subscription never expires on inactivity.
resource "google_pubsub_subscription" "dlq" {
  for_each                   = local.queues_with_dlq
  project                    = var.project_id
  name                       = "${var.name}-${each.key}-dlq"
  topic                      = google_pubsub_topic.dlq[each.key].id
  labels                     = var.labels
  ack_deadline_seconds       = 60
  message_retention_duration = "1209600s"
  expiration_policy {
    ttl = ""
  }
}
# A message on a dead-letter subscription means a message exhausted its delivery attempts and needs an operator
# (replay it with `errtraq queue replay-dlq`). `num_undelivered_messages` is sampled every minute and reported with a delay of up
# to a few minutes. The policy needs the Cloud Monitoring API and notifies the given channels only: with none, it opens an incident
# in the console, which is visible but pages nobody.
resource "google_monitoring_alert_policy" "dlq_messages" {
  for_each     = var.dlq_alert_enabled ? local.queues_with_dlq : {}
  project      = var.project_id
  display_name = "${var.name}-${each.key}-dlq-messages"
  combiner     = "OR"
  user_labels  = var.labels
  conditions {
    display_name = "Messages are waiting on the ${google_pubsub_subscription.dlq[each.key].name} dead-letter subscription"
    condition_threshold {
      filter          = "metric.type=\"pubsub.googleapis.com/subscription/num_undelivered_messages\" AND resource.type=\"pubsub_subscription\" AND resource.labels.subscription_id=\"${google_pubsub_subscription.dlq[each.key].name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period   = "300s"
        per_series_aligner = "ALIGN_MAX"
      }
      trigger {
        count = 1
      }
    }
  }
  notification_channels = var.alert_notification_channels
  alert_strategy {
    auto_close = "86400s"
  }
  documentation {
    mime_type = "text/markdown"
    content   = "Messages sit on the dead-letter subscription `${google_pubsub_subscription.dlq[each.key].name}` of the `${var.name}` stack. Inspect the count with `errtraq queue replay-dlq --stack <file> --queue ${each.key}` and move them back with `--execute` once the cause is fixed."
  }
}
locals {
  queues = {
    for key, topic in google_pubsub_topic.queue : key => {
      topic = "projects/${topic.project}/topics/${topic.name}"
      # Reserved, not created: the platform module creates the push subscription under this name.
      subscription     = "projects/${topic.project}/subscriptions/${topic.name}"
      dlq_topic        = contains(keys(local.queues_with_dlq), key) ? "projects/${google_pubsub_topic.dlq[key].project}/topics/${google_pubsub_topic.dlq[key].name}" : ""
      dlq_subscription = contains(keys(local.queues_with_dlq), key) ? "projects/${google_pubsub_subscription.dlq[key].project}/subscriptions/${google_pubsub_subscription.dlq[key].name}" : ""
    }
  }
  policies = {
    # Publishing is bound on the physical topic. A push consumer needs no binding of its own: the
    # push service account holds run.invoker on the function's service instead.
    produce = { for key, queue in local.queues : key => jsonencode([{ role = "roles/pubsub.publisher", resource = queue.topic }]) }
    consume = { for key, queue in local.queues : key => jsonencode([]) }
  }
}
