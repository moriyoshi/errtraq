mock_provider "google" {
  # The version's public key is computed by Cloud KMS; a real P-256 key lets public_jwks be checked.
  mock_data "google_kms_crypto_key_version" {
    defaults = {
      public_key = [{ pem = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEjRz9yGzrBOPCuojJohKKEhWFrzVt\nrnzPIozegHqR2sLHQ5K9Hr9uN2t7GPae6ycB7QIBINE8WECaOv7bb9rQPQ==\n-----END PUBLIC KEY-----\n", algorithm = "EC_SIGN_P256_SHA256" }]
    }
  }
}
run "signing_key_and_policy" {
  command = apply
  variables {
    project_id = "example-project"
    location   = "europe-west1"
    name       = "example"
    labels     = { stack = "example" }
  }
  assert {
    condition     = google_kms_crypto_key.this.purpose == "ASYMMETRIC_SIGN" && google_kms_crypto_key.this.version_template[0].algorithm == "EC_SIGN_P256_SHA256" && google_kms_crypto_key.this.version_template[0].protection_level == "SOFTWARE"
    error_message = "The key must be an ASYMMETRIC_SIGN EC_SIGN_P256_SHA256 key."
  }
  assert {
    condition     = google_kms_key_ring.this.name == "example-token-signing" && google_kms_key_ring.this.location == "europe-west1" && google_kms_key_ring.this.project == "example-project" && google_kms_crypto_key.this.name == "issuer" && google_kms_crypto_key.this.destroy_scheduled_duration == "2592000s"
    error_message = "The key ring and key need the expected names, location and recovery window."
  }
  assert {
    condition     = data.google_kms_crypto_key_version.this.version == 1 && output.key_version == data.google_kms_crypto_key_version.this.name
    error_message = "The output must name version 1 of the key."
  }
  assert {
    condition     = startswith(output.public_key, "-----BEGIN PUBLIC KEY-----")
    error_message = "The public key output must be the version's PEM."
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies.sign.primary)) == jsonencode([{ role = "roles/cloudkms.signerVerifier", resource = "projects/example-project/locations/europe-west1/keyRings/example-token-signing/cryptoKeys/issuer" }]) && google_kms_crypto_key.this.name == "issuer" && google_kms_key_ring.this.name == "example-token-signing"
    error_message = "The binding must be signerVerifier on the one key."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["sign"]) && toset(keys(output.policies.sign)) == toset(["primary"]) && !can(regex("admin|owner|editor|encrypterDecrypter", output.policies.sign.primary))
    error_message = "Output shapes must match the descriptor and the role must be narrow."
  }
}
run "public_jwks_from_the_public_key" {
  command = apply
  variables {
    project_id = "example-project"
    location   = "europe-west1"
    name       = "example"
  }
  assert {
    condition     = output.public_jwks == { keys = [{ kty = "EC", crv = "P-256", x = "jRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sI", y = "x0OSvR6_bjdrexj2nusnAe0CASDRPFhAmjr-22_a0D0", kid = "y1AEx78n54rBmcc81nznfzt2JGBP86UPJCjWSkizbW0", alg = "ES256", use = "sig" }] }
    error_message = "public_jwks must be the JWK of the key's public half, with the RFC 7638 thumbprint as kid (the value the signer adapters compute from the same key)."
  }
}
run "reject_a_public_key_that_is_not_p256" {
  command = plan
  variables {
    project_id = "example-project"
    location   = "europe-west1"
    name       = "example"
  }
  override_data {
    target = data.google_kms_crypto_key_version.this
    values = {
      public_key = [{ pem = "-----BEGIN PUBLIC KEY-----\nbm90IGEga2V5\n-----END PUBLIC KEY-----\n", algorithm = "EC_SIGN_P256_SHA256" }]
    }
  }
  expect_failures = [terraform_data.public_key_shape]
}
run "reject_a_key_with_another_algorithm_prefix" {
  command = plan
  variables {
    project_id = "example-project"
    location   = "europe-west1"
    name       = "example"
  }
  override_data {
    target = data.google_kms_crypto_key_version.this
    values = {
      public_key = [{ pem = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAFjRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sLHQ5K9Hr9uN2t7GPae6ycB7QIBINE8WECaOv7bb9rQPQ==\n-----END PUBLIC KEY-----\n", algorithm = "EC_SIGN_P256_SHA256" }]
    }
  }
  expect_failures = [terraform_data.public_key_shape]
}
run "hsm_protection" {
  command = plan
  variables {
    project_id       = "example-project"
    location         = "europe-west1"
    name             = "example"
    protection_level = "HSM"
  }
  assert {
    condition     = google_kms_crypto_key.this.version_template[0].protection_level == "HSM"
    error_message = "HSM protection must reach the key."
  }
}
run "reject_short_recovery_window" {
  command = plan
  variables {
    project_id                 = "example-project"
    location                   = "europe-west1"
    name                       = "example"
    destroy_scheduled_duration = "3600s"
  }
  expect_failures = [var.destroy_scheduled_duration]
}
run "reject_bad_protection_level" {
  command = plan
  variables {
    project_id       = "example-project"
    location         = "europe-west1"
    name             = "example"
    protection_level = "EXTERNAL"
  }
  expect_failures = [var.protection_level]
}
