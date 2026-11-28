output "queues" {
  value = {
    for key, queue in cloudflare_queue.main : key => merge(
      { name = queue.queue_name, id = queue.queue_id },
      contains(local.dlq_keys, key) ? { dlq_name = cloudflare_queue.dlq[key].queue_name, dlq_id = cloudflare_queue.dlq[key].queue_id } : {}
    )
  }
  description = "errtraq-type=map(map(string)); errtraq-keys=*.name,*.id,*.dlq_name,*.dlq_id; Queue names and identifiers keyed by queue identifier (dlq_* only when a dead-letter queue exists)"
}
