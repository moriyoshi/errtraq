output "policies" {
  value = {
    read   = { primary = local.document }
    write  = { primary = local.document }
    delete = { primary = local.document }
  }
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary; JSON binding documents ({ role, resource, condition } lists); one instance-scoped roles/memorystore.dbConnectionUser grant per capability"
}
