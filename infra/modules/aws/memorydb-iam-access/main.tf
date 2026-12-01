data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
locals {
  arn_prefix = "arn:${data.aws_partition.current.partition}:memorydb:${var.region}:${data.aws_caller_identity.current.account_id}"
  # Exactly two ARNs, no wildcard: the cluster and its IAM user (verify the forms).
  connect_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["memorydb:Connect"]
      Resource = ["${local.arn_prefix}:cluster/${var.cluster_name}", "${local.arn_prefix}:user/${var.user_name}"]
    }]
  })
}
