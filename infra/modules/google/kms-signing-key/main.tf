# The token issuer's signing key (TI-a). The private half is generated inside Cloud KMS and cannot be
# exported; callers can only ask it to sign. Asymmetric keys cannot rotate in place: rotation is a second
# key and both public keys in the errtraq issuer's `jwks`.
# Destroying the key only schedules its version for destruction after `destroy_scheduled_duration`.
# The issuer role binds `policies.sign` to its service account only (cloud-run-app applies the cryptoKeys
# resource form of the binding document).
resource "google_kms_key_ring" "this" {
  project  = var.project_id
  name     = "${var.name}-token-signing"
  location = var.location
}
resource "google_kms_crypto_key" "this" {
  name                       = "issuer"
  key_ring                   = google_kms_key_ring.this.id
  purpose                    = "ASYMMETRIC_SIGN"
  labels                     = var.labels
  destroy_scheduled_duration = var.destroy_scheduled_duration
  version_template {
    algorithm        = "EC_SIGN_P256_SHA256"
    protection_level = var.protection_level
  }
}
# Version 1 is created with the key and is the one the signer adapter is pointed at.
data "google_kms_crypto_key_version" "this" {
  crypto_key = google_kms_crypto_key.this.id
  version    = 1
}
locals {
  # The key's resource name, built from configured values: the cloud-run-app module keys its IAM bindings by
  # the binding documents, which must be known at plan time (a new key's `id` is not).
  key_resource = "projects/${var.project_id}/locations/${var.location}/keyRings/${google_kms_key_ring.this.name}/cryptoKeys/${google_kms_crypto_key.this.name}"
  # roles/cloudkms.signerVerifier is the narrowest predefined role holding both asymmetricSign and getPublicKey.
  policies = {
    sign = {
      primary = jsonencode([{
        role     = "roles/cloudkms.signerVerifier"
        resource = local.key_resource
      }])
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
  spki      = replace(replace(data.google_kms_crypto_key_version.this.public_key[0].pem, "-----BEGIN PUBLIC KEY-----", ""), "-----END PUBLIC KEY-----", "")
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
