provider "aws" {
  region = var.region
  default_tags {
    tags = {
      app        = "errtraq-alb-provisional"
      "albb-run" = var.run_tag
      temporary  = "true"
    }
  }
}

locals {
  use_dns         = var.route53_zone_id != null
  vpc_id          = coalesce(var.vpc_id, one(data.aws_vpc.default[*].id))
  candidate_ids   = length(var.subnet_ids) > 0 ? var.subnet_ids : try(data.aws_subnets.default[0].ids, [])
  az_first_subnet = { for az in distinct([for s in data.aws_subnet.candidate : s.availability_zone]) : az => sort([for s in data.aws_subnet.candidate : s.id if s.availability_zone == az])[0] }
  # One subnet per availability zone, two zones.
  lb_subnet_ids = slice(values(local.az_first_subnet), 0, min(2, length(local.az_first_subnet)))
  # The run host: the ALB's own DNS name unless a Route53 host is given. The certificate and the Cognito callback
  # use it; the ALB's DNS name is known as soon as the load balancer exists, which does not depend on the listener.
  run_host         = local.use_dns ? var.route53_host : aws_lb.main.dns_name
  certificate_arn  = one(concat(aws_acm_certificate.imported[*].arn, aws_acm_certificate_validation.dns[*].certificate_arn))
  cognito_host     = "${var.cognito_domain_prefix}.auth.${var.region}.amazoncognito.com"
  callback_url     = "https://${local.run_host}/oauth2/idpresponse"
  load_balancer_nm = "${var.name}-alb"
}

# ---- Network: the default VPC and its default subnets unless the operator passes others ----
data "aws_vpc" "default" {
  count   = var.vpc_id == null ? 1 : 0
  default = true
}

data "aws_subnets" "default" {
  count = length(var.subnet_ids) == 0 ? 1 : 0
  filter {
    name   = "vpc-id"
    values = [local.vpc_id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

data "aws_subnet" "candidate" {
  for_each = toset(local.candidate_ids)
  id       = each.value
}

# ---- Security group: 443 from the operator's CIDRs only ----
resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "errtraq ALB-b run: HTTPS from the operator only"
  vpc_id      = local.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  for_each          = toset(var.operator_cidrs)
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from the operator"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}

# The load balancer calls the identity provider's token endpoint and invokes Lambda: it needs outbound access.
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.alb.id
  description       = "Outbound for the identity provider and Lambda"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---- The load balancer: internet-facing, two subnets of different availability zones ----
resource "aws_lb" "main" {
  name                       = local.load_balancer_nm
  load_balancer_type         = "application"
  internal                   = false
  security_groups            = [aws_security_group.alb.id]
  subnets                    = local.lb_subnet_ids
  enable_deletion_protection = false

  lifecycle {
    precondition {
      condition     = var.vpc_id == null || length(var.subnet_ids) > 0
      error_message = "subnet_ids is required when vpc_id is set."
    }
    precondition {
      condition     = length(local.lb_subnet_ids) == 2
      error_message = "The load balancer needs subnets in two different availability zones."
    }
    precondition {
      condition     = alltrue([for s in data.aws_subnet.candidate : s.vpc_id == local.vpc_id])
      error_message = "Every subnet must belong to the chosen VPC."
    }
    precondition {
      condition     = (var.route53_zone_id == null) == (var.route53_host == null)
      error_message = "route53_zone_id and route53_host go together."
    }
  }
}

# ---- Certificate, mode 1 (default): self-signed for the load balancer's DNS name, imported into ACM ----
# The private key is in Terraform state (and the plan file). The key is disposable and used only by this load
# balancer for the run; protect the state like a secret and delete it with the run.
resource "tls_private_key" "self" {
  count     = local.use_dns ? 0 : 1
  algorithm = "RSA"
  rsa_bits  = 2048
}

resource "tls_self_signed_cert" "self" {
  count                 = local.use_dns ? 0 : 1
  private_key_pem       = tls_private_key.self[0].private_key_pem
  dns_names             = [aws_lb.main.dns_name]
  validity_period_hours = var.certificate_validity_hours
  allowed_uses          = ["digital_signature", "key_encipherment", "server_auth"]
  subject {
    common_name = "errtraq-alb-b-run"
  }
}

resource "aws_acm_certificate" "imported" {
  count            = local.use_dns ? 0 : 1
  private_key      = tls_private_key.self[0].private_key_pem
  certificate_body = tls_self_signed_cert.self[0].cert_pem
  lifecycle {
    create_before_destroy = true
  }
}

# ---- Certificate, mode 2 (optional): DNS-validated ACM certificate for var.route53_host ----
resource "aws_acm_certificate" "dns" {
  count             = local.use_dns ? 1 : 0
  domain_name       = var.route53_host
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  for_each = local.use_dns ? {
    for o in aws_acm_certificate.dns[0].domain_validation_options : o.domain_name => o
  } : {}
  zone_id         = var.route53_zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 60
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "dns" {
  count                   = local.use_dns ? 1 : 0
  certificate_arn         = aws_acm_certificate.dns[0].arn
  validation_record_fqdns = [for r in aws_route53_record.validation : r.fqdn]
}

resource "aws_route53_record" "host" {
  count   = local.use_dns ? 1 : 0
  zone_id = var.route53_zone_id
  name    = var.route53_host
  type    = "A"
  alias {
    name                   = aws_lb.main.dns_name
    zone_id                = aws_lb.main.zone_id
    evaluate_target_health = false
  }
}

# ---- The listener: HTTPS, default action a fixed 404 so only the run's rules serve anything ----
# Created after the certificate, which is issued for the load balancer that already exists (no cycle:
# load balancer -> certificate -> listener).
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.certificate_arn

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "not found"
      status_code  = "404"
    }
  }
}

# ---- Cognito: no self sign-up, hosted UI, two app clients ----
# The test user is created by the operator with the CLI after the apply (README), so no password is in state.
resource "aws_cognito_user_pool" "main" {
  name                = "${var.name}-pool"
  mfa_configuration   = "OFF"
  deletion_protection = "INACTIVE"
  admin_create_user_config {
    allow_admin_create_user_only = true
  }
  password_policy {
    minimum_length    = 12
    require_lowercase = true
    require_uppercase = true
    require_numbers   = true
    require_symbols   = false
  }
}

resource "aws_cognito_user_pool_domain" "main" {
  domain       = var.cognito_domain_prefix
  user_pool_id = aws_cognito_user_pool.main.id
}

# App client 1: authenticate-cognito. The load balancer refuses a client without a secret
# ("InvalidLoadBalancerAction: The user pool client must have a client secret"), so it has one (in state; disposable).
resource "aws_cognito_user_pool_client" "alb" {
  name                                 = "${var.name}-alb"
  user_pool_id                         = aws_cognito_user_pool.main.id
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid"]
  callback_urls                        = [local.callback_url]
  supported_identity_providers         = ["COGNITO"]
}

# App client 2: the alb-oidc variant (Cognito as a generic OIDC provider). The secret is in state; disposable.
resource "aws_cognito_user_pool_client" "oidc" {
  name                                 = "${var.name}-oidc"
  user_pool_id                         = aws_cognito_user_pool.main.id
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid"]
  callback_urls                        = [local.callback_url]
  supported_identity_providers         = ["COGNITO"]
}
