variable "name" {
  type        = string
  description = "Stack name used as the queue name prefix."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "account_id" {
  type        = string
  description = "Cloudflare account identifier (32 hexadecimal characters) that owns the queues."
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account identifier."
  }
}
variable "jurisdiction" {
  type        = string
  description = "Jurisdiction (eu, fedramp) in which queues are created. Null means unrestricted."
  default     = null
  validation {
    condition     = var.jurisdiction == null || contains(["eu", "fedramp"], coalesce(var.jurisdiction, "none"))
    error_message = "jurisdiction must be null, eu or fedramp."
  }
}
variable "consumer_script_name" {
  type        = string
  description = "Name of the Worker script that consumes every queue. Null creates the queues without consumers (the platform attaches the script later)."
  default     = null
  validation {
    condition     = var.consumer_script_name == null || can(regex("^[a-z0-9][a-z0-9_-]{0,62}$", coalesce(var.consumer_script_name, "x")))
    error_message = "consumer_script_name must be null or a Worker script name."
  }
}
variable "dlq_retention_sec" {
  type        = number
  description = "Message retention of dead-letter queues in seconds (60 to 1209600; above 86400 needs a paid plan). Null keeps the Cloudflare default."
  default     = null
  validation {
    condition     = var.dlq_retention_sec == null || (coalesce(var.dlq_retention_sec, 60) >= 60 && coalesce(var.dlq_retention_sec, 60) <= 1209600 && floor(coalesce(var.dlq_retention_sec, 60)) == coalesce(var.dlq_retention_sec, 60))
    error_message = "dlq_retention_sec must be null or an integer from 60 to 1209600."
  }
}
variable "dlq_pull" {
  type        = bool
  description = "Attach an HTTP pull consumer to every dead-letter queue so `errtraq queue replay-dlq` can read it through the Queues API. It reads nothing by itself."
  default     = true
}
variable "physical_queues" {
  type = map(object({
    batch_size            = optional(number, 10)
    max_batch_timeout_sec = optional(number, 5)
    max_concurrency       = optional(number)
    max_retries           = optional(number, 4)
    retry_delay_sec       = optional(number)
    dlq_enabled           = optional(bool, true)
  }))
  description = "Physical queue and consumer settings keyed by queue identifier. max_retries counts redeliveries, so a message is delivered at most max_retries + 1 times."
  validation {
    condition = length(var.physical_queues) > 0 && alltrue([for key, queue in var.physical_queues :
      can(regex("^[a-z][a-z0-9_]{0,19}$", key)) &&
      length(var.name) + length(key) + 5 <= 63 &&
      queue.batch_size >= 1 && queue.batch_size <= 100 && floor(queue.batch_size) == queue.batch_size &&
      queue.max_batch_timeout_sec >= 0 && queue.max_batch_timeout_sec <= 60 && floor(queue.max_batch_timeout_sec) == queue.max_batch_timeout_sec &&
      (queue.max_concurrency == null || (coalesce(queue.max_concurrency, 1) >= 1 && coalesce(queue.max_concurrency, 1) <= 250 && floor(coalesce(queue.max_concurrency, 1)) == coalesce(queue.max_concurrency, 1))) &&
      queue.max_retries >= 0 && queue.max_retries <= 100 && floor(queue.max_retries) == queue.max_retries &&
      (queue.retry_delay_sec == null || (coalesce(queue.retry_delay_sec, 0) >= 0 && coalesce(queue.retry_delay_sec, 0) <= 86400 && floor(coalesce(queue.retry_delay_sec, 0)) == coalesce(queue.retry_delay_sec, 0)))
    ])
    error_message = "Queues need lowercase identifier keys (at most 20 characters, and name + key + dlq suffix within 63 characters), a batch size of 1-100, a batch timeout of 0-60 s, concurrency of 1-250, 0-100 retries and a retry delay of 0-86400 s."
  }
}
