output "policies" {
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary; The same elasticache:Connect grant on the existing cache and its IAM user for each capability; the user's ACL, not IAM, separates reads, writes and deletes."
  value = {
    read   = { primary = local.connect_policy }
    write  = { primary = local.connect_policy }
    delete = { primary = local.connect_policy }
  }
}
