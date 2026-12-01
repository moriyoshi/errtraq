# The provisional ALB scaffold of the ALB-b run (.agents-docs/ALB_B_RUN_PLAN.md, section 1.2 and 4). Hand-written,
# applied first and destroyed last by the owner, from its own state. Nothing here has a default that names an
# account, a domain or an address.
variable "region" {
  type        = string
  description = "AWS region of the run."
}

variable "name" {
  type        = string
  description = "Name prefix of the scaffold's resources (the load balancer is named <name>-alb)."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,19}$", var.name)) && !endswith(var.name, "-")
    error_message = "name must be 1-20 lower-case letters, digits or hyphens, start with a letter and not end with a hyphen."
  }
}

variable "run_tag" {
  type        = string
  description = "Value of the tag albb-run on every resource, the same as the run's $ALB_STACK, so the leftover inventory finds all three roots by one tag."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$", var.run_tag))
    error_message = "run_tag must be 1-63 letters, digits, dots, underscores or hyphens, starting with a letter or digit."
  }
}

variable "operator_cidrs" {
  type        = list(string)
  description = "IPv4 CIDRs allowed to reach the load balancer on 443, normally the operator's own /32. There is no default and /0 is refused. The browser is the only client that must reach the load balancer (Cognito's hosted UI redirects the browser back to it); Cognito itself does not connect in."
  validation {
    condition     = length(var.operator_cidrs) > 0 && alltrue([for c in var.operator_cidrs : can(cidrnetmask(c))])
    error_message = "operator_cidrs needs at least one valid IPv4 CIDR."
  }
  validation {
    condition     = alltrue([for c in var.operator_cidrs : can(cidrnetmask(c)) && tonumber(split("/", c)[1]) >= 8])
    error_message = "A prefix shorter than /8 is refused: the load balancer must not be open to the world."
  }
}

variable "vpc_id" {
  type        = string
  default     = null
  description = "VPC of the load balancer. Null uses the account's default VPC and its default subnets. When set, subnet_ids is required."
}

variable "subnet_ids" {
  type        = list(string)
  default     = []
  description = "Public subnets for the load balancer. Empty uses the default VPC's default subnets. Two subnets of different availability zones are picked (one per zone, the first by id)."
}

variable "route53_zone_id" {
  type        = string
  default     = null
  description = "Optional. With route53_host, issue a DNS-validated ACM certificate for the host in this hosted zone, create the validation and alias records, and use the host as the run host. Null (the default) uses a self-signed certificate for the load balancer's own DNS name."
}

variable "route53_host" {
  type        = string
  default     = null
  description = "Optional. The run host name under the zone of route53_zone_id (lower case, no wildcard)."
}

variable "cognito_domain_prefix" {
  type        = string
  description = "Prefix of the hosted-UI domain (<prefix>.auth.<region>.amazoncognito.com). Must be unique in the region."
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$", var.cognito_domain_prefix)) && !can(regex("aws|amazon|cognito", var.cognito_domain_prefix))
    error_message = "The prefix is 1-50 lower-case letters, digits or hyphens and must not contain aws, amazon or cognito."
  }
}

variable "certificate_validity_hours" {
  type        = number
  default     = 168
  description = "Validity of the self-signed certificate (self-signed mode only)."
}
