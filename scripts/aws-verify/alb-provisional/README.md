# Provisional ALB scaffold for the ALB-b run

A hand-written Terraform root that gives the ALB-b real-account run ([ALB_B_RUN_PLAN](../../../.agents-docs/LTM/alb-exposure.md#historical-sources)) its own
disposable Application Load Balancer, HTTPS listener, certificate and Cognito user pool, so the run needs no existing
load balancer and cannot touch anyone's listener. It is a test scaffold, not product: Errtraq itself still creates no
load balancer and no VPC. The owner applies it first and destroys it last, from its own state.

## What it creates

| Resource | Notes |
| --- | --- |
| `aws_lb.main` | internet-facing, two subnets of different availability zones, deletion protection off |
| `aws_security_group.alb` plus rules | 443 in from `operator_cidrs` only (no default, `/0` and prefixes shorter than `/8` refused); all egress, because the load balancer calls the identity provider and Lambda |
| `aws_lb_listener.https` | port 443, TLS 1.3/1.2 policy, **default action a fixed 404**, so only the run's rules (Errtraq's and the capture rule) serve anything |
| certificate | mode 1 (default): `tls_private_key`, `tls_self_signed_cert` for the load balancer's DNS name, imported with `aws_acm_certificate`. Mode 2 (`route53_zone_id` and `route53_host`): a DNS-validated ACM certificate for the host, the validation records and an alias record |
| `aws_cognito_user_pool.main` | admin-created users only (no self sign-up), MFA off |
| `aws_cognito_user_pool_domain.main` | hosted-UI domain `<cognito_domain_prefix>.auth.<region>.amazoncognito.com` |
| app client 1 (`alb`) | **with a secret** (the ALB refuses `authenticate-cognito` for a client without one: "InvalidLoadBalancerAction: The user pool client must have a client secret"), authorization code, scope `openid`, callback `https://<run host>/oauth2/idpresponse`; for `authenticate-cognito` |
| app client 2 (`oidc`) | with a secret, same flow and callback; for the `alb-oidc` variant (Cognito as a generic OIDC provider) |

Every resource carries the tags `app = errtraq-alb-provisional`, `albb-run = <run_tag>` (use the run's `$ALB_STACK`) and
`temporary = true`. The tag lets the leftover inventory (plan section 8) find all three roots by one tag.

Network: the account's default VPC and its default subnets, one per availability zone, the first two zones. Pass
`vpc_id` and `subnet_ids` (public subnets) to use others.

## The certificate and the dependency cycle

The run host is the load balancer's own DNS name (mode 1), which is known once the load balancer exists. The order is
load balancer, then the self-signed certificate (`dns_names` is the load balancer's DNS name), then the imported ACM
certificate, then the listener. The Cognito callback URLs use the same name and depend only on the load balancer, so
nothing depends on the listener and there is no cycle. In mode 2 the host is `route53_host` and the certificate does
not depend on the load balancer at all; the alias record points at it.

**The private key of the self-signed certificate is in Terraform state** (and in a saved plan file), as are both app
clients' secrets. All are disposable: the key serves only this load balancer for the run, the clients are deleted with the
root. Keep state and plan files at mode 0600 (`umask 077`) and delete them after the destroy.

A self-signed certificate means browsers show a warning (accept it for the run host) and `curl` needs `-k`. The
function URLs (ingest, the JWT clients of check 5.6) are unaffected. Use mode 2 if a trusted certificate matters.

Cognito's redirect needs only the **browser** to reach the load balancer: the hosted UI sends the browser back to
`/oauth2/idpresponse`, and the load balancer then calls Cognito's token endpoint outbound. Cognito never connects in,
so a single operator `/32` suffices.

## Test user

No password goes into state or a variable. After the apply, create the user with the CLI (profile and region as for
the run; choose the password at the prompt, never on a history line):

```sh
POOL_ID=$(terraform output -raw cognito_user_pool_id)
aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --username errtraq-test --message-action SUPPRESS
read -rs PW  # then type a password of 12+ characters with upper, lower and a digit
aws cognito-idp admin-set-user-password --user-pool-id "$POOL_ID" --username errtraq-test --password "$PW" --permanent
unset PW
```

## Apply and destroy order

Applied first, destroyed last (plan sections 4 and 8): scaffold apply, then the Errtraq root, then the capture root;
destroy in the reverse order, scaffold last.

```sh
umask 077
cp -R scripts/aws-verify/alb-provisional "$RUN_DIR/scaffold" && cd "$RUN_DIR/scaffold"   # own state, away from the repository
export AWS_PROFILE=...   # the run's profile (the operator's shell only)
terraform init
terraform plan -out=tfplan \
  -var region="$AWS_REGION" -var name=albb-xxxx -var run_tag="$ALB_STACK" \
  -var 'operator_cidrs=["192.0.2.10/32"]' -var cognito_domain_prefix=albb-xxxx-auth   # your own /32 and names
terraform apply tfplan
```

Review the plan with the owner (approval point A0). It must create only the resources in the table above and read the
VPC and subnets by data source.

The run values for the later roots, written by the operator (never committed; `run.env` is in `.gitignore`):

```sh
umask 077
terraform output -json run_env | jq -r 'to_entries[] | "export \(.key)=\(.value|@sh)"' > run.env
. ./run.env
export TF_VAR_alb_oidc_client_secret="$(terraform output -raw oidc_client_secret)"   # OIDC variant only; in the shell, never in run.env
```

Destroy, as the last step of the run, after the capture and Errtraq roots are gone: `terraform plan -destroy -out=tfplan`
with the same `-var` values, owner review, `terraform apply tfplan`. Delete the state, the plan files and `run.env`
afterwards (owner's decision on secure deletion). The Cognito test user goes with the pool.

## Cost

Checked 2026-12-01 on the AWS pages (the rates appear in their worked examples labeled US East (N. Virginia); confirm
against the pricing calculator at run time for the region used):

- Application Load Balancer: USD 0.0225 per ALB-hour (partial hours billed as full hours) and USD 0.008 per LCU-hour
  (https://aws.amazon.com/elasticloadbalancing/pricing/). One LCU is the highest of 25 new connections per second,
  3,000 active connections per minute, 1 GB per hour processed (0.4 GB per hour for Lambda targets) and 1,000 rule
  evaluations per second. A few hours at test traffic is therefore about the hourly charge plus the minimum LCU, a
  few tens of cents in all; the 1 MB size probes (check 5.8) add processed bytes at 0.4 GB per LCU-hour, still cents.
  The load balancer bills until destroyed: it is the one resource here that costs while idle.
- Cognito user pools: Lite and Essentials include a free tier of 10,000 monthly active users per account, so one test
  user costs nothing (https://aws.amazon.com/cognito/pricing/). The OIDC variant signs in the same user through
  the same pool (app client 2), so it adds no user either; check the monthly-active-user line on the bill anyway.
- ACM (import, or a public certificate in mode 2): not read; check at run time. Mode 2 adds Route53 records only.
- Route53 queries and records in mode 2, the default VPC (no NAT, no extra addresses) and the security group: no
  meaningful charge, check at run time.
- The public IPv4 addresses of the load balancer (two availability zones) are billed per address-hour under the
  public IPv4 pricing: check at run time (https://aws.amazon.com/vpc/pricing/), it is of the order of cents per hour.

A budget alert is not a spending cap. Set the owner's stop time and destroy promptly.

## Offline checks

`terraform init -backend=false`, `terraform validate` and `terraform fmt -check` in a temporary copy (no credentials,
no plan against a real provider). They were run when this scaffold was written; nothing has been applied.
