# memorystore

Memorystore for Valkey for the errtraq KV port, reached from Cloud Run over Direct VPC egress on the operator's network,
authenticated by IAM (KV slice 4). Used by `memorystoreKv` from `@moriyoshi/errtraq-kv-redis/memorystore/stack`; an
existing instance uses the policy-only twin `../memorystore-iam-access`. Facts that no real GCP project has confirmed yet
are marked `(verify)`. Run C (2026-12-02, asia-northeast1) confirmed most of the rest.

## Resources

| Resource | Notes |
| --- | --- |
| `google_network_connectivity_service_connection_policy` | Service class `gcp-memorystore` on the operator's network and region, `psc_config.subnetworks` = the one subnetwork. Created unless `create_connection_policy = false`: a second policy for the same network, region and class is rejected (409 "already exists"), so an operator who already has one sets it false. |
| `google_memorystore_instance` | Valkey, `mode = "CLUSTER"`, `authorization_mode = "IAM_AUTH"`, `transit_encryption_mode = "SERVER_AUTHENTICATION"`, one `desired_auto_created_endpoints` block (the private endpoint in the operator's network), `deletion_protection_enabled = false` (the KV holds expiring data). No `desired_psc_auto_connections`, so no public endpoint exists. `depends_on` the policy. |

No IAM binding is created here: `cloud-run-app` binds each function service account to the `policies` document. By default
the module creates no network, subnetwork, router or NAT; with `create_network = true` it calls `../private-network` (a
custom-mode VPC, one subnetwork with Private Google Access, no firewall rule, and a Cloud Router and Cloud NAT only with
`network_nat = true`). The connection policy stays here and names the subnetwork in both cases, so it exists once.

## Inputs

`name` (prefix; the instance id is `<name>-kv`), `labels`, `region`, either `network` and `subnetwork` or `create_network = true`
(never a mix; `network_cidr`, default `10.43.0.0/24`, and `network_nat`, default false, apply to the created network), and optional `project` (null
uses the provider's), `create_connection_policy` (true), `shard_count` (1), `replica_count` (0), `node_type`
(`SHARED_CORE_NANO`, the cheapest), `engine_version` (`VALKEY_8_0`), and persistence (below); both were accepted by a real project, and creating the instance took 12m38s. `network` and `subnetwork` are
names or full resource paths (a shared VPC host project); use the same network and subnetwork as
`cloudRun({ vpc: { network, subnetwork } })`.

## Persistence

Off by default: no `persistence_config` block exists, the instance is a cache, and the selection declares
`kvPersistence: "volatile"`. `persistence_mode = "RDB"` or `"AOF"` adds a `persistence_config` block (the two modes are
exclusive in the provider; checked against `google_memorystore_instance` in provider 8.12.0 and 8.0.0 with
`terraform providers schema` and `terraform test`, both offline):

| Input | Value | Provider argument |
| --- | --- | --- |
| `persistence_mode` | `DISABLED` (default), `RDB`, `AOF` | `persistence_config.mode`; the block is omitted for `DISABLED` |
| `rdb_snapshot_period` | `ONE_HOUR`, `SIX_HOURS`, `TWELVE_HOURS`, `TWENTY_FOUR_HOURS`, or null; `RDB` only | `rdb_config.rdb_snapshot_period` |
| `aof_append_fsync` | `NEVER`, `EVERY_SEC`, `ALWAYS`, or null; `AOF` only | `aof_config.append_fsync` |

A null period or fsync leaves the provider's default, and a value for the other mode is rejected. The provider also has
`rdb_snapshot_start_time` (not exposed). `memorystoreKv({ persistence })` sets these inputs and then declares the
selection persistent, so it can be the `durableKv`. Not confirmed by a real project, so `(verify)`:

- what the provider's default snapshot period and fsync policy are, and that changing `persistence_config` on a live
  instance is an in-place update rather than a replacement (a replacement would lose the data);
- how much data a single-node (`replica_count = 0`) instance with AOF `EVERY_SEC` loses on a zone failure or a node
  repair (the log lives on the node's persistent disk), and whether a replica is needed to avoid that;
- the `maxmemory-policy` default of the instance (`engine_configs` is not set here): a policy that evicts keys without a
  TTL could drop durable keys even with persistence on;
- the storage and node-type effects on price.

## Outputs

`network` and `subnetwork` (full paths: the created ones, or the operator's; the Cloud Run platform reads them as
`vpc_network` and `vpc_subnetwork`), `endpoint_address` and `port` (a string) of the discovery endpoint, taken from the connection of type
`CONNECTION_TYPE_DISCOVERY` in `endpoints` (the `discovery_endpoints` attribute is deprecated and stays empty with
automatically created endpoints, found with provider 8.12), `ca_pem` (the instance's server CA certificates, joined PEM,
from `managed_server_ca`, public data delivered to the function as an env binding), `instance_name` (the full resource
name), `instance_id`, and `policies`: `read`, `write` and `delete`, each `primary`, one document
`[{ role = "roles/memorystore.dbConnectionUser", resource = "projects/<project>", condition }]` whose condition names
exactly this instance (`resource.name == 'projects/<p>/locations/<l>/instances/<id>'` and the resource type
`memorystore.googleapis.com/Instance`; a grant that names another instance gets `WRONGPASS`). IAM cannot tell a read from a write, and there is no per-role ACL: any
holder of the role has full access to the instance.

## Operator requirements

- Enable the Memorystore and Network Connectivity APIs (`memorystore.googleapis.com`, `networkconnectivity.googleapis.com`).
- Cloud Run must use the same network (Direct VPC egress, the platform's `vpc`); `private-ranges-only` egress reaches the
  private endpoint (confirmed, with and without `all-traffic`). The subnetwork needs free addresses for the endpoints (verify the count).
- A function in a VPC with `all-traffic` egress has no internet without Cloud NAT. errtraq creates no Cloud NAT unless
  `network_nat = true` (it is billed hourly and off by default); with the default `private-ranges-only` egress public traffic leaves Cloud Run
  directly.
- The function verifies the TLS connection against `ca_pem`; the endpoint is a private IP address, so the certificate must
  carry an IP SAN, or the selection's `servername` must name a name on it. A real instance's certificate verified against the
  bare IP with no `servername`, so none is needed.
- A new `roles/memorystore.dbConnectionUser` grant took 3 to 5 minutes before `AUTH` succeeded; until then the connection got
  `WRONGPASS`. Retry rather than debug.
- The instance has one automatically created endpoint (the discovery endpoint); the service connection policy shows two active
  connections. A second `gcp-memorystore` policy on the same network is refused with 409.
- There is no per-user ACL, yet `CONFIG GET` is refused with `NOPERM`.
- `IAM_AUTH` is checked at `AUTH`: a token refresh on a live connection worked for 70 minutes without a reconnect.
- A standalone (non-cluster) client also works on a 1-shard instance.

## Confirmed against a real project (run C, 2026-12-02)

1. `google_memorystore_instance` arguments: `desired_auto_created_endpoints`, `authorization_mode = IAM_AUTH`,
   `transit_encryption_mode`, `mode = CLUSTER`, `SHARED_CORE_NANO` and `VALKEY_8_0`, one shard and no replica. A repeat plan
   showed no changes.
2. The service connection policy: class `gcp-memorystore`, one per network, and the endpoint is created in the policy's
   subnetwork.
3. The role `roles/memorystore.dbConnectionUser`, that it accepts the IAM condition, and the condition's resource type.
4. The discovery address in `endpoints[*].connections[*].psc_auto_connection` (type `CONNECTION_TYPE_DISCOVERY`);
   `discovery_endpoints` is empty; `managed_server_ca` is populated.
5. The AUTH user `default` and the access token as its password; a connection held for 70 minutes had 0 reconnects (the
   runtime refreshes the token on the live connection).
6. TLS to the private IP verifies against the CA with no `servername`.
7. `PEXPIRE ... NX`, `EVAL`, the counter and the semantics checks.

## Still unconfirmed (verify)

1. The number of subnetwork addresses used per Cloud Run instance and per endpoint (C8 was not run).
