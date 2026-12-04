locals {
  # Queue names allow letters, digits and hyphens: identifier underscores become hyphens.
  queue_names = { for key in keys(var.physical_queues) : key => "${var.name}-${replace(key, "_", "-")}" }
  dlq_keys    = toset([for key, queue in var.physical_queues : key if queue.dlq_enabled])
  consumers   = var.consumer_script_name == null ? {} : var.physical_queues
}
resource "cloudflare_queue" "dlq" {
  for_each     = local.dlq_keys
  account_id   = var.account_id
  queue_name   = "${local.queue_names[each.key]}-dlq"
  jurisdiction = var.jurisdiction
  settings = var.dlq_retention_sec == null ? null : {
    message_retention_period = var.dlq_retention_sec
  }
  # A queue that leaves the map (a switch between shared and per-topic) is still bound to the
  # Workers until they are updated, and Cloudflare refuses to delete a bound queue (11005). This
  # defers its destroy until after the scripts drop the binding (verified on a real account,
  # 2026-12-01). Queue names never repeat across keys, so the replacement-first order is safe.
  lifecycle {
    create_before_destroy = true
  }
}
resource "cloudflare_queue" "main" {
  for_each     = var.physical_queues
  account_id   = var.account_id
  queue_name   = local.queue_names[each.key]
  jurisdiction = var.jurisdiction
  # As for the dead-letter queues: destroy only after the Workers drop the binding.
  lifecycle {
    create_before_destroy = true
  }
}
# Generated stacks leave consumer_script_name unset: the worker-app module attaches the consumers
# beside the script (see the README). Setting it here is an opt-in for hand-written roots.
resource "cloudflare_queue_consumer" "main" {
  for_each          = local.consumers
  account_id        = var.account_id
  queue_id          = cloudflare_queue.main[each.key].queue_id
  type              = "worker"
  script_name       = var.consumer_script_name
  dead_letter_queue = each.value.dlq_enabled ? cloudflare_queue.dlq[each.key].queue_name : null
  settings = {
    batch_size       = each.value.batch_size
    max_wait_time_ms = each.value.max_batch_timeout_sec * 1000
    max_concurrency  = each.value.max_concurrency
    max_retries      = each.value.max_retries
    retry_delay      = each.value.retry_delay_sec
  }
}
# An operator pulls dead-lettered messages through the Queues HTTP API (`errtraq queue replay-dlq`), and only a queue with an
# HTTP pull consumer can be pulled. Nothing pulls on its own. A queue has one consumer and the dead-letter queue has no Worker
# consumer, so this adds no competing reader. A message that is pulled and returned (a dry run counts that way) uses one
# attempt, and the consumer has no dead-letter queue of its own: the 100 retries below are the most Cloudflare allows.
resource "cloudflare_queue_consumer" "dlq_pull" {
  for_each   = var.dlq_pull ? local.dlq_keys : toset([])
  account_id = var.account_id
  queue_id   = cloudflare_queue.dlq[each.key].queue_id
  type       = "http_pull"
  settings = {
    batch_size            = 100
    visibility_timeout_ms = 120000
    max_retries           = 100
  }
}
