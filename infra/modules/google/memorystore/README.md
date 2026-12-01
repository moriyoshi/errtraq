# memorystore

Memorystore for Valkey for the errtraq KV port, reached from Cloud Run over Direct VPC egress on the operator's network,
authenticated by IAM (KV slice 4). Used by `memorystoreKv` from `@moriyoshi/errtraq-kv-redis/memorystore/stack`; an
existing instance uses the policy-only twin `../memorystore-iam-access`. Facts that no real GCP project has confirmed yet
are marked `(verify)`.

## Resources

| Resource | Notes |
| --- | --- |
| `google_network_connectivity_service_connection_policy` | Service class `gcp-memorystore` (verify) on the operator's network and region, `psc_config.subnetworks` = the one subnetwork. Created unless `create_connection_policy = false`: a second policy for the same network, region and class is rejected (verify), so an operator who already has one sets it false. |
| `google_memorystore_instance` | Valkey, `mode = "CLUSTER"`, `authorization_mode = "IAM_AUTH"`, `transit_encryption_mode = "SERVER_AUTHENTICATION"`, one `desired_auto_created_endpoints` block (the private endpoint in the operator's network), `deletion_protection_enabled = false` (the KV holds expiring data). No `desired_psc_auto_connections`, so no public endpoint exists. `depends_on` the policy. |

No IAM binding is created here: `cloud-run-app` binds each function service account to the `policies` document. By default
the module creates no network, subnetwork, router or NAT; with `create_network = true` it calls `../private-network` (a
custom-mode VPC, one subnetwork with Private Google Access, no firewall rule, and a Cloud Router and Cloud NAT only with
`network_nat = true`). The connection policy stays here and names the subnetwork in both cases, so it exists once.

## Inputs

`name` (prefix; the instance id is `<name>-kv`), `labels`, `region`, either `network` and `subnetwork` or `create_network = true`
(never a mix; `network_cidr`, default `10.43.0.0/24`, and `network_nat`, default false, apply to the created network), and optional `project` (null
uses the provider's), `create_connection_policy` (true), `shard_count` (1), `replica_count` (0), `node_type`
(`SHARED_CORE_NANO`, the cheapest, verify the names), `engine_version` (`VALKEY_8_0`, verify). `network` and `subnetwork` are
names or full resource paths (a shared VPC host project); use the same network and subnetwork as
`cloudRun({ vpc: { network, subnetwork } })`.

## Outputs

`network` and `subnetwork` (full paths: the created ones, or the operator's; the Cloud Run platform reads them as
`vpc_network` and `vpc_subnetwork`), `endpoint_address` and `port` (a string) of the discovery endpoint, taken from the connection of type
`CONNECTION_TYPE_DISCOVERY` in `endpoints` (the `discovery_endpoints` attribute is deprecated and stays empty with
automatically created endpoints, found with provider 8.12), `ca_pem` (the instance's server CA certificates, joined PEM,
from `managed_server_ca`, public data delivered to the function as an env binding), `instance_name` (the full resource
name), `instance_id`, and `policies`: `read`, `write` and `delete`, each `primary`, one document
`[{ role = "roles/memorystore.dbConnectionUser", resource = "projects/<project>", condition }]` whose condition names
exactly this instance (`resource.name == 'projects/<p>/locations/<l>/instances/<id>'` and the resource type
`memorystore.googleapis.com/Instance`, verify). IAM cannot tell a read from a write, and there is no per-role ACL: any
holder of the role has full access to the instance.

## Operator requirements

- Enable the Memorystore and Network Connectivity APIs (`memorystore.googleapis.com`, `networkconnectivity.googleapis.com`).
- Cloud Run must use the same network (Direct VPC egress, the platform's `vpc`); `private-ranges-only` egress reaches the
  private endpoint (verify). The subnetwork needs free addresses for the endpoints (verify the count).
- A function in a VPC with `all-traffic` egress has no internet without Cloud NAT. errtraq creates no Cloud NAT unless
  `network_nat = true` (it is billed hourly and off by default); with the default `private-ranges-only` egress public traffic leaves Cloud Run
  directly.
- The function verifies the TLS connection against `ca_pem`; the endpoint is a private IP address, so the certificate must
  carry an IP SAN, or the selection's `servername` must name a name on it (verify).

## Unconfirmed against a real project (verify)

1. `google_memorystore_instance` arguments: `desired_auto_created_endpoints`, `authorization_mode = IAM_AUTH`,
   `transit_encryption_mode`, `mode = CLUSTER`, the node type and engine version identifiers, the shard and replica ranges.
2. The service connection policy: class name `gcp-memorystore`, uniqueness, and that the instance's endpoint is created
   in the policy's subnetwork.
3. The role name `roles/memorystore.dbConnectionUser`, that it accepts IAM conditions, and the condition's resource type.
4. The endpoint attribute that carries the discovery address (`endpoints[*].connections[*].psc_auto_connection`, connection
   type `CONNECTION_TYPE_DISCOVERY`) and that `managed_server_ca` is populated with `SERVER_AUTHENTICATION`.
5. The AUTH user name (`default`) and the token scope (see `kv-redis` `gcp-iam`), and whether a connection survives the
   token's expiry (the runtime pushes a fresh token before it).
6. Whether TLS to the private IP verifies against the CA (IP SAN, or `servername`).
7. `PEXPIRE ... NX` and `EVAL` support on the engine version.
