# The token issuer's signing key (TI-a). The private half is generated inside KMS and is never exportable;
# the issuer function (and an operator running `errtraq token mint --signer aws-kms:<arn>`) can only ask
# KMS to sign. Asymmetric keys cannot rotate in place: rotation is a second key and both public keys in the
# errtraq issuer's `jwks` (see the sign-in section of ARCHITECTURE.md).
# TODO(TI-c): generated roots do not reference this module yet; the issuer role binds `policies.sign` to
# its function role there.
resource "aws_kms_key" "this" {
  description              = "errtraq ${var.name} token signing key (ES256)"
  key_usage                = "SIGN_VERIFY"
  customer_master_key_spec = "ECC_NIST_P256"
  deletion_window_in_days  = var.deletion_window_in_days
  tags                     = var.tags
}
resource "aws_kms_alias" "this" {
  name          = "alias/${var.name}-token-signing"
  target_key_id = aws_kms_key.this.key_id
}
data "aws_kms_public_key" "this" {
  key_id = aws_kms_key.this.key_id
}
locals {
  # Only the two calls the signer adapter makes, on this one key.
  policies = {
    sign = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["kms:Sign", "kms:GetPublicKey"], Resource = aws_kms_key.this.arn }] })
    }
  }
}
