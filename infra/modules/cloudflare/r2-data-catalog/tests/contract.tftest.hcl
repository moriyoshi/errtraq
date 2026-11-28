# Run order matters: all runs share one state, and the production bucket and catalog have
# prevent_destroy, so the disposable run goes first.
mock_provider "cloudflare" {}
run "disposable_permits_teardown" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
    protection = "disposable"
  }
  assert {
    condition     = length(cloudflare_r2_bucket.production) == 0 && length(cloudflare_r2_bucket.disposable) == 1 && length(cloudflare_r2_data_catalog.production) == 0 && length(cloudflare_r2_data_catalog.disposable) == 1 && output.bucket_name == "example-archive"
    error_message = "Disposable protection creates only the unprotected bucket and catalog."
  }
}
run "bucket_catalog_and_outputs" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
  }
  assert {
    condition     = length(cloudflare_r2_bucket.production) == 1 && length(cloudflare_r2_bucket.disposable) == 0 && length(cloudflare_r2_data_catalog.production) == 1 && length(cloudflare_r2_data_catalog.disposable) == 0
    error_message = "Production protection creates exactly the protected bucket and catalog."
  }
  assert {
    condition     = cloudflare_r2_bucket.production[0].name == "example-archive" && cloudflare_r2_bucket.production[0].jurisdiction == "default" && cloudflare_r2_data_catalog.production[0].bucket_name == "example-archive" && cloudflare_r2_data_catalog.production[0].account_id == "0123456789abcdef0123456789abcdef"
    error_message = "The catalog is enabled on the stack's archive bucket, in the same account."
  }
  assert {
    condition     = output.bucket_name == "example-archive" && output.catalog_uri == "https://catalog.cloudflarestorage.com/0123456789abcdef0123456789abcdef/example-archive" && output.warehouse == "0123456789abcdef0123456789abcdef_example-archive"
    error_message = "The default catalog URI and warehouse follow the documented placeholders."
  }
}
run "no_credential_reaches_state" {
  command = apply
  variables {
    name       = "example"
    account_id = "0123456789abcdef0123456789abcdef"
  }
  assert {
    condition     = cloudflare_r2_data_catalog.production[0].credential == null
    error_message = "The catalog's credential block is never set: a token must not enter Terraform state."
  }
}
run "overrides_and_placement" {
  command = apply
  variables {
    name        = "example"
    account_id  = "0123456789abcdef0123456789abcdef"
    location    = "weur"
    catalog_uri = "https://catalog.example.invalid/x"
    warehouse   = "w"
  }
  assert {
    condition     = cloudflare_r2_bucket.production[0].location == "weur" && output.catalog_uri == "https://catalog.example.invalid/x" && output.warehouse == "w"
    error_message = "The location hint reaches the bucket, and the verified URI and warehouse override the defaults."
  }
}
run "rejects_bad_inputs" {
  command = plan
  variables {
    name        = "example"
    account_id  = "0123456789abcdef0123456789abcdef"
    catalog_uri = "http://insecure.example"
  }
  expect_failures = [var.catalog_uri]
}
