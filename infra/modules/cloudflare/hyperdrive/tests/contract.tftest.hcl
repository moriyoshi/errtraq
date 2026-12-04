mock_provider "cloudflare" {
  mock_resource "cloudflare_hyperdrive_config" { defaults = { id = "0123456789abcdef0123456789abcdef" } }
}
run "config_and_outputs" {
  command = apply
  variables {
    name            = "example"
    account_id      = "0123456789abcdef0123456789abcdef"
    origin_host     = "db.example.com"
    origin_database = "errtraq"
    origin_user     = "errtraq"
    origin_password = "errtraq-sensitive-canary"
  }
  assert {
    condition     = cloudflare_hyperdrive_config.this.name == "example-store" && cloudflare_hyperdrive_config.this.account_id == "0123456789abcdef0123456789abcdef"
    error_message = "The configuration name derives from the stack and belongs to the given account."
  }
  assert {
    condition     = cloudflare_hyperdrive_config.this.origin.scheme == "mysql" && cloudflare_hyperdrive_config.this.origin.host == "db.example.com" && cloudflare_hyperdrive_config.this.origin.port == 3306 && cloudflare_hyperdrive_config.this.origin.database == "errtraq" && cloudflare_hyperdrive_config.this.origin.user == "errtraq"
    error_message = "The origin is the MySQL server and database given, on the default MySQL port."
  }
  assert {
    condition     = cloudflare_hyperdrive_config.this.origin.password == "errtraq-sensitive-canary"
    error_message = "The origin password comes from the sensitive variable."
  }
  assert {
    condition     = cloudflare_hyperdrive_config.this.caching.disabled == true
    error_message = "Query caching is always disabled: a cache would serve stale reads to a store that compares and sets on what it reads."
  }
  assert {
    condition     = cloudflare_hyperdrive_config.this.origin_connection_limit == null
    error_message = "The connection limit is left to Cloudflare unless set."
  }
  assert {
    condition     = output.hyperdrive_id == cloudflare_hyperdrive_config.this.id
    error_message = "The identifier output is the provider resource id."
  }
}
run "origin_port_and_connection_limit_are_passed_through" {
  command = apply
  variables {
    name                    = "example"
    account_id              = "0123456789abcdef0123456789abcdef"
    origin_host             = "203.0.113.7"
    origin_port             = 3307
    origin_database         = "errtraq"
    origin_user             = "errtraq"
    origin_password         = "x"
    origin_connection_limit = 20
  }
  assert {
    condition     = cloudflare_hyperdrive_config.this.origin.port == 3307 && cloudflare_hyperdrive_config.this.origin_connection_limit == 20
    error_message = "The port and the connection limit reach the resource."
  }
}
run "password_is_not_an_output" {
  command = apply
  variables {
    name            = "example"
    account_id      = "0123456789abcdef0123456789abcdef"
    origin_host     = "db.example.com"
    origin_database = "errtraq"
    origin_user     = "errtraq"
    origin_password = "errtraq-sensitive-canary"
  }
  assert {
    condition     = !strcontains(jsonencode(nonsensitive(output.hyperdrive_id)), "errtraq-sensitive-canary")
    error_message = "No output carries the origin password."
  }
}
run "rejects_invalid_account" {
  command = plan
  variables {
    name            = "example"
    account_id      = "nope"
    origin_host     = "db.example.com"
    origin_database = "errtraq"
    origin_user     = "errtraq"
    origin_password = "x"
  }
  expect_failures = [var.account_id]
}
run "rejects_invalid_origin" {
  command = plan
  variables {
    name            = "example"
    account_id      = "0123456789abcdef0123456789abcdef"
    origin_host     = "db..example.com"
    origin_port     = 70000
    origin_database = ""
    origin_user     = ""
    origin_password = ""
  }
  expect_failures = [var.origin_host, var.origin_port, var.origin_database, var.origin_user, var.origin_password]
}
run "rejects_connection_limit_below_the_floor" {
  command = plan
  variables {
    name                    = "example"
    account_id              = "0123456789abcdef0123456789abcdef"
    origin_host             = "db.example.com"
    origin_database         = "errtraq"
    origin_user             = "errtraq"
    origin_password         = "x"
    origin_connection_limit = 4
  }
  expect_failures = [var.origin_connection_limit]
}
