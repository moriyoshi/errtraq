# The token issuer's signing key (TI-a). The private half is generated inside KMS and is never exportable;
# the issuer function (and an operator running `errtraq token mint --signer aws-kms:<arn>`) can only ask
# KMS to sign. Asymmetric keys cannot rotate in place: rotation is a second key and both public keys in the
# errtraq issuer's `jwks` (see the sign-in section of ARCHITECTURE.md).
# The issuer role binds `policies.sign` to its function role only (the stack's `signer` selection).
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

# The public key as a JWK set for the API's errtraq issuer entry (`issuers[].jwks`). Terraform cannot
# decode base64 into bytes, so the key's coordinates are cut out of the base64 text itself: a P-256
# SubjectPublicKeyInfo is always 91 bytes, a fixed 26-byte prefix, 0x04, then X and Y (32 bytes each).
# X starts at byte 27, on a base64 group boundary, so its characters are the key's own; Y starts at
# byte 59, four bits off the boundary, so each of its characters joins the low two bits of one
# sextet with the high four bits of the next. `kid` is the RFC 7638 thumbprint, as the signer adapters
# compute it. The precondition rejects anything but an uncompressed P-256 key.
locals {
  b64       = split("", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
  b64url    = split("", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
  spki      = replace(replace(data.aws_kms_public_key.this.public_key, "-----BEGIN PUBLIC KEY-----", ""), "-----END PUBLIC KEY-----", "")
  spki_text = join("", split("\n", trimspace(local.spki)))
  spki_ok   = length(local.spki_text) == 124 && substr(local.spki_text, 0, 36) == "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE" && substr(local.spki_text, 122, 2) == "=="
  sextets   = local.spki_ok ? [for c in slice(split("", local.spki_text), 0, 122) : index(local.b64, c)] : []
  jwk_x     = local.spki_ok ? join("", concat([for i in range(36, 78) : local.b64url[local.sextets[i]]], [local.b64url[local.sextets[78] - local.sextets[78] % 4]])) : ""
  jwk_y     = local.spki_ok ? join("", [for j in range(0, 43) : local.b64url[(local.sextets[78 + j] % 4) * 16 + floor(local.sextets[79 + j] / 4)]]) : ""
  jwk_kid   = local.spki_ok ? trimsuffix(replace(replace(base64sha256("{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"${local.jwk_x}\",\"y\":\"${local.jwk_y}\"}"), "+", "-"), "/", "_"), "=") : ""
  public_jwks = {
    keys = [{ kty = "EC", crv = "P-256", x = local.jwk_x, y = local.jwk_y, kid = local.jwk_kid, alg = "ES256", use = "sig" }]
  }
}
resource "terraform_data" "public_key_shape" {
  lifecycle {
    precondition {
      condition     = local.spki_ok
      error_message = "The signing key's public half is not an uncompressed P-256 SubjectPublicKeyInfo."
    }
  }
}
