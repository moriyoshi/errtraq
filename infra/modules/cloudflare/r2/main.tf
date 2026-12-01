locals {
  # R2 bucket names are 3-63 lowercase letters, digits and hyphens, unique within the account.
  bucket_name = "${var.name}-blob"
  day         = 86400
}
# prevent_destroy must be a literal, so production and disposable are separate resources and
# exactly one exists. Switching protection mode therefore replaces the bucket: change it only on
# an empty bucket. R2 refuses to delete a bucket that still holds objects either way.
resource "cloudflare_r2_bucket" "production" {
  count         = var.protection == "production" ? 1 : 0
  account_id    = var.account_id
  name          = local.bucket_name
  location      = var.location
  jurisdiction  = var.jurisdiction
  storage_class = var.storage_class
  lifecycle {
    prevent_destroy = true
  }
}
resource "cloudflare_r2_bucket" "disposable" {
  count         = var.protection == "disposable" ? 1 : 0
  account_id    = var.account_id
  name          = local.bucket_name
  location      = var.location
  jurisdiction  = var.jurisdiction
  storage_class = var.storage_class
}
locals {
  bucket_resource = var.protection == "production" ? cloudflare_r2_bucket.production[0] : cloudflare_r2_bucket.disposable[0]
  # Same retention meaning as infra/modules/aws/s3. Versioning does not exist on R2, so expiry
  # deletes the only copy; erasure removes objects directly and lifecycle never replaces it.
  # Live artifacts (artifacts/<orgId>/...) and archive-overflow/ and cron/ are never expired.
  expiring = concat(
    [
      { id = "abandoned-envelopes", prefix = "envelopes/", days = var.raw_retention_days },
      { id = "expired-record-claims", prefix = "payloads/records/", days = var.record_claim_retention_days },
      { id = "abandoned-artifact-chunks", prefix = "artifacts/chunks/", days = var.artifact_chunk_retention_days },
    ],
    # Orphaned overflow event payloads (payloads/<projectId>/...). Project IDs are decimal digits,
    # so one rule per leading digit covers every project and leaves payloads/records/ to the rule
    # above (a lifecycle prefix cannot exclude a sub-prefix).
    [for digit in range(10) : {
      id     = "orphaned-overflow-payloads-${digit}"
      prefix = "payloads/${digit}"
      days   = var.max_event_retention_days + var.overflow_orphan_margin_days
    }],
  )
}
locals {
  lifecycle_rules = merge(
    {
      "abort-incomplete-uploads" = {
        id         = "abort-incomplete-uploads"
        enabled    = true
        conditions = { prefix = "" }
        abort_multipart_uploads_transition = {
          condition = { type = "Age", max_age = 7 * local.day }
        }
      }
    },
    { for rule in local.expiring : rule.id => {
      id         = rule.id
      enabled    = true
      conditions = { prefix = rule.prefix }
      delete_objects_transition = {
        condition = { type = "Age", max_age = rule.days * local.day }
      }
    } },
  )
}
resource "cloudflare_r2_bucket_lifecycle" "this" {
  account_id   = var.account_id
  bucket_name  = local.bucket_resource.name
  jurisdiction = var.jurisdiction
  # The API returns the rules sorted by id and the provider compares the list in order, so any
  # other order plans a change on every run (verified on a real account, 2026-12-01).
  rules = [for id in sort(keys(local.lifecycle_rules)) : local.lifecycle_rules[id]]
}
