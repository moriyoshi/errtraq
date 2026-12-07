# The web UI's shell: index.html with its settings rendered from var.ui_config (UiConfig in
# packages/core/src/ui-settings.ts). Rendered once here and served as it is; no server fills it in.
# This file is identical in aws/lambda-app, google/cloud-run-app and cloudflare/worker-app, and must
# produce the same bytes as renderUiShell in core: a test compares the copies and the output.
locals {
  ui_given = merge({ auth = "token" }, var.ui_config)
  # The built-in sign-in is OIDC against <publicUrl>/signin; the stack's publicUrl may be a variable.
  ui_signin = { issuer = try("${trimsuffix(var.ui_config.signin.publicUrl, "/")}/signin", null), clientId = try(var.ui_config.signin.clientId, null) }
  ui_settings = merge(
    { for key, value in local.ui_given : key => value if !contains(["oidc", "signin"], key) && value != null },
    { for key, value in { oidc = try(var.ui_config.oidc, null) } : key => value if value != null },
    { for key, value in { oidc = local.ui_signin } : key => value if value.issuer != null },
  )
  # connect-src: the scheme and authority of the API base, the issuer and each connectSrc entry.
  ui_origins = distinct(compact([
    for url in concat([try(local.ui_settings.apiBase, ""), try(local.ui_settings.oidc.issuer, "")], try(local.ui_settings.connectSrc, [])) :
    lower(try(regex("(?i)^https?://[^/?#]+", url), ""))
  ]))
  # jsonencode sorts keys and escapes <, >, &, U+2028 and U+2029, so the JSON cannot close the script element.
  ui_shell = var.ui_config == null ? null : replace(replace(local.ui_shell_template, "\"__ERRTRAQ_CONFIG__\"", jsonencode(local.ui_settings)), " __ERRTRAQ_CONNECT_SRC__", join("", [for origin in local.ui_origins : " ${origin}"]))
}

# The template must be the file `errtraq infra generate` verified against the UI build manifest
# (var.ui_shell_template_sha256), with each placeholder exactly once: a build replaced or edited after
# generate stops the plan instead of shipping a shell for other assets. State keeps the shell's hash.
resource "terraform_data" "ui_shell" {
  count = var.ui_config == null ? 0 : 1
  input = base64sha256(local.ui_shell)
  lifecycle {
    precondition {
      condition     = try(base64sha256(local.ui_shell_template) == var.ui_shell_template_sha256, false)
      error_message = "The UI shell template (<build>/ui/site/index.html) is not the one errtraq infra generate verified: run errtraq build and errtraq infra generate again."
    }
    precondition {
      condition     = length(split("\"__ERRTRAQ_CONFIG__\"", local.ui_shell_template)) == 2 && length(split(" __ERRTRAQ_CONNECT_SRC__", local.ui_shell_template)) == 2
      error_message = "The UI shell template must contain each settings placeholder exactly once."
    }
  }
}
