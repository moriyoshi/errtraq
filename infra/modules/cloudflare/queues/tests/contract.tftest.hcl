mock_provider "cloudflare" {}
variables {
  name       = "example"
  account_id = "0123456789abcdef0123456789abcdef"
}
run "queues_and_consumers" {
  command = apply
  variables {
    consumer_script_name = "example-consumer"
    physical_queues = {
      shared = {}
      ingest = { dlq_enabled = false, batch_size = 50, max_batch_timeout_sec = 0, max_concurrency = 5, max_retries = 9, retry_delay_sec = 30 }
    }
  }
  assert {
    condition     = cloudflare_queue.main["shared"].queue_name == "example-shared" && cloudflare_queue.main["ingest"].queue_name == "example-ingest" && cloudflare_queue.main["shared"].account_id == "0123456789abcdef0123456789abcdef"
    error_message = "One queue per physical key, named after the stack."
  }
  assert {
    condition     = length(cloudflare_queue.dlq) == 1 && cloudflare_queue.dlq["shared"].queue_name == "example-shared-dlq"
    error_message = "Only queues with dlq_enabled get a dead-letter queue."
  }
  assert {
    condition     = cloudflare_queue_consumer.main["shared"].dead_letter_queue == "example-shared-dlq" && cloudflare_queue_consumer.main["ingest"].dead_letter_queue == null
    error_message = "The consumer names its dead-letter queue only when one exists."
  }
  assert {
    condition     = cloudflare_queue_consumer.main["shared"].settings.batch_size == 10 && cloudflare_queue_consumer.main["shared"].settings.max_wait_time_ms == 5000 && cloudflare_queue_consumer.main["shared"].settings.max_retries == 4
    error_message = "Defaults are batch 10, 5 s wait and 4 retries."
  }
  assert {
    condition     = cloudflare_queue_consumer.main["ingest"].settings.batch_size == 50 && cloudflare_queue_consumer.main["ingest"].settings.max_wait_time_ms == 0 && cloudflare_queue_consumer.main["ingest"].settings.max_concurrency == 5 && cloudflare_queue_consumer.main["ingest"].settings.max_retries == 9 && cloudflare_queue_consumer.main["ingest"].settings.retry_delay == 30
    error_message = "Consumer settings reach the resource (wait time in milliseconds)."
  }
  assert {
    condition     = cloudflare_queue_consumer.main["shared"].type == "worker" && cloudflare_queue_consumer.main["shared"].script_name == "example-consumer"
    error_message = "The consumer is a Worker script."
  }
  assert {
    condition     = output.queues["shared"].name == "example-shared" && output.queues["shared"].dlq_name == "example-shared-dlq" && !contains(keys(output.queues["ingest"]), "dlq_name")
    error_message = "Outputs expose names and the dead-letter queue only when present."
  }
}
run "no_consumer_until_a_script_is_given" {
  command = apply
  variables {
    physical_queues = { shared = {} }
  }
  assert {
    condition     = length(cloudflare_queue_consumer.main) == 0 && length(cloudflare_queue.main) == 1
    error_message = "Without consumer_script_name only the queues exist."
  }
}
run "underscores_become_hyphens_and_retention_applies" {
  command = apply
  variables {
    dlq_retention_sec = 1209600
    physical_queues   = { archive_project = {} }
  }
  assert {
    condition     = cloudflare_queue.main["archive_project"].queue_name == "example-archive-project" && cloudflare_queue.dlq["archive_project"].settings.message_retention_period == 1209600
    error_message = "Names use hyphens; the DLQ carries the retention."
  }
}
run "jurisdiction_reaches_every_queue" {
  command = apply
  variables {
    jurisdiction    = "eu"
    physical_queues = { shared = {} }
  }
  assert {
    condition     = cloudflare_queue.main["shared"].jurisdiction == "eu" && cloudflare_queue.dlq["shared"].jurisdiction == "eu"
    error_message = "The jurisdiction applies to the queue and its dead-letter queue."
  }
}
run "rejects_invalid_account" {
  command = plan
  variables {
    account_id      = "nope"
    physical_queues = { shared = {} }
  }
  expect_failures = [var.account_id]
}
run "rejects_out_of_range_settings" {
  command = plan
  variables {
    physical_queues = { shared = { batch_size = 101 } }
  }
  expect_failures = [var.physical_queues]
}
run "rejects_unmappable_queue_key" {
  command = plan
  variables {
    physical_queues = { "Bad-Key" = {} }
  }
  expect_failures = [var.physical_queues]
}
