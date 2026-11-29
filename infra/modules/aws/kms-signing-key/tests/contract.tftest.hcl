mock_provider "aws" {
  # A real P-256 SubjectPublicKeyInfo: public_jwks is computed from it.
  mock_data "aws_kms_public_key" {
    defaults = {
      public_key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEjRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sLHQ5K9Hr9uN2t7GPae6ycB7QIBINE8WECaOv7bb9rQPQ=="
    }
  }
  # The public key data source validates its key reference, which a random mock string would fail.
  mock_resource "aws_kms_key" {
    defaults = {
      arn    = "arn:aws:kms:eu-west-1:123456789012:key/1234abcd-12ab-42cd-92ef-1234567890ab"
      key_id = "1234abcd-12ab-42cd-92ef-1234567890ab"
    }
  }
}
run "signing_key_and_policy" {
  command = apply
  variables {
    name = "example"
    tags = { stack = "example" }
  }
  assert {
    condition     = aws_kms_key.this.key_usage == "SIGN_VERIFY" && aws_kms_key.this.customer_master_key_spec == "ECC_NIST_P256"
    error_message = "The key must be an ECC_NIST_P256 SIGN_VERIFY key (non-exportable, asymmetric)."
  }
  assert {
    condition     = aws_kms_key.this.deletion_window_in_days == 30 && aws_kms_key.this.tags["stack"] == "example" && aws_kms_alias.this.name == "alias/example-token-signing"
    error_message = "The key needs the longest deletion window, its tags and a stack alias."
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies.sign.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["kms:Sign", "kms:GetPublicKey"], Resource = aws_kms_key.this.arn }] })
    error_message = "The sign policy must be exactly Sign and GetPublicKey on the one key."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["sign"]) && toset(keys(output.policies.sign)) == toset(["primary"]) && output.key_arn == aws_kms_key.this.arn && output.public_key == data.aws_kms_public_key.this.public_key
    error_message = "Output shapes must match the descriptor, and the outputs must be the key's own values."
  }
  assert {
    condition     = !can(regex("kms:(\\*|Decrypt|Encrypt|CreateGrant|ScheduleKeyDeletion|DisableKey|PutKeyPolicy)", output.policies.sign.primary))
    error_message = "The signer grant must not include any other KMS action."
  }
}
run "public_jwks_from_the_public_key" {
  command = apply
  variables {
    name = "example"
    tags = {}
  }
  assert {
    condition     = output.public_jwks == { keys = [{ kty = "EC", crv = "P-256", x = "jRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sI", y = "x0OSvR6_bjdrexj2nusnAe0CASDRPFhAmjr-22_a0D0", kid = "y1AEx78n54rBmcc81nznfzt2JGBP86UPJCjWSkizbW0", alg = "ES256", use = "sig" }] }
    error_message = "public_jwks must be the JWK of the key's public half, with the RFC 7638 thumbprint as kid (the value the signer adapters compute from the same key)."
  }
}
run "reject_a_public_key_that_is_not_p256" {
  command = plan
  variables {
    name = "example"
    tags = {}
  }
  override_data {
    target = data.aws_kms_public_key.this
    values = {
      public_key = "bm90IGEga2V5"
    }
  }
  expect_failures = [terraform_data.public_key_shape]
}
run "reject_a_key_with_another_algorithm_prefix" {
  command = plan
  variables {
    name = "example"
    tags = {}
  }
  override_data {
    target = data.aws_kms_public_key.this
    values = {
      public_key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAFjRz9yGzrBOPCuojJohKKEhWFrzVtrnzPIozegHqR2sLHQ5K9Hr9uN2t7GPae6ycB7QIBINE8WECaOv7bb9rQPQ=="
    }
  }
  expect_failures = [terraform_data.public_key_shape]
}
run "reject_bad_deletion_window" {
  command = plan
  variables {
    name                    = "example"
    tags                    = {}
    deletion_window_in_days = 3
  }
  expect_failures = [var.deletion_window_in_days]
}
run "reject_aws_tag_prefix" {
  command = plan
  variables {
    name = "example"
    tags = { "aws:reserved" = "x" }
  }
  expect_failures = [var.tags]
}
