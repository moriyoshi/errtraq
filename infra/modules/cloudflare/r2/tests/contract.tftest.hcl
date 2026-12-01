# Run order matters: all runs share one state, and the production bucket has prevent_destroy, so
# the disposable run goes first.
mock_provider "cloudflare" {}
run "disposable_permits_teardown" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
    protection = "disposable"
  }
  assert {
    condition     = length(cloudflare_r2_bucket.production) == 0 && length(cloudflare_r2_bucket.disposable) == 1 && output.bucket_name == "example-blob"
    error_message = "Disposable protection creates only the unprotected bucket, with the same name and output."
  }
}
run "bucket_and_outputs" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
  }
  assert {
    condition     = length(cloudflare_r2_bucket.production) == 1 && length(cloudflare_r2_bucket.disposable) == 0
    error_message = "Production protection creates exactly the protected bucket."
  }
  assert {
    condition     = cloudflare_r2_bucket.production[0].name == "example-blob" && output.bucket_name == "example-blob" && cloudflare_r2_bucket.production[0].account_id == "0123456789abcdef0123456789abcdef"
    error_message = "The bucket name derives from the stack and belongs to the given account."
  }
}
run "lifecycle_rules" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
  }
  assert {
    condition     = cloudflare_r2_bucket_lifecycle.this.bucket_name == "example-blob" && length(cloudflare_r2_bucket_lifecycle.this.rules) == 14
    error_message = "One abort rule, three prefix rules and ten overflow digit rules apply to the bucket."
  }
  assert {
    condition     = { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abort-incomplete-uploads"].abort_multipart_uploads_transition.condition.max_age == 604800 && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abort-incomplete-uploads"].conditions.prefix == ""
    error_message = "Incomplete multipart uploads are aborted after seven days across the whole bucket."
  }
  assert {
    condition     = join(",", [for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id]) == join(",", sort([for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id]))
    error_message = "Rules are sorted by id, the order the API returns them in; any other order plans a change on every run."
  }
  assert {
    condition     = alltrue([for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.enabled])
    error_message = "Every rule is enabled."
  }
  assert {
    condition     = { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abandoned-envelopes"].conditions.prefix == "envelopes/" && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abandoned-envelopes"].delete_objects_transition.condition.max_age == 14 * 86400 && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["expired-record-claims"].conditions.prefix == "payloads/records/" && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["expired-record-claims"].delete_objects_transition.condition.max_age == 30 * 86400 && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abandoned-artifact-chunks"].conditions.prefix == "artifacts/chunks/" && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abandoned-artifact-chunks"].delete_objects_transition.condition.max_age == 7 * 86400
    error_message = "Envelopes, record claims and artifact chunks expire after the S3 module's retention."
  }
  assert {
    condition     = { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["orphaned-overflow-payloads-0"].conditions.prefix == "payloads/0" && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["orphaned-overflow-payloads-9"].conditions.prefix == "payloads/9" && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["orphaned-overflow-payloads-0"].delete_objects_transition.condition.max_age == 37 * 86400
    error_message = "Orphaned overflow payloads expire after the longest retention plus the margin, one rule per leading project digit."
  }
  assert {
    condition     = !anytrue([for rule in cloudflare_r2_bucket_lifecycle.this.rules : try(startswith(rule.conditions.prefix, "artifacts/") && !startswith(rule.conditions.prefix, "artifacts/chunks/"), false) || startswith(rule.conditions.prefix, "archive-overflow/") || startswith(rule.conditions.prefix, "cron/")])
    error_message = "Live artifacts, archive overflow manifests and cron state are never expired."
  }
}
run "placement_and_retention_pass_through" {
  command = apply
  variables {
    name                          = "example"
    account_id                    = "0123456789abcdef0123456789abcdef"
    location                      = "weur"
    jurisdiction                  = "eu"
    storage_class                 = "InfrequentAccess"
    raw_retention_days            = 3
    max_event_retention_days      = 90
    overflow_orphan_margin_days   = 10
    artifact_chunk_retention_days = 2
    record_claim_retention_days   = 20
  }
  assert {
    condition     = cloudflare_r2_bucket.production[0].location == "weur" && cloudflare_r2_bucket.production[0].jurisdiction == "eu" && cloudflare_r2_bucket.production[0].storage_class == "InfrequentAccess" && cloudflare_r2_bucket_lifecycle.this.jurisdiction == "eu"
    error_message = "Location, jurisdiction and storage class reach the bucket, and the jurisdiction the lifecycle."
  }
  assert {
    condition     = { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["abandoned-envelopes"].delete_objects_transition.condition.max_age == 3 * 86400 && { for rule in cloudflare_r2_bucket_lifecycle.this.rules : rule.id => rule }["orphaned-overflow-payloads-0"].delete_objects_transition.condition.max_age == 100 * 86400
    error_message = "Retention variables reach the rules."
  }
}
run "rejects_invalid_account" {
  command = plan
  variables {
    name       = "example"
    account_id = "not-an-account"
  }
  expect_failures = [var.account_id]
}
run "rejects_invalid_location" {
  command = plan
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
    location   = "mars"
  }
  expect_failures = [var.location]
}
run "rejects_invalid_jurisdiction" {
  command = plan
  variables {
    name         = "example"
    account_id   = "0123456789abcdef0123456789abcdef"
    jurisdiction = "moon"
  }
  expect_failures = [var.jurisdiction]
}
run "rejects_invalid_storage_class" {
  command = plan
  variables {
    name          = "example"
    account_id    = "0123456789abcdef0123456789abcdef"
    storage_class = "Glacier"
  }
  expect_failures = [var.storage_class]
}
run "rejects_short_record_claim_retention" {
  command = plan
  variables {
    name                        = "example"
    account_id                  = "0123456789abcdef0123456789abcdef"
    record_claim_retention_days = 14
  }
  expect_failures = [var.record_claim_retention_days]
}
run "rejects_invalid_protection" {
  command = plan
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
    protection = "maybe"
  }
  expect_failures = [var.protection]
}
