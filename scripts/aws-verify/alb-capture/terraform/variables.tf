# The temporary capture target of the ALB-b run (.agents-docs/ALB_B_RUN_PLAN.md, section 3 and 4.4). Hand-written
# and run from its own state, never part of the errtraq stack or its generated root. Real values come from the
# shell as TF_VAR_* variables; nothing here has a default that names an account.
variable "region" {
  type        = string
  description = "AWS region of the load balancer."
}
variable "name" {
  type        = string
  description = "The errtraq stack name of the run: the session cookie is errtraq-<name>, shared with the errtraq rules, and the function is <name>-capture."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$", var.name))
    error_message = "name must contain 1-40 letters, digits, or hyphens and start with a letter or digit."
  }
}
variable "listener_arn" {
  type        = string
  description = "ARN of the existing HTTPS listener (the same one the errtraq stack uses)."
  validation {
    condition     = can(regex("^arn:aws(-cn|-us-gov)?:elasticloadbalancing:[a-z0-9-]+:[0-9]{12}:listener/app/[A-Za-z0-9-]{1,32}/[0-9a-f]{16}/[0-9a-f]{16}$", var.listener_arn))
    error_message = "listener_arn must be an Application Load Balancer listener ARN."
  }
}
variable "host" {
  type        = string
  description = "Host the rule matches: the run's host, the same as the errtraq stack's alb.host."
}
variable "priority" {
  type        = number
  description = "Priority of the capture rule: lower than errtraq's alb.priority so it is evaluated first."
  validation {
    condition     = var.priority >= 1 && var.priority <= 50000 && floor(var.priority) == var.priority
    error_message = "priority must be a whole number from 1 to 50000."
  }
}
variable "errtraq_priority" {
  type        = number
  description = "The errtraq stack's alb.priority (its API rule); the capture priority must be lower."
}
variable "cognito" {
  type = object({
    user_pool_arn = string
    client_id     = string
    domain        = string
  })
  description = "The same Cognito settings as the errtraq rules, so one sign-in serves both."
}
variable "expected_signer" {
  type        = string
  default     = ""
  description = "The load balancer ARN (read from the listener, check 5.4). Set as EXPECTED_SIGNER; the function only reports whether the assertion's signer equals it."
}
variable "reserved_concurrent_executions" {
  type        = number
  default     = null
  description = "Reserved concurrency of the capture function; null (the default) leaves it unreserved. Accounts with a low Lambda concurrency limit refuse any reservation (a sandbox whose unreserved minimum is 10 refused 2), so a reservation is opt-in."
  validation {
    condition     = var.reserved_concurrent_executions == null ? true : (var.reserved_concurrent_executions >= 0 && floor(var.reserved_concurrent_executions) == var.reserved_concurrent_executions)
    error_message = "reserved_concurrent_executions must be null or a whole number of 0 or more."
  }
}
