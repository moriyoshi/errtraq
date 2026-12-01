variable "name" {
  type        = string
  description = "Stack name used as the resource name prefix."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$", var.name))
    error_message = "name must contain 1-40 letters, digits, or hyphens and start with a letter or digit."
  }
}
variable "tags" {
  type        = map(string)
  description = "Tags applied to supported resources."
  validation {
    condition     = alltrue([for key in keys(var.tags) : length(key) > 0 && length(key) <= 128 && !startswith(lower(key), "aws:")])
    error_message = "Tag keys must be nonempty, at most 128 characters, and not start with aws:."
  }
}
variable "listener_arn" {
  type        = string
  description = "ARN of an existing HTTPS listener of an Application Load Balancer. Never created here; authenticate-cognito and authenticate-oidc work on HTTPS listeners only."
  validation {
    condition     = can(regex("^arn:aws(-cn|-us-gov)?:elasticloadbalancing:[a-z0-9-]+:[0-9]{12}:listener/app/[A-Za-z0-9-]{1,32}/[0-9a-f]{16}/[0-9a-f]{16}$", var.listener_arn))
    error_message = "listener_arn must be an Application Load Balancer listener ARN."
  }
}
variable "host" {
  type        = string
  description = "Host name the listener rule matches (host-header condition) and the API is reached at. The operator creates the DNS record and the certificate."
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$", var.host)) && length(var.host) <= 128
    error_message = "host must be a lower-case DNS host name of at most 128 characters (no wildcard, no port)."
  }
}
variable "priority" {
  type        = number
  description = "Priority of the API rule (/api/0/* with deny); the catch-all rule that signs the user in takes priority + 1. Both must be free on the listener. With forward_only the one forward-only rule takes this priority (priority + 1 is not used)."
  validation {
    condition     = var.priority >= 1 && var.priority <= 49999 && floor(var.priority) == var.priority
    error_message = "priority must be a whole number from 1 to 49999 (the rule after it takes priority + 1, and the listener allows 1 to 50000)."
  }
}
variable "function_name" {
  type        = string
  description = "Name of the API function (the unqualified reference the function URL also uses); the invoke permission is granted on it."
  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]{1,64}$", var.function_name))
    error_message = "function_name must be a Lambda function name."
  }
}
variable "function_arn" {
  type        = string
  description = "ARN of the API function, registered as the target group's target."
  validation {
    condition     = can(regex("^arn:aws(-cn|-us-gov)?:lambda:[a-z0-9-]+:[0-9]{12}:function:[a-zA-Z0-9_-]{1,64}$", var.function_arn))
    error_message = "function_arn must be an unqualified Lambda function ARN."
  }
}
variable "auth" {
  type = object({
    cognito = optional(object({
      user_pool_arn = string
      client_id     = string
      domain        = string
    }))
    oidc = optional(object({
      issuer                 = string
      authorization_endpoint = string
      token_endpoint         = string
      user_info_endpoint     = string
      client_id              = string
      scope                  = optional(string, "openid")
    }))
  })
  description = "Sign-in at the load balancer: exactly one of cognito (authenticate-cognito, no secret) or oidc (authenticate-oidc; the client secret is oidc_client_secret). Null creates no listener rule: the operator's own rule forwards to the target group output."
  default     = null
  validation {
    condition     = var.auth == null ? true : (var.auth.cognito != null) != (var.auth.oidc != null)
    error_message = "auth needs exactly one of cognito or oidc."
  }
  validation {
    condition     = var.auth == null || var.auth.cognito == null ? true : can(regex("^arn:aws(-cn|-us-gov)?:cognito-idp:[a-z0-9-]+:[0-9]{12}:userpool/[A-Za-z0-9_-]+$", var.auth.cognito.user_pool_arn)) && length(var.auth.cognito.client_id) > 0 && length(var.auth.cognito.domain) > 0
    error_message = "auth.cognito needs a Cognito user pool ARN, a client id and a domain."
  }
  validation {
    condition     = var.auth == null || var.auth.oidc == null ? true : alltrue([for url in [var.auth.oidc.issuer, var.auth.oidc.authorization_endpoint, var.auth.oidc.token_endpoint, var.auth.oidc.user_info_endpoint] : can(regex("^https://[^/?#@]+(/[^?#]*)?$", url))]) && length(var.auth.oidc.client_id) > 0
    error_message = "auth.oidc needs https issuer, authorization, token and user info endpoints and a client id."
  }
}
variable "forward_only" {
  type        = bool
  description = "Create one listener rule for the host (priority) that only forwards: no sign-in action at the load balancer, the API authenticates callers itself. Exclusive with auth."
  default     = false
  validation {
    condition     = !var.forward_only || var.auth == null
    error_message = "forward_only and auth are exclusive: a forward-only rule has no sign-in action."
  }
}
variable "oidc_client_secret" {
  type        = string
  description = "Client secret of the OIDC provider, required exactly with auth.oidc. It is part of the listener rule's authenticate-oidc action, so it is stored in Terraform state (an explicit exception to keeping secrets out of state); protect the state backend accordingly, or use no auth and create the rule yourself."
  default     = null
  sensitive   = true
  validation {
    condition     = (var.auth != null && try(var.auth.oidc, null) != null) == (var.oidc_client_secret != null)
    error_message = "oidc_client_secret is required with auth.oidc and invalid without it."
  }
}
