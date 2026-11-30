data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
locals {
  # One policy per database user, each naming exactly that user (no wildcard in the resource).
  dbuser_arn_prefix = "arn:${data.aws_partition.current.partition}:rds-db:${var.region}:${data.aws_caller_identity.current.account_id}:dbuser:${var.resource_id}/"
  connect_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["rds-db:connect"]
      Resource = ["${local.dbuser_arn_prefix}${var.database_user}"]
    }]
  })
  role_connect_policies = {
    for role, user in var.role_users : "role-${role}" => jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Effect   = "Allow"
        Action   = ["rds-db:connect"]
        Resource = ["${local.dbuser_arn_prefix}${user}"]
      }]
    })
  }
}
