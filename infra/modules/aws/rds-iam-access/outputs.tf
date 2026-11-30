output "policies" {
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary,role-*.primary; The owner database user and the same scoped IAM connect grant for each capability, plus one connect grant per role database user (role-<role>.primary) that names that user alone."
  value = merge(
    {
      read   = { primary = local.connect_policy }
      write  = { primary = local.connect_policy }
      delete = { primary = local.connect_policy }
    },
    { for key, policy in local.role_connect_policies : key => { primary = policy } },
  )
}
