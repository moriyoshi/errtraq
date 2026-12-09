# Sparse string-key indexes; only items participating in an access pattern carry its keys.
locals {
  store_indexes = jsondecode(file("${path.module}/indexes.json"))
  index_arns    = [for name in keys(local.store_indexes) : "${aws_dynamodb_table.this.arn}/index/${name}"]
}
resource "aws_dynamodb_table" "this" {
  # Version the redesigned store name so Terraform cannot silently rewrite the old layout.
  name                        = var.purpose == "store" ? "${var.name}-store-v2" : "${var.name}-kv"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "PK"
  range_key                   = "SK"
  deletion_protection_enabled = var.protection == "production"
  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }
  dynamic "attribute" {
    for_each = var.purpose == "store" ? toset(flatten([for index in values(local.store_indexes) : [index.hash, index.range]])) : toset([])
    content {
      name = attribute.value
      type = "S"
    }
  }
  dynamic "global_secondary_index" {
    for_each = var.purpose == "store" ? local.store_indexes : {}
    content {
      name = global_secondary_index.key
      key_schema {
        attribute_name = global_secondary_index.value.hash
        key_type       = "HASH"
      }
      key_schema {
        attribute_name = global_secondary_index.value.range
        key_type       = "RANGE"
      }
      projection_type = "KEYS_ONLY"
    }
  }
  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
  ttl {
    attribute_name = var.purpose == "store" ? "ttlEpoch" : "expiresAt"
    enabled        = true
  }
  tags = var.tags
}
# Terraform owns only the immutable schema metadata item. One resource in both protection
# modes, so switching modes never replaces it.
resource "aws_dynamodb_table_item" "store_metadata" {
  count      = var.purpose == "store" ? 1 : 0
  table_name = aws_dynamodb_table.this.name
  hash_key   = "PK"
  range_key  = "SK"
  item       = jsonencode({ PK = { S = "META|schema" }, SK = { S = "DATA" }, projectTimeShards = { N = tostring(var.index_shards) } })
  lifecycle { ignore_changes = [item] }
}
# prevent_destroy must be a literal, so production protection is this separate guard: any plan
# that destroys a production store (which would delete the metadata item before the table's
# deletion protection refuses) is rejected. Leaving production is an explicit step:
# `terraform state rm` of this guard (it owns no real object), then apply with `disposable`.
# It depends on the item, so a `-target` destroy of the item or the table includes it too.
resource "terraform_data" "production_guard" {
  count      = var.purpose == "store" && var.protection == "production" ? 1 : 0
  depends_on = [aws_dynamodb_table_item.store_metadata]
  lifecycle { prevent_destroy = true }
}
# Earlier releases kept a production and a disposable item; both move to the one item.
moved {
  from = aws_dynamodb_table_item.store_production_metadata[0]
  to   = aws_dynamodb_table_item.store_disposable_metadata[0]
}
moved {
  from = aws_dynamodb_table_item.store_disposable_metadata
  to   = aws_dynamodb_table_item.store_metadata
}
# Keep the original value in Terraform state across protection-mode changes as well.
resource "terraform_data" "shard_identity" {
  count = var.purpose == "store" ? 1 : 0
  input = var.index_shards
  lifecycle { ignore_changes = [input] }
}
resource "terraform_data" "shard_guard" {
  count = var.purpose == "store" ? 1 : 0
  input = var.index_shards
  lifecycle {
    precondition {
      condition     = terraform_data.shard_identity[0].output == var.index_shards && tonumber(jsondecode(aws_dynamodb_table_item.store_metadata[0].item).projectTimeShards.N) == var.index_shards
      error_message = "index_shards cannot change on an existing table; re-sharding needs a migration."
    }
  }
}
locals {
  table_and_indexes = concat([aws_dynamodb_table.this.arn], var.purpose == "store" ? local.index_arns : [])
  policies = merge({
    read   = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"], Resource = local.table_and_indexes }] }) }
    write  = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"], Resource = [aws_dynamodb_table.this.arn] }] }) }
    delete = { primary = jsonencode({ Version = "2012-10-17", Statement = [merge({ Effect = "Allow", Action = var.purpose == "store" ? ["dynamodb:BatchWriteItem"] : ["dynamodb:DeleteItem"], Resource = [aws_dynamodb_table.this.arn] }, var.purpose == "store" ? { Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["EV|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } } : {})] }) }
    }, var.purpose == "store" ? {
    key-read        = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["KEY|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }] }) }
    project-read    = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PROJECT|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }] }) }
    release-read    = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["DEBUG|*", "BUNDLE|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }] }) }
    metadata-delete = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:DeleteItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["ORGSLUG|*", "PROJECTSLUG|*", "TOKEN|*", "RELEASE|*", "KEY|*", "KEYID|*", "DEBUG|*", "BUNDLE|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }] }) }
    # Everything the cron `bundle-cleanup` job does and nothing else: the project listing (the
    # `entity-list` index, hydrated from `PROJECT|*`), the pending-bundle listing (the `issue-id`
    # index, hydrated from `BUNDLE|*`), the claim, marker and bundle-row transitions (`PutItem` and
    # `DeleteItem` on `BUNDLE|*` and `DEBUG|*` alone) and the ownership-marker reads (`DEBUG|*`).
    # An index `Query` carries no leading-key condition: it is confined to the two index ARNs.
    bundle-cleanup = { primary = jsonencode({ Version = "2012-10-17", Statement = [
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["BUNDLE|*", "DEBUG|*", "PROJECT|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } },
      { Effect = "Allow", Action = ["dynamodb:Query"], Resource = ["${aws_dynamodb_table.this.arn}/index/entity-list", "${aws_dynamodb_table.this.arn}/index/issue-id"] },
      { Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:DeleteItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["BUNDLE|*", "DEBUG|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }
    ] }) }
    # The cron/archive host of project deletion (`ActiveStore.purge`, plus the mark, key revoke and
    # tombstone writes) and nothing else. Reads are `GetItem`/`BatchGetItem`/`Query` on the
    # namespaces a project owns; index queries (no leading-key condition) are confined to the four
    # indexes the purge walks (`entity-list`, `issue-last`, `issue-id`, `erasure-project`); deletes
    # are `BatchWriteItem` under the owned prefixes alone (`IS|`, `ISSUEID|`, `HB|`, `FV|`, `FT|`,
    # `REL|`, `RELEASE|`, `BUNDLE|`, `DEBUG|`, `KEY|`, `KEYID|`, `ARCHIVE|`, `ERASURE|`,
    # `SUBJECTMANIFEST|`); `PutItem` only under `PROJECT|`, `PROJECTSLUG|`, `KEY|` and `KEYID|` (the
    # deletion mark, the tombstone and the key revocation). No `UpdateItem`, no `EV|` (events go
    # through `delete`), no org, KV or token namespace.
    project-purge = { primary = jsonencode({ Version = "2012-10-17", Statement = [
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PROJECT|*", "PROJECTSLUG|*", "IS|*", "ISSUEID|*", "HB|*", "FV|*", "FT|*", "REL|*", "RELEASE|*", "BUNDLE|*", "DEBUG|*", "KEY|*", "KEYID|*", "ARCHIVE|*", "ERASURE|*", "SUBJECTMANIFEST|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } },
      { Effect = "Allow", Action = ["dynamodb:Query"], Resource = [for name in ["entity-list", "issue-last", "issue-id", "erasure-project"] : "${aws_dynamodb_table.this.arn}/index/${name}"] },
      { Effect = "Allow", Action = ["dynamodb:BatchWriteItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["IS|*", "ISSUEID|*", "HB|*", "FV|*", "FT|*", "REL|*", "RELEASE|*", "BUNDLE|*", "DEBUG|*", "KEY|*", "KEYID|*", "ARCHIVE|*", "ERASURE|*", "SUBJECTMANIFEST|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } },
      { Effect = "Allow", Action = ["dynamodb:PutItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PROJECT|*", "PROJECTSLUG|*", "KEY|*", "KEYID|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }
    ] }) }
    kv-delete = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:DeleteItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["KV|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }] }) }
    # What a durable KV `put` (PutItem) and `increment` (UpdateItem; its GetItem is the read grant)
    # issue, on the `KV|*` namespace alone. The store's generic write reaches every item.
    kv-write = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:UpdateItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["KV|*"] }, "Null" = { "dynamodb:LeadingKeys" = "false" } } }] }) }
  } : {})
}
