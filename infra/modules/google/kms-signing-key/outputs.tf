output "key_version" {
  value       = data.google_kms_crypto_key_version.this.name
  description = "errtraq-type=string; errtraq-keys=; Full resource name of the signing key version (the value of --signer gcp-kms:<name>)"
}
output "public_key" {
  value       = data.google_kms_crypto_key_version.this.public_key[0].pem
  description = "errtraq-type=string; errtraq-keys=; PEM public key of the signing key version; `errtraq keys public --signer` turns it into the JWK for issuers[].jwks"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=sign.primary; JSON binding documents ({ role, resource } lists, roles/cloudkms.signerVerifier on the one key) keyed by capability and resource purpose"
}
