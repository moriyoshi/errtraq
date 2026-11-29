mock_provider "aws" {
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
