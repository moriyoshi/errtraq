output "key_arn" {
  value       = aws_kms_key.this.arn
  description = "errtraq-type=string; errtraq-keys=; ARN of the ECC_NIST_P256 signing key (the value of --signer aws-kms:<arn>)"
}
output "public_key" {
  value       = data.aws_kms_public_key.this.public_key
  description = "errtraq-type=string; errtraq-keys=; Base64 DER SubjectPublicKeyInfo of the signing key; `errtraq keys public --signer` turns it into the JWK for issuers[].jwks"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=sign.primary; JSON-encoded capability policies (kms:Sign and kms:GetPublicKey on the one key) keyed by capability and resource purpose"
}
