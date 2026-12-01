# Run order matters: all runs share one state, and the production database has prevent_destroy, so
# the disposable run goes first (switching it to production later only destroys an unprotected database).
mock_provider "cloudflare" {}
run "disposable_permits_teardown" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
    protection = "disposable"
  }
  assert {
    condition     = length(cloudflare_d1_database.production) == 0 && length(cloudflare_d1_database.disposable) == 1 && output.database_name == "example-store"
    error_message = "Disposable protection creates only the unprotected database, with the same name and outputs."
  }
  assert {
    condition     = cloudflare_d1_database.disposable[0].read_replication.mode == "disabled"
    error_message = "Read replication is stated (disabled); left unset, provider 5.29 plans a change on every run."
  }
}
run "database_and_outputs" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
  }
  assert {
    condition     = length(cloudflare_d1_database.production) == 1 && length(cloudflare_d1_database.disposable) == 0
    error_message = "Production protection creates exactly the protected database."
  }
  assert {
    condition     = cloudflare_d1_database.production[0].name == "example-store" && output.database_name == "example-store" && cloudflare_d1_database.production[0].account_id == "0123456789abcdef0123456789abcdef"
    error_message = "The database name derives from the stack and purpose and belongs to the given account."
  }
  assert {
    condition     = output.database_id == cloudflare_d1_database.production[0].id
    error_message = "The database identifier output is the provider resource id."
  }
  assert {
    condition     = cloudflare_d1_database.production[0].primary_location_hint == null && cloudflare_d1_database.production[0].jurisdiction == null
    error_message = "Placement is unrestricted unless the operator sets it."
  }
  assert {
    condition     = cloudflare_d1_database.production[0].read_replication.mode == "disabled"
    error_message = "Read replication is stated (disabled); left unset, provider 5.29 plans a change on every run."
  }
}
run "placement_is_passed_through" {
  command = apply
  variables {
    name                  = "example"
    account_id            = "0123456789abcdef0123456789abcdef"
    purpose               = "kv"
    primary_location_hint = "weur"
    jurisdiction          = "eu"
  }
  assert {
    condition     = cloudflare_d1_database.production[0].name == "example-kv" && cloudflare_d1_database.production[0].primary_location_hint == "weur" && cloudflare_d1_database.production[0].jurisdiction == "eu"
    error_message = "Purpose, location hint and jurisdiction reach the resource."
  }
}
run "rejects_invalid_account" {
  command = plan
  variables {
    name       = "example"
    account_id = "not-an-account"
  }
  expect_failures = [var.account_id]
}
run "rejects_invalid_location_hint" {
  command = plan
  variables {
    name                  = "example"
    account_id            = "0123456789abcdef0123456789abcdef"
    primary_location_hint = "mars"
  }
  expect_failures = [var.primary_location_hint]
}
run "rejects_invalid_jurisdiction" {
  command = plan
  variables {
    name         = "example"
    account_id   = "0123456789abcdef0123456789abcdef"
    jurisdiction = "moon"
  }
  expect_failures = [var.jurisdiction]
}
run "rejects_invalid_protection" {
  command = plan
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
    protection = "maybe"
  }
  expect_failures = [var.protection]
}
