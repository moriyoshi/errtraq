# alb-lambda-target

Exposes the API function through an existing Application Load Balancer listener (slice ALB-a of
[ALB_EXPOSURE_DESIGN](../../../../.agents-docs/LTM/alb-exposure.md#historical-sources)). `lambda-app` instantiates it for its `alb` input; it is not used alone.

Created: a Lambda target group (`target_type = "lambda"`, multi-value headers on), the permission for
`elasticloadbalancing.amazonaws.com` to invoke the function on behalf of that target group only, the
function as the group's target and, with `auth`, two listener rules for the host, each with an
`authenticate-cognito` or `authenticate-oidc` action (a session cookie named `errtraq-<stack name>`, the same
in both) at order 1, then a `forward` at order 2: `api_calls` (priority `P`, `host_header` plus `path_pattern`
`/api/0/*`, `on_unauthenticated_request = "deny"`, so an XHR without a session gets a 401 the web UI handles
instead of a cross-origin redirect it cannot read) and `catch_all` (priority `P + 1`, the host only,
`on_unauthenticated_request = "authenticate"`, which redirects page navigations to the identity provider).
Both priorities must be free on the listener. With `forward_only = true` (exclusive with `auth`) one rule `forward`
(the host only, priority `P`) has a `forward` action and no sign-in action: the API signs callers in itself. Never created: the load balancer,
its listener, a certificate, DNS, a VPC or a user pool.

- The listener must use HTTPS: a precondition on the target group refuses anything else (the sign-in actions work on
  HTTPS listeners only), and the rule depends on the group.
- `auth` is null (no rule: forward to the `target_group_arn` output from your own rule), `cognito` (no secret) or
  `oidc`. The OIDC client secret is `oidc_client_secret` (sensitive); it is part of the rule's action, so it is
  stored in Terraform state. This is an owner-approved exception to keeping secrets out of state.
- `load_balancer_arn` is the listener's load balancer, the `signer` of the `x-amzn-oidc-data` assertion.
- (verify) in a real account (slice ALB-b): the headers the ALB sends a Lambda target, `authenticate-*` with a
  `forward` to a Lambda target group, the permission's `source_arn` form, rule priority collisions, how the ALB
  answers an oversized Lambda response, and the session cookie sharding (`<name>-0`, `-1`).

Outputs: `target_group_arn`, `load_balancer_arn`, `api_url` (`https://<host>`). Inputs are validated (listener ARN
shape, host, priority 1 to 49999, exactly one sign-in method, the secret only with `oidc`); the mock-provider tests
and the mutations in `scripts/infra-mutations-alb.json` pin the security-relevant parts.
