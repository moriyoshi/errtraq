# The token issuer's signing key (TI-a). The private half is generated inside Cloud KMS and cannot be
# exported; callers can only ask it to sign. Asymmetric keys cannot rotate in place: rotation is a second
# key and both public keys in the errtraq issuer's `jwks`.
# Destroying the key only schedules its version for destruction after `destroy_scheduled_duration`.
# TODO(TI-c): generated roots do not reference this module yet; the issuer role binds `policies.sign` to its
# service account there (cloud-run-app learns the cryptoKeys resource form at that point).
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
  # roles/cloudkms.signerVerifier is the narrowest predefined role holding both asymmetricSign and getPublicKey.
  policies = {
    sign = {
      primary = jsonencode([{
        role     = "roles/cloudkms.signerVerifier"
        resource = google_kms_crypto_key.this.id
      }])
    }
  }
}
