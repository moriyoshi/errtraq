# private-network

A VPC network for the Cloud Run services that hold the KV (KV slice 5). Used by the `memorystore` module with
`create_network = true` (`memorystoreKv({ vpc: { created: {} } })`); it can also be used alone. Create-only: to use your
own network, pass `network` and `subnetwork` to the consumer instead. Facts that no real GCP project has confirmed yet are
marked `(verify)`. Run C (2026-12-02, asia-northeast1) confirmed Private Google Access.

## Resources

- A custom-mode VPC network (`<name>-net`, no automatic subnetworks, regional routing).
- One subnetwork (`<name>-run`, `subnet_cidr`, default `10.43.0.0/24`) in the region with Private Google Access on. Cloud
  Run Direct VPC egress takes addresses from it for every instance, and the Memorystore endpoints are created in it (the
  `memorystore` module's service connection policy names it), so it is sized with headroom (a /26 is the smallest Cloud
  Run accepts; verify the per-instance address use).
- No firewall rule. A VPC network's implied rules deny all ingress and allow all egress, and Direct VPC egress needs no
  more. Nothing here opens the network to the internet.
- The service connection policy that Memorystore needs is not created here: the `memorystore` module creates it for the
  operator's network too (`create_connection_policy`), so one place owns it.

Destroying the stack can stop on the subnetwork: Cloud Run's `serverless-ipv4-cloudrun-*` address keeps the subnetwork for a
while after the services are gone. Retry the destroy later.

## NAT: off by default, and what that means

`nat = false` (default). Services whose traffic goes through the subnetwork (Direct VPC egress with `all-traffic` egress)
then reach Google APIs through Private Google Access and the VPC itself, and nothing else: no alert webhooks, no OIDC
JWKS fetch, no external API. With the default `private-ranges-only` egress only private ranges use the VPC and public
traffic leaves Cloud Run directly (verify), so a service that holds the KV keeps its internet access. A service that sets
`vpcEgress: "all-traffic"` and needs the internet needs `nat = true`.

`nat = true` adds a Cloud Router and one Cloud NAT gateway (automatic addresses, this subnetwork only, errors logged).
**Cost** (verify): Cloud NAT is billed per hour while it exists, per VM instance up to a cap, plus per GB processed.

## Inputs and outputs

Inputs: `name`, `region`, optional `project` (null uses the provider's), `subnet_cidr` (/16 to /26), `nat`.
Outputs: `network` and `subnetwork` (full resource paths, known at plan time), and `internet_egress` (`nat` or `none`).

## Verification

`tests/contract.tftest.hcl` (mock provider, offline) covers the defaults without NAT, the NAT variant, the project fallback
and input validation. `scripts/infra-security-contract.mjs` (`googlePrivateNetworkContract`) checks the source rules, and
`scripts/infra-mutations.json` holds the `google-private-network-*` mutations. Run C confirmed that Private Google Access is enough for the Google APIs the services call: with no NAT, Pub/Sub and Firestore
were reached with both `private-ranges-only` and `all-traffic` egress. Not confirmed against a real project (verify): the
subnetwork size Cloud Run accepts and its per-instance address use.
