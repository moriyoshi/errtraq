# Design: managed Redis-compatible KV backends (ElastiCache, Memorystore, MemoryDB) and `kv-nats`

Date: 2026-12-01. Status: plan only, no file was edited. Prepared for saving under `.agents-docs/`.

## 0. Method, constraint check, and what is not verified

- I read CLAUDE.md and the ARCHITECTURE.md sections on small ports (KV), stack config and infra abstraction, Lambda and archive on AWS, and the Google Cloud platform. I also read INFRA_MODEL.md (config references, graphs) and these code paths:
  - `packages/adapters/kv-redis/src/{stack,runtime,tcp,kv}.ts`
  - `packages/adapters/{kv-dynamodb,kv-firestore}/src/stack.ts`
  - `packages/adapters/store-sql/src/postgres-stack.ts` (the RDS IAM selection)
  - `infra/modules/aws/{rds-iam-access,lambda-app}`, `infra/modules/google/{cloud-run-app,cloudsql-iam-access}`
  - `infra/fixtures/aws/rds-postgres` (the M3h run 3 network fixture)
  - `scripts/infra-roots.mjs`, `scripts/infra-mutations.json`
  - `packages/platforms/{aws-lambda,cloud-run}/src/stack.ts`, `packages/platforms/cloud-run/src/auth.ts`
  - `packages/core/src/{stack-requirements,stack-validation,stack-model}.ts`
  - `packages/aws-signing/src/index.ts`, `packages/gcp-auth/src/{index,metadata}.ts`
  - `packages/adapters/queue-nats/src/{stack,jetstream,transport}.ts`
  - `scripts/test-nats.mjs`, `scripts/test-redis.mjs`
  - `packages/testing/src/contracts.ts` (`kvContract`)
- **`git status --short` printed nothing** when I checked (HEAD 26e63e7, 2026-12-01). The checkout is clean, so no file is modified by the other session right now. Section 12 lists the files the other session's work (per-role DB users, token issuer, Kubernetes) is likely to touch next, so the slices can be sequenced around them. Re-run `git status --short` before each slice.
- Everything about AWS, GCP, NATS or client-library behaviour that I could not confirm from the repo is marked **(verify)**. Section 13 collects them for the owner-run real-account checks.

## 1. Findings that shape the design

1. **`kv-redis` tcp today.**
   - It reads a `redis://` or `rediss://` URL from the secret binding `ERRTRAQ_KV_REDIS_SECRET`.
   - It uses `createClient` with a single connection (`TcpTransport` in `tcp.ts`). It reconnects lazily: after 2 failed retries the next command reconnects.
   - The manifest is `adapterAuthorization: "secret-binding"`, `infra.module = local/kv-redis`, and the selection carries `existing: {}`.
   - There is no per-role IAM and no Terraform.
2. **KV port.** `get`, `put`, `delete` and `increment` with `ttlSec` (`packages/core/src/ports.ts`, line 685). There is no `sweepExpired` on the port. That is a `kv-d1` extra, called from the Workers cron.
3. **Command shapes in `kv.ts`.** Every command touches exactly one key: `GET k`, `SET k v [PX]`, `DEL k`, and `EVAL script 1 k by ttl`. There is no multi-key command. No `CROSSSLOT` risk exists on clustered servers as long as this stays true. `INCREMENT_SCRIPT` declares its key in `KEYS[1]`, as cluster mode requires. It also uses `PEXPIRE ... NX`, which needs Redis or Valkey 7.0 or later (verify on each backend). Add a unit test asserting that every command has a single key (a guard against future multi-key use).
4. **Cluster mode and node-redis 6.4.0** (pinned in `packages/adapters/kv-redis/package.json`).
   - A plain `createClient` does not follow `MOVED`. A multi-shard MemoryDB or Memorystore cluster needs `createCluster`.
   - `createCluster().sendCommand` takes `(firstKey, isReadonly, args)`. `TcpClientLike` in `tcp.ts` takes only `args`. The transport needs a `keyOf(args)` helper: args[1] for `GET`, `SET` and `DEL`; args[3] for `EVAL` with one key.
   - ElastiCache Serverless exposes one proxy endpoint. A plain client may work, but use the cluster client for uniformity (verify).
5. **Credential providers.** `@redis/client` 6.4.0 has `credentialsProvider` of two kinds, both read from `dist/lib/authx/credentials-provider.d.ts`:
   - `AsyncCredentialsProvider { type: 'async-credentials-provider'; credentials(): Promise<{username,password}> }`, called on every (re)connect.
   - `StreamingCredentialsProvider { subscribe, onReAuthenticationError }`, which makes the client send `AUTH` on a live connection when the provider pushes new credentials.
   
   This is the exact analogue of the `pg` `password: async () => ...` callback used for RDS IAM (`rdsIamPoolConfig` in `store-sql/src/postgres-dialect.ts`).
6. **RDS IAM signer.** `signRdsAuthToken` in `packages/aws-signing/src/index.ts` is a thin wrapper over `signAwsRequest` (aws4fetch, `signQuery`, `X-Amz-Expires=900`) and returns `host:port/path?query`. A sibling `signElastiCacheAuthToken` / `signMemoryDbAuthToken` needs no SDK. The credentials are read from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` in the environment, as the RDS and DynamoDB runtimes do.
7. **GCP token source.**
   - Cloud Run injects the `accessToken` host binding for `store-firestore`, `kv-firestore` and `queue-pubsub` (`gcpHostBindings`, `packages/platforms/cloud-run/src/auth.ts`, lines 144-180). It is `tokens.getAccessToken([CLOUD_PLATFORM_SCOPE])` from `MetadataTokenSource`, with caching and a skew.
   - There is no `case "kv-redis"` yet. Add one that returns `{ accessToken: auth.accessToken }`; the rest and tcp transports ignore it.
8. **Networking patterns that exist.**
   - AWS: `awsLambda({ vpcSubnetIds, vpcSecurityGroupIds })`. Both are literal lists or non-sensitive `string[]` variables, declared via `infrastructureConfigReferences` (`packages/platforms/aws-lambda/src/stack.ts`, lines 191-196, 336-343, 752-753). `lambda-app` has `vpc_subnet_ids` and `vpc_security_group_ids`, an inline `vpc-network-interfaces` policy (`ec2:CreateNetworkInterface` and so on), and a `vpc_config` block.
   - **The VPC attachment is platform-wide.** `local.vpc_enabled` applies to every function (`infra/modules/aws/lambda-app/main.tf`, lines 15-16, 85-89, 127-134). There is no per-function flag.
   - The "operator VPC" pattern is the variable-fed stacks `stacks/aws-postgres-iam-roles.ts` and the `postgres-vpc` and `bootstrap-postgres` variants in `scripts/infra-roots.mjs`.
   - The "created VPC" pattern exists only as a test fixture, `infra/fixtures/aws/rds-postgres` (README "Network modes"): `vpc_id = null` creates a VPC, two private subnets, S3 and DynamoDB gateway endpoints, SQS and Secrets Manager interface endpoints, and no NAT. A non-null `vpc_id` brings your own, with "all or none" validation. Nothing under `infra/fixtures` may be referenced by a stack. M3h run 3 verified both modes (`TODO.md`, line 136).
   - GCP: `cloudRun({ vpc: { network, subnetwork } })` is literals only (`packages/platforms/cloud-run/src/stack.ts`, lines 217-222). Per-role `vpcEgress` is `private-ranges-only` (default) or `all-traffic`. The `cloud-run-app` module sets `vpc_access.network_interfaces` for **every** service when `vpc_network` is set (`main.tf`, lines 142-150). Nothing creates a network.
   - **Missing for GCP:** a network module (VPC, subnet, optional Cloud NAT), PSC resources, and a way for the platform to take the network from a module output rather than a literal. The Cloud SQL stacks use the Cloud SQL socket, so no GCP VPC pattern exists beyond "operator supplies a network and subnet".
9. **No platform config field accepts a module `output()` reference today.** `assertVariableReferencesOnly` in the Lambda platform stack and the `infrastructureConfigReferences` type (`StackVariableType`, `stack-model.ts`, line 180) allow variables only. A created VPC whose subnet and security-group ids feed the platform therefore needs a small core change. See section 5.3.
10. **Requirement rows (`stack-requirements.ts`).**
    - KV `read` and `write` go to `ingest` (always), `bootstrap`, and by feature to `consumer`, `record`, `api`, `cron` and `archive` (rate rejection, alerts, erasure).
    - KV `delete` goes to `cron` and `archive` (erasure) and to `consumer` and `api` in some alert and rate-rejection paths.
    - The **notifier** role has **no KV row** ("it needs no KV"). The `issuer`, `ui` and `archive`-without-erasure paths hold none either.
    - So "attach KV-using roles to the VPC" excludes the notifier. That solves the Lambda NAT TODO for the common case (section 5.4).
11. **The `iam` authorization model.**
    - `platform.authorization === "iam"` requires each capability to resolve to a JSON policy document output of the adapter's own module (`stack-validation.ts`, lines 2255-2345). `rolePolicies` (the dedicated policy for a function that hosts one role) and `dedicatedTo` or `withheldWhenDedicated` bindings handle per-role identities, as the Postgres roleUsers do.
    - Cloud Run's `authorization: "iam"` documents are GCP IAM fragments `{ role, resource, condition? }` (see `cloudsql-iam-access/main.tf`).
    - Kubernetes and standalone are binding-presence or none, so a plain URL secret keeps working there.

## 2. Selection shape, manifest, and runtime wiring (shared by all three Redis-protocol managed backends)

**Keep the adapter id `kv-redis` and the triple, and add a third transport mode rather than a new package.** All three managed backends (ElastiCache, MemoryDB, Memorystore) are Valkey or Redis protocol over TLS with a short-lived token as the password. The existing `RedisKV` and `INCREMENT_SCRIPT` are reused unchanged.

### 2.1 Stack entries

New sub-entries in `packages/adapters/kv-redis/package.json` (same pattern as `store-sql/postgres/stack`):

- `./elasticache/stack` exports `elasticacheKv()`.
- `./memorydb/stack` exports `memorydbKv()`.
- `./memorystore/stack` exports `memorystoreKv()`.
- `./tcp` stays the runtime entry for all of them. The runtime `create` switches on the config.

Run `scripts/adapter-stack-check.ts` and `scripts/check-exports.mjs` against each new entry. Mirror the `exports` and `publishConfig.exports` blocks.

### 2.2 Config

Extend the `tcp` branch of `configSchema` in `stack.ts` with a mutually exclusive `iam` section (strict object, zod). A URL secret and an `iam` section are exclusive. The Terraform-created selections never carry a secret binding.

```
iam: discriminatedUnion("provider", [
  { provider: "aws-elasticache", region, cacheName, user, serverless: boolean (default true) },
  { provider: "aws-memorydb",    region, clusterName, user },
  { provider: "gcp-memorystore" },        // identity is the platform service account
])
host?: string, port?: number (default 6379)   // from env bindings, not config, when created
tls: { caPath?: string, servername?: string }
cluster: "auto" | true | false   // default: true for iam providers
connectionMaxAgeMs?: number
```

Config schemas must reject `rest` with `iam`.

- `ERRTRAQ_KV_REDIS_HOST` and `ERRTRAQ_KV_REDIS_PORT` are env bindings, `purpose: "primary"`, valued `out("endpoint_address")` and `out("port")` from the module. This follows how `ERRTRAQ_POSTGRES_HOST` is an env binding. For an existing endpoint, `host` and `port` come literally in the config, as `store-sql` iam mode does, and the descriptor is the policies-only module (section 3.2).
- `ERRTRAQ_KV_REDIS_USER` is an env binding for AWS providers, with `dedicatedTo` per role in slice 6. Memorystore has no user (verify).
- Manifest per selection:
  - `runtimes: ["node"]`.
  - `requires: ["aws-credentials"]` for AWS (as the Postgres IAM selection does). For GCP use `ambient-credentials`, which Cloud Run `provides`.
  - `adapterAuthorization` is omitted, because IAM is derived from capability policies.
  - `capabilities.authorizationScope`: "IAM grants connect to one cache user; the ACL decides commands and key prefix." Memorystore says: "any principal with `roles/memorystore.dbConnectionUser` has full access" (verify).
- Reject Workers at validation: `runtimes: ["node"]` already excludes the Cloudflare platform. Add a stack test asserting the message names Workers and "no TCP into a VPC".

### 2.3 Transport

Changes in `tcp.ts` (TcpTransport) and a new `credentials.ts` / `iam.ts` file, all inside `kv-redis`:

- `TcpTransportOptions` gains `connectOptions: () => Promise<{ socket: {host, port, tls, servername, ca?}; credentialsProvider?; cluster: boolean }>`. The old `url` option stays for the secret path.
- `TcpClientLike.sendCommand(args)` is wrapped by an adapter: standalone calls `client.sendCommand(args)`; cluster calls `cluster.sendCommand(keyOf(args), false, args)`.
- Token providers are plain functions that are injectable and unit-testable with fakes:
  - `elasticacheToken({ region, cacheName, user, serverless, credentials, now })` presigns `GET http://<cacheName>/?Action=connect&User=<user>&ResourceType=ServerlessCache` (the query parameter appears only for serverless), service `elasticache`, `X-Amz-Expires=900`, and strips the scheme (verify). It reuses the new `signElastiCacheAuthToken` in `packages/aws-signing`, a sibling of `signRdsAuthToken` and tested against vectors or an injected `datetime`.
  - `memorydbToken`: the same presign with service `memorydb`, host `<clusterName>`, `Action=connect&User=<user>`, no `ResourceType` (verify).
  - `memorystoreToken`: `accessToken()` from the host binding; the username is `default` (verify).
- Usernames: ElastiCache and MemoryDB IAM users must have `user_id == user_name` (verify). The AUTH username is the user name.

**Refresh and the 12 h cap.**
- ElastiCache and MemoryDB: tokens are 15 minutes. A token is only checked at AUTH, and the server drops a connection at 12 h (verify; the ElastiCache docs also describe re-AUTH). Use an `AsyncCredentialsProvider`, so every reconnect, including the one after the server's 12 h cut, signs a fresh token.
- Proactive recycle: in `TcpTransport`, close and rebuild the client when its age exceeds `connectionMaxAgeMs` (default 11 h) or, on Lambda, after a thaw gap. That avoids a failed first command at the cap. `command()` already discards a broken connection. Add one transparent retry only for failures that happen before the command is written. Writes, including `increment`, must not be retried blindly, because the mapped error is ambiguous (`mapError` already marks transport errors ambiguous).
- Memorystore: the OAuth token lives about an hour (verify), and the server may close connections at token expiry or may require re-AUTH (verify). Use a `StreamingCredentialsProvider` that pushes a new token from `MetadataTokenSource` (it already caches with `skewMs`, default 60 s) about 10 minutes before expiry. The client then sends `AUTH` on the live connection. Keep `onReAuthenticationError` logging only, and let the failed command discard and reconnect.
- The existing reconnect strategy (give up after 2 retries, next command reconnects) stays; it suits Lambda and Cloud Run.

**TLS.**
- ElastiCache Serverless and MemoryDB endpoints present Amazon-trust certificates, so Node's default store works. Connect by DNS name and keep `rejectUnauthorized: true`. Never connect by IP (verify the SAN). `servername` is the host. This mirrors the "IP refused with `ERR_TLS_CERT_ALTNAME_INVALID`" check from M3h.
- Memorystore for Valkey with in-transit encryption uses a per-instance CA. Terraform can output the server CA, or the operator supplies a PEM. Connecting to a PSC IP needs the cert to carry an IP SAN, or `servername` set to the instance's DNS name (verify). Pattern: a CA delivered as an env binding or file path, like `ERRTRAQ_POSTGRES_CA_PATH`. Open question in section 14.
- IAM auth requires TLS on ElastiCache (verify) and on Memorystore (verify).

## 3. AWS ElastiCache Serverless (Valkey): infra

### 3.1 Created by the stack: `infra/modules/aws/elasticache`

Files: `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf`, `tests/contract.tftest.hcl` (mock_provider). Follow the `dynamodb` and `rds-iam-access` structure.

Resources (provider `hashicorp/aws` >= 6.32.1, < 7.0, as the stacks pin):
- `aws_elasticache_serverless_cache` with `engine = "valkey"`, `major_engine_version`, `subnet_ids`, `security_group_ids`, `kms_key_id`, `cache_usage_limits { data_storage { maximum, unit }, ecpu_per_second { maximum } }` (caps cost), snapshot settings off by default, `user_group_id`.
- `aws_elasticache_user` with `authentication_mode { type = "iam" }`, `engine = "valkey"`, `user_id == user_name`, and an `access_string` such as `on ~<prefix>* -@all +get +set +del +eval +incrby +pexpire` (verify the EVAL and script-command ACL semantics on serverless).
- `aws_elasticache_user_group` containing that user plus the required `default` user. The `default` user must be disabled or replaced, because a user group needs the default user unless it is replaced (verify); the default user is switched to `off`.
- Security groups: a client SG (attached to Lambda) and a server SG allowing 6379 (and the serverless reader port 6380, verify) from the client SG only. Rules via `aws_vpc_security_group_ingress_rule`, as in the fixture.
- Network (section 5.1): the nested module `../private-network`.

Inputs: `name`, `protection`, `tags` (stack values); `purpose = "kv"`; `region`; `key_prefix`; `network` (object or null); `subnet_ids`, `client_security_group_ids`; `kms_key_id`; `max_data_gb`; `max_ecpu_per_second`; `engine_version`; `role_users` (map role to access-string variant, slice 6); `snapshot_retention` and `final_snapshot` guarded by `protection`.

Outputs: `endpoint_address` and `port` (string), `cache_name`, `cache_arn`, `user_name`, `policies` as `map(map(json-document))` keyed like `rds-iam-access`: `read`, `write` and `delete` each with `primary`, plus `role-<role>.primary` for per-role. When the module creates the network it also outputs `subnet_ids` (list) and `client_security_group_id`.

Each policy is `elasticache:Connect` on exactly two ARNs (no wildcard):
- `arn:aws:elasticache:<region>:<account>:serverlesscache:<name>`
- `arn:aws:elasticache:<region>:<account>:user:<user>`

Add `data.aws_caller_identity` and `data.aws_partition`, as `rds-iam-access` does (verify the exact ARN forms and resource-type strings). As with RDS, all three capabilities share one policy; the ACL, not IAM, separates read, write and delete.

Add `elasticache` to `infra/modules/aws/output-shapes.json` and `scripts/infra-shapes.mjs` (the table at line 13 maps `rds-iam-access` to `rds_connect_policies`), and a README row in `infra/modules/aws/README.md`.

### 3.2 Existing endpoint

`infra/modules/aws/elasticache-iam-access` is a policy-only module, a twin of `rds-iam-access`. It takes `cache_name`, `user`, `region` and `serverless` (validated, no wildcards) and outputs `policies`. `elasticacheKv({ existing: { cacheName, user, host, port, region } })` uses it, so least privilege survives. `existing` substitution (as in `scripts/infra-roots.mjs` "existing") is the alternative when the operator also creates the policy; do not use it for IAM auth, because the policy text must come from the module. The operator's cache must already have the IAM user and group (documented). The existing-endpoint plain URL path remains `redisKv({ transport: "tcp", secret })`.

### 3.3 Descriptor (`elasticache/stack.ts`)

- `module: { provider: "aws", component: "elasticache", outputs: { endpoint_address: "string", port: "string", cache_name: "string", policies: { map: { map: "json-document" } }, subnet_ids: "string[]"?, client_security_group_id: "string"? } }`. Verify how output types for lists are declared in `output-shapes.json`.
- `capabilities`: `read`, `write`, `delete` each `{ primary: out("policies", cap, "primary") }`. This is what the requirement rows in section 1 point 10 resolve against; no new core rows are needed.
- `resources: { primary: out("cache_arn") }`.
- `bindings`: the env bindings from section 2.2.

## 4. GCP Memorystore for Valkey: infra

### 4.1 Created by the stack: `infra/modules/google/memorystore`

Provider floor `hashicorp/google` 8.0.0 (`~> 8.0`).

Resources (verify exact names and arguments in provider 8.x):
- `google_network_connectivity_service_connection_policy` with `service_class = "gcp-memorystore"`, in the target network and region, with `psc_config.subnetworks`. It must exist before the instance. Create it only when the network is created, or when the operator asks (`create_connection_policy`); an operator VPC may already have one, and duplicates are rejected (verify).
- `google_memorystore_instance` with `instance_id`, `location`, `shard_count`, `replica_count`, `node_type` (cost driver), `engine_version` (VALKEY_8_0 or similar), `authorization_mode = "IAM_AUTH"`, `transit_encryption_mode = "SERVER_AUTHENTICATION"`, `desired_auto_created_endpoints { network, project_id }`, `deletion_protection_enabled` from `protection`, `labels`. `depends_on` the policy.
- IAM: **no binding is created in the module**. The platform's `cloud-run-app` binds each function service account to the document the module returns, as it does for Cloud SQL (`iam_database_user`, `roles/cloudsql.instanceUser`).

Outputs: `endpoint_address` and `port` (the PSC discovery endpoint, from the instance's endpoint attributes, verify), `instance_id`, `ca_certificates` (verify availability), `policies` (`map(map(json-document))`) with read, write and delete each `primary`, as `cloudsql-iam-access` does.

Policy document: `[{ role = "roles/memorystore.dbConnectionUser", resource = "projects/<p>", condition = { title, description, expression = "resource.name == 'projects/<p>/locations/<l>/instances/<i>' && resource.type == 'memorystore.googleapis.com/Instance'" } }]` (verify role name, condition support and resource type; `cloudsql-iam-access/main.tf` is the template). If conditions are not supported on this role, bind at the instance with `google_memorystore_instance_iam_member` created from the platform instead (a design change; mark the check). Per-role grants: the role can be bound per function service account, so only KV-holding functions get it, but there is no per-role ACL or command separation (verify).

### 4.2 Existing endpoint

`infra/modules/google/memorystore-iam-access` (policy only, twin of `cloudsql-iam-access`) plus `memorystoreKv({ existing: { instanceName, host, port, caPath? } })`.

## 5. Networking

### 5.1 One shared network module per cloud

Put the created-network resources in nested modules so ElastiCache and MemoryDB share them (the repo already nests: `lambda-app` calls `../static-site`):
- `infra/modules/aws/private-network`: a productized version of the fixture's network half. VPC, two or three private subnets across AZs, route tables, optional NAT gateway (`nat = false` by default), S3 and DynamoDB gateway endpoints, optional interface endpoints (SQS, Secrets Manager, STS if needed), the client SG, and "all or none" validation for bring-your-own.
- `infra/modules/google/private-network`: VPC, a subnet sized for Direct VPC egress (about /26 or larger; Cloud Run needs IP headroom per instance, verify), optional Cloud Router and Cloud NAT, and the PSC service connection policy. This is the missing GCP piece.

Both modules take `vpc_id` (or `network`) as an optional input. When null they create; when set they use the operator's and validate that the partial inputs were not supplied. This is the pattern in `infra/fixtures/aws/rds-postgres/main.tf`, including `create_network = var.vpc_id == null`.

### 5.2 Operator-supplied network

- AWS: `awsLambda({ vpcSubnetIds: variable("SUBNETS"), vpcSecurityGroupIds: variable("SECURITY_GROUPS") })`, exactly as `stacks/aws-postgres-iam-roles.ts` does. The cache module takes `subnet_ids` (two or more AZs; a subnet group needs this) and `client_security_group_ids` (the SGs Lambda uses) variables, and creates only the server SG, ingress from those SGs on 6379. The operator must give Lambda egress to the cache on 6379 and to AWS APIs (NAT or endpoints). These are documented, not created.
- GCP: `cloudRun({ vpc: { network, subnetwork } })` plus the module's `network` and `subnetwork`; only `google_memorystore_instance` and the connection policy are created. Direct VPC egress in a subnet of the same network reaches the PSC IP, a private RFC 1918 address, so the default `private-ranges-only` egress is enough and public traffic leaves Cloud Run directly (verify).

### 5.3 Stack-created network: the one core change

For a created network the platform needs subnets and a security group from a module output. Today platform config accepts only variables. Two options:

- **A (recommended, smallest): extend `infrastructureConfigReferences`** in `stack-model.ts` and `stack-schema.ts` (line 123) so the named fields (`vpcSubnetIds`, `vpcSecurityGroupIds`, and Cloud Run `vpc`) also accept an `output(selection, name)` reference. Validation must keep rejecting output references in adapter runtime config. The module graph already includes platform edges for bindings and grants, so the platform depends on the cache module and the cache module depends on nothing from the platform: no cycle. Stack usage: `vpcSubnetIds: output("kv", "subnet_ids")`.
- B: a descriptor-level `network` contribution that the platform unions into the deployment view. It is more principled and also drives the per-function flag below, but it is a larger change to `InfraDescriptor` and the deployment view. Defer unless A cannot express per-function attachment.

Decision needed (section 14, item 3).

### 5.4 Per-role VPC attach and the notifier NAT TODO

- Add a per-function `vpc` boolean to `lambda-app` `functions` objects (default `true` when the platform VPC is configured, so existing stacks do not change), and apply `vpc_config` and the network-interface policy only to those functions. Update the policy-size precondition at `main.tf` line 48 (it already counts `vpc_policy`).
- The platform stack (`aws-lambda/src/stack.ts`, near the function map at lines 760-800) sets `vpc` per function to true when the function holds a binding or grant whose adapter declares a need for the VPC. Without B, the simplest rule is "the function holds a KV grant (`fn.policies` includes the KV selection) or any binding of an adapter that sets a manifest flag `networkRequired`". Add that flag (`AdapterManifest`, core) or use the existing binding name prefix `ERRTRAQ_KV_REDIS_HOST`.
- Effect: the notifier (no KV row), the issuer and UI paths stay outside the VPC and keep default internet egress, so they need no NAT for alert webhooks and OIDC JWKS. That resolves the TODO at `.agents-docs/TODO.md` line 370 and the comments in `stacks/aws-dynamodb-alerts.ts` for ElastiCache stacks. Roles that hold KV and also need internet (the `api` role verifying OIDC JWKS, consumers that call out) still need NAT or endpoints. Document it and offer `nat = true` in `private-network`. The current Postgres stacks keep their all-function behaviour.
- A note on per-function VPC split: `ingest` always holds KV, so it is always in the VPC. VPC attach cuts cold-start cost slightly (Hyperplane ENIs, verify).
- GCP: add a per-function `vpc` flag to `cloud-run-app` (same default-true compatibility). The notifier stays outside the VPC. Cloud Run does not need NAT with `private-ranges-only` (the TODO at line 370 applies only to `all-traffic`).

## 6. Requirement rows and least privilege

- No new rows are required. The existing KV rows decide which functions receive `elasticache:Connect` or the Memorystore binding; the policy output is the same for read, write and delete.
- `stack-validation.ts` (lines 2310-2345) already fails a stack on `iam` platforms if a required capability has a `null` policy. The new selections provide non-null policies, so they validate.
- `capabilities.authorizationScope` must say honestly: ElastiCache and MemoryDB, "IAM grants connect to one user; the ACL limits commands to GET, SET, DEL, EVAL, INCRBY, PEXPIRE on the key prefix"; Memorystore, "IAM is the only gate; any holder of `dbConnectionUser` has full access".
- Per-role (slice 6): `role_users` produces one IAM-enabled user per role with its own ACL, built from the role's capabilities. Example: an `api` user with read only gets `+get`. All write and increment users also need `+eval +incrby +pexpire +set`, and `del` needs `+del`. Use `rolePolicies` plus `dedicatedTo` env bindings (`ERRTRAQ_KV_REDIS_USER`, `withheldWhenDedicated` for the shared user), exactly as `postgres-stack.ts` lines 252-285. The module needs the per-role capability sets as an input: `inputs(config, deployment)` receives the deployment view, so derive them from `deployment.functions[*].policies`. Verify against how `roleUsers` receives its roles (it takes them from config, not the deployment). If derivation is awkward, take an explicit `roleUsers: { api: "read", consumer: "read-write", ... }` map from the stack author. A user group has a size limit and each user needs an ACL string (verify limits). Memorystore has no per-role equivalent (verify).

## 7. Amazon MemoryDB (third backend)

**Where it fits.** A `memorydbKv()` selection in `kv-redis` (section 2), module `infra/modules/aws/memorydb`, policy-only twin `infra/modules/aws/memorydb-iam-access` for an existing cluster.

**Facts to verify.**
- IAM authentication is supported for MemoryDB (verify engine versions: Valkey and Redis OSS 7.0 or later).
- Token: SigV4 presigned `GET http://<cluster-name>/?Action=connect&User=<user>`, service `memorydb`, 15 minutes, TLS required, the connection lasts 12 h (verify).
- IAM actions are `memorydb:Connect` on `arn:aws:memorydb:<region>:<acct>:cluster/<name>` and `arn:aws:memorydb:<region>:<acct>:user/<user>` (verify the casing and action name).
- Users: `aws_memorydb_user` with `authentication_mode { type = "iam" }`. They are attached to an ACL (`aws_memorydb_acl`, which must list users), and the ACL is attached to the cluster. A cluster must have an ACL (the built-in `open-access` ACL is incompatible with IAM users).
- TLS: `tls_enabled = true`, the default (verify).

**Module resources.** `aws_memorydb_cluster` (`node_type`, `num_shards`, `num_replicas_per_shard`, `acl_name`, `subnet_group_name`, `security_group_ids`, `tls_enabled`, `engine = "valkey"`, `snapshot_retention_limit`, `data_tiering` off, `maintenance_window`), `aws_memorydb_subnet_group`, `aws_memorydb_user`, `aws_memorydb_acl`, optionally `aws_memorydb_parameter_group`. Outputs mirror ElastiCache: `endpoint_address` (the cluster configuration endpoint), `port`, `cluster_name`, `cluster_arn`, `user_name`, `policies`.

**Cost and durability compared with ElastiCache Serverless** (prices are order-of-magnitude, verify with the AWS calculator in the target region).
- ElastiCache Serverless for Valkey has no instance floor. Billing is GB-hours of data (the Valkey minimum is far smaller than the Redis OSS minimum, verify) plus ECPUs. An idle small stack costs roughly single-digit dollars per month. It scales to zero compute, but storage has a minimum.
- MemoryDB bills per node-hour. The smallest node types (`db.t4g.small`) run all month. A multi-AZ setup needs at least one replica per shard to be durable across an AZ failure. Expect an order of magnitude more for a minimal durable cluster, plus data-written charges (verify).
- Durability: MemoryDB writes to a Multi-AZ transaction log before acknowledging, so acknowledged writes survive failover. ElastiCache Serverless is a cache: no persistence guarantee, and eviction can drop keys under memory pressure (the `maxmemory-policy` on serverless is not configurable, verify). The default MemoryDB policy keeps keys (`noeviction`, verify).
- What this means for errtraq: rate-limit counters, DSN caches and alert markers tolerate loss (they self-heal or reset a window). The **erasure suppression list and drain markers** (`erasure-suppress/`, `erasure-drain/`, in `packages/core/src/erasure.ts` lines 58-59) are not safe to lose, since a lost entry could let erased data be re-ingested. The docs must warn that a stack with a `subjectIndex` and erasure should use MemoryDB (or a persistent KV such as DynamoDB or Firestore) rather than ElastiCache Serverless. Consider a validation warning (not an error) when `kv-redis` with `aws-elasticache` runs with erasure.

**Shared and separate.**
- Shared: `aws/private-network` (VPC, subnets, NAT option, client SG, endpoints), the server-SG rule pattern, the token-signing helper (service name is a parameter), `RedisKV`, the cluster transport, and the stack-config `iam` section.
- Separate: subnet groups (`aws_elasticache_subnet_group` is implicit in serverless via `subnet_ids`; `aws_memorydb_subnet_group` is a resource), users and ACLs (different resources and different ACL semantics, user groups versus ACLs), the ARN forms, and the policy action (`elasticache:Connect` versus `memorydb:Connect`).
- Do not make one module with an `engine = "elasticache" | "memorydb"` switch; the resource sets share almost nothing.

## 8. `kv-nats`: NATS JetStream Key-Value adapter (new package)

### 8.1 Package and reuse

- New package `packages/adapters/kv-nats`, id `kv-nats`, kind `kv`, `runtimes: ["node"]`. The triple is `manifest`, `create(config, bindings)`, `infra`, as `queue-nats` exports.
- Dependencies: `@nats-io/jetstream` 3.5.0 and `@nats-io/transport-node` 3.5.0, the same pins as `queue-nats` (`packages/adapters/queue-nats/package.json`). KV in the v3 client may live in a separate package, `@nats-io/kv` (verify). If so, it is a new dependency to justify. The alternative that avoids it is to create the bucket's backing stream (`KV_<bucket>`) through `jetstreamManager` and publish to `$KV.<bucket>.<key>` directly, which is also what the TTL design needs (8.3).
- Adapters must not import each other. What `queue-nats` has that `kv-nats` needs: `connectJetStream` (`jetstream.ts` lines 213-243: `auth` of `none`, `token`, `userpass` or `creds`, `tls: {}` for `tls://` servers, `maxReconnectAttempts: -1`), the `serverUrl` regex, and the secret reader pattern. Options:
  1. **Duplicate** about 40 lines (the connect function, `auth` enum, URL regex) in `kv-nats/src/connect.ts`. Cheapest, matches the "adapters stay independent" rule, and the surface is small. **Recommended for slice 8.**
  2. Move to a new shared workspace package, for example `packages/nats-connect` (like `aws-signing` and `gcp-auth`, which are not adapters), exporting `connectNats(options)`, `NatsAuth`, `natsServerUrl`. Then both adapters depend on it. Do this later if a third consumer appears or the TLS handling grows (client certificates, `tls: { caFile }`). Do not move it into `core`: `core` must stay free of `node:*` and cloud clients (CLAUDE.md layering).
  3. Neither adapter imports the other. The check is `scripts/check-layering.mjs` and `scripts/layering.mjs`.
- Credentials: the same secret binding style as `queue-nats` (`secretDelivery`, one secret binding such as `ERRTRAQ_KV_NATS_CREDENTIALS`, absent for `auth: "none"`). Servers in config (`servers: string[]`), as `queue-nats` does. TLS: `tls://` servers set `tls: {}`; add optional `tlsCaPath` (see K8s design K-D8, mTLS). mTLS and client certs: the queue-nats code has no client-cert option, so none is promised here (verify against the K8s-g work).

### 8.2 Key mapping

- NATS KV key charset is `[-/_=.A-Za-z0-9]+` (verify); keys can't start or end with `.` and can't contain `..`. errtraq keys include `:` (`alert:sent:...`, `alert:freq:...`, `rate:...`, `ingest-rate:...`, `bootstrap:project-id`), `/` (`erasure-suppress/`, `alert/<rule>/...`, `subject-index/`), and arbitrary characters from project, rule and issue ids.
- Encode every key reversibly: keep `[A-Za-z0-9_-]`, map every other UTF-8 byte to `=XX` (hex), and also encode `=`. `/` and `.` are escaped too, so no key can hit the token-separator or empty-token rules. No ambiguity, no collisions, no hashing (a hash would break nothing in `get` but would lose debuggability).
- `RedisKV` validates keys up to 2048 bytes. Escaping triples non-alphanumerics, so the encoded length can exceed NATS's subject limits (verify the max subject length; the bucket name and a prefix also count). Check the encoded length and throw `KVInvalidKeyError` above a conservative bound, and add a contract case with a long key. Empty or non-string keys throw `KVInvalidKeyError`.
- A `keyPrefix` option (as `kv-redis` has) maps to the bucket name suffix or an encoded prefix.

### 8.3 TTL

- Server per-message TTL: NATS 2.11 introduced it (`allow_msg_ttl` on the stream, the `Nats-TTL` header on publish; the minimum is 1 s, the format is seconds or a Go duration, verify). The JS client does not expose it for KV `put`/`create` directly (verify; some versions have `kv.create(key, value, markerTTL)` or a `ttl` option). **Plan: a raw JetStream publish to the KV subject** with headers `Nats-TTL`, `Nats-Expected-Last-Subject-Sequence` (CAS), and the KV operation header, so TTL and CAS work in one request. Verify the publish subject, `max_msgs_per_subject: 1`, `allow_direct`, and `discard` settings of the bucket stream, and that `Nats-TTL` is honoured on a stream created with the KV settings. The bucket is created with `allow_msg_ttl: true` (minimum server 2.11; the test lane runs 2.12.15, per `scripts/test-nats.mjs`).
- Logical expiry for exactness: the TTL header has one-second granularity and the server removes expired messages lazily. The port needs expiry at `ceil(ttlSec * 1000)` ms. So also store the absolute expiry in the payload envelope (for example `e<epochMs>|<value>`; `get` strips it and treats expired as absent), the way `kv-d1` honours logical expiry. The server TTL is then a garbage-collection backstop. Clock skew between processes affects only the exact edge; the contract suite's controllable-clock cases pass through the injected clock, so give `create` a `clock` option as `kv-dynamodb` does (`DynamoKVOptions.clock`).
- `put` replaces the message, so a `put` without `ttlSec` publishes without `Nats-TTL` and without an expiry field: the key becomes permanent, as the port requires.
- Increment keeps the live counter's original expiry: the CAS write carries the original `e` in the envelope and `Nats-TTL` equal to the remaining time (rounded up to a second, minimum 1 s).
- **No `sweepExpired`.** The KV port has none. The server removes expired messages, and reads check logical expiry. Compared with `kv-d1`, no cron hook is needed. An expired key that is still stored is overwritten by the next `create`/`update`.
- Fail early: at `create`, check `nc.info.version` and reject servers older than 2.11 with a clear error (no silent degradation, per CLAUDE.md).
- Alternative for old servers: bucket-level `max_age`. It cannot express per-key TTLs, so it is not offered.

### 8.4 Atomic `increment`

- CAS loop on the key revision:
  1. `get` the entry (value, revision, logical expiry).
  2. Absent or expired: create. A first create uses `Nats-Expected-Last-Subject-Sequence: 0`; replacing an expired-but-present entry uses its revision. The new value is `by`, the expiry is `now + ttl` when `ttlSec` is given.
  3. Live: parse the value as a safe-integer decimal (`/^-?\d+$/`, `Number.isSafeInteger` of the value and of the sum), else throw `InvalidCounterError` without writing. Then `update(revision)` with `value + by`, keeping `e`.
  4. A `wrong last sequence` error means contention: retry.
- Contention: the contract case does 50 parallel increments on one key (`kvContract`, "atomically increments in parallel"). Each round, one writer wins, so a worst-case caller needs about 50 rounds. Use jittered exponential backoff and a time bound `overallTimeoutMs` (the same knob and approach as `kv-dynamodb` and `kv-firestore`), not a fixed attempt count. Throughput on one hot key is roughly 1 / round-trip. This is acceptable for per-bucket rate counters (a key per project and window). Document hot-key limits.
- Alternative: NATS 2.12 added counter streams (`allow_msg_counter`, `Nats-Incr` header; verify). They give server-side atomic increments and need no CAS loop, but their interaction with per-message TTL and with "TTL applies on creation only" is unknown. **Not recommended for v1.** Record it as a follow-up to evaluate after the CAS version is correct.
- `delete`: publish a delete marker (`KV-Operation: DEL`, or `kv.delete`) or purge; `get` of a deleted key returns null. Deleting an absent key succeeds (contract: "delete twice"). `purge` removes history, which `max_msgs_per_subject = 1` already bounds. **History must be 1** so a replaced value does not linger.
- The port needs no other conditional writes. `put` is unconditional last-writer-wins.
- Errors: map `no responders` and timeouts to `KVUnavailableError`, permission violations to `KVAccessDeniedError`, `maximum payload exceeded` to `KVError`. Values are strings, up to the server's `max_payload` (1 MiB default) minus headers. Check the byte length and throw `RangeError`, which `queue-nats` handles by lowering `maxBytes`.

### 8.5 Bucket provisioning

- Follow `queue-nats`'s `provision: true` (create when absent, never modify an existing stream; with `provision: false`, only bind). Config: `servers`, `bucket` (default `<prefix>_kv`), `auth`, `secretDelivery`, `provision`, `storage` (`file` or `memory`), `replicas` (1 to 5), `overallTimeoutMs`, `requestTimeoutMs`, `tlsCaPath`. A bucket whose settings differ from the config is a configuration error to report, not to adopt (as `ensureConsumer` does for `max_ack_pending`).
- Durability depends on `storage` and `replicas`: `file` with R3 survives restarts. `memory` loses the erasure list on restart (document, and consider rejecting `memory` when erasure is configured).

### 8.6 Platforms

- Standalone and Kubernetes provide `long-lived-process`. Declare `requires: ["long-lived-process"]` in v1, so Lambda and Cloud Run are **rejected at validation** with the existing message ("Platform does not provide long-lived-process", `stack-validation.ts` line 2078). This is how `queue-nats` is restricted and keeps the first slice within the platforms the owner named.
- A KV client does not truly need a long-lived process: a short NATS connection from Lambda or Cloud Run works if a NATS server is reachable (there is no managed NATS on AWS or GCP; the operator would host it, for example on EC2, or use Synadia Cloud, verify). So **open decision (section 14, item 7)**: relax to allow function compute when the operator declares reachability, with the same VPC attach rules as the Redis backends (and a `networkRequired` flag). Not in v1.
- Workers are rejected by `runtimes: ["node"]`.

### 8.7 Infra descriptor

- No managed NATS exists on AWS or GCP, so no Terraform module: `module: { provider: "local", component: "kv-nats", outputs: {} }`, `existing: {}`, `resources: { primary: "external" }`, `capabilities` read/write/delete with `primary: null` (the same shape as `queue-nats` and the Redis secret mode), and a secret binding only when `auth` is not `none`.
- Kubernetes: the Helm chart already has `nats:` and `valkey:` values (`infra/helm/errtraq/values.yaml`, lines 44-46), and `queue-nats` runs against the chart's NATS. A `kv-nats` selection reuses that server and the stream-style binding (`ERRTRAQ_KV_NATS_BUCKET`, an env binding on every role that holds a KV grant, so binding-presence validation sees the use, as `natsStreamBinding` does). A chart change is only needed if JetStream must be enabled with the settings the bucket needs. Check the chart's NATS values (`jetstream.enabled`, a file store with a PVC) in the Kubernetes slice.
- Authorization: `adapterAuthorization: "secret-binding"` only when a secret exists; for `auth: "none"` follow `queue-nats` (K-D8: `none` is accepted, and the NetworkPolicy is the only barrier). Add a stack test.

### 8.8 Tests

- Default `pnpm test` (no daemon): a fake JetStream KV transport, as `queue-nats/src/fake.testing.ts` does for the queue, behind a small `KvTransport` interface (`get`, `publishWithExpectedSeq`, `delete`). Run `kvContract(...)` from `packages/testing` against `NatsKV` over the fake, with an injectable clock so the TTL cases can run. Unit tests cover key encoding round trips and collisions, the envelope and logical expiry, CAS retry and backoff, the `InvalidCounterError` bounds, and the server-version check.
- Opt-in lane: extend `scripts/test-nats.mjs` (it already starts `nats:2.12.15-alpine` with `-js`) or add `kv.contract.nats.test.ts` selected by the same `ERRTRAQ_TEST_NATS`-style variable; check how `contract.nats.test.ts` in `queue-nats` gets its URL. Real-time TTL cases (as in `contract.redis.test.ts`): `kvContract(factory, { skip: { ttl: true } })` plus real-time expiry, the creation-only TTL on increment, `put` clearing a TTL, 50 parallel increments, and a restart case if the lane allows it.
- Stack tests: validation accepts standalone and Kubernetes; rejects Lambda, Cloud Run and Workers.
- Tests for the `check-layering` rule (no import of `queue-nats`).

## 9. Platform changes summary

| Platform | Change |
|---|---|
| `aws-lambda` | Per-function `vpc` flag in the `functions` input; accept `output()` references for `vpcSubnetIds` and `vpcSecurityGroupIds` (option A); set the flag from KV grants. |
| `lambda-app` module | `vpc` attribute per function (default `true` when VPC set); condition `vpc_config` and the ENI policy on it; fix the policy-size precondition. |
| `cloud-run` | Per-function `vpc` flag; `vpc` config accepts references; keep per-role `vpcEgress`. Add `case "kv-redis"` in `gcpHostBindings` (`auth.ts`). |
| `cloud-run-app` module | Per-service `vpc_access` conditional on the flag. |
| `cloudflare` (Workers) | Nothing; rejected by runtime. |
| `standalone`, `kubernetes` | Plain URL stays. `kv-nats` is available there; Helm already ships Valkey and NATS. |

## 10. Test plan (Redis-protocol backends)

- Unit (default lane): token-provider tests with fake clocks and credentials (`signElastiCacheAuthToken` golden vectors with injected `datetime`, as `packages/aws-signing/src/index.test.ts` does for RDS); `StreamingCredentialsProvider` pushes before expiry, with a fake `MetadataTokenSource`; transport tests with a fake `TcpClientLike` and a fake cluster client: reconnect gets a fresh token, a connection older than `connectionMaxAgeMs` is recycled, the command key is routed, no multi-key command exists; stack tests for config exclusivity and Workers rejection; `stack.test.ts` additions for descriptor shape and policy outputs.
- Contract: the existing `pnpm test:redis` lane (`scripts/test-redis.mjs`, Valkey container) runs `kvContract` over the `tcp` transport. Add a second case for the cluster client against a Valkey container started in cluster mode (verify the lane can start one; otherwise a single-shard `cluster-enabled yes` instance), and a case with TLS and password auth (an `AUTH` provider returning a fixed token) so the credential path runs end to end locally. IAM itself cannot run locally.
- `infra-gen` snapshots: new roots in `scripts/infra-roots.mjs`: `elasticache-created`, `elasticache-operator-vpc`, `elasticache-existing` and `memorystore-*` variants, then regenerate snapshots (`stacks/__snapshots__`). Each asserts the per-function VPC input for KV-holding roles only and the policy ARNs.
- `terraform validate` and `terraform test` through `pnpm infra:validate`: a `tests/contract.tftest.hcl` per module with `mock_provider`: policies name exactly the cache and user ARNs and contain no `*`; all-or-none network inputs; the `access_string`; ECPU caps.
- `pnpm infra:mutate`: entries in `scripts/infra-mutations.json` for each module, in the style of `lambda-vpc-no-eni-create` and `run-vpc-egress` (the file's format: `id`, `module`, `file`, `find`, `replace`). Mutations to cover: widen the Connect resource to `*`, drop the user ARN, drop the server-SG ingress restriction, swap the egress mode, drop `authentication_mode iam`, flip `transit_encryption`, and make the per-function `vpc` flag always true.
- Infra security contract: extend `scripts/infra-security-contract.mjs` (and its test) with checks that the cache is not publicly reachable, the server SG admits only the client SG, TLS is on, IAM auth is required, and deletion protection follows `protection`.
- Docs: new pages under `docs/content/docs/aws/` (for example `elasticache.mdx`, `memorydb.mdx`) and `docs/content/docs/gcp/` (`memorystore.mdx`); update `docs/content/docs/adapters/`, `stack-config/platforms.mdx`, ARCHITECTURE.md (the "Small ports" `kv-redis` paragraph, the Lambda networking sentence in the stack-configuration section, and the Google Cloud platform paragraph), `infra/modules/{aws,google}/README.md`, `.agents-docs/COST_ESTIMATE.md`, and the TODO entry at line 370. If a Chinese or Japanese locale tree exists, sync it with the `translate-documents` skill.

## 11. Cost notes (orders of magnitude, verify before publishing)

- ElastiCache Serverless Valkey: small steady stacks cost single-digit to low double-digit USD per month; the `ecpu_per_second` and data caps bound the worst case. NAT gateway, if enabled, costs about 32 USD per month per AZ plus data, usually more than the cache. Interface endpoints are about 7 USD per month per AZ each.
- MemoryDB: a minimal durable multi-AZ cluster (one shard, one replica, two small nodes) costs several tens of USD per month, plus data-written charges.
- Memorystore for Valkey: billed per node-hour by node type and shard count; the smallest shard is a continuously running instance, and replica count doubles it. The PSC endpoint has a small forwarding-rule cost. Cloud NAT, if added, has an hourly fee.
- NATS: no cloud charge; the server runs where the operator puts it.
- Add a row to `COST_ESTIMATE.md`.

## 12. Slices, file lists, and overlap with the other session

At the time of checking, **no tracked file is modified** (`git status --short` empty), so there is no overlap now. The files the other session (per-role DB users, token issuer, Kubernetes) is most likely to touch next are marked **[hot]**. Do the slices in the order below, re-check `git status --short` before each, and prefer additive new files first.

**Slice 1: `signElastiCacheAuthToken` and credential providers (smallest useful; no infra)**
- New: `packages/kv-redis/src/iam.ts` is under `packages/adapters/kv-redis/src/iam.ts`, `iam.test.ts`.
- Edit: `packages/aws-signing/src/index.ts` and `index.test.ts`; `packages/adapters/kv-redis/src/tcp.ts` (provider, cluster client, `keyOf`, recycle), `tcp.test.ts`, `stack.ts` (config `iam`, `tls`, `host`, `port`).
- Contract: extend `contract.redis.test.ts` for the password-provider and cluster cases; `scripts/test-redis.mjs` for the TLS or cluster container.
- Overlap: none expected (kv-redis is stable). `stacks/kubernetes*.ts` import `redisKv` but are not edited. **[hot]** only if the Kubernetes session edits kv-redis for its Valkey chart.

**Slice 2: ElastiCache (created module, operator VPC, existing endpoint)**
- New: `infra/modules/aws/elasticache/*`, `infra/modules/aws/elasticache-iam-access/*`, `packages/adapters/kv-redis/src/elasticache.ts` (descriptor, `elasticacheKv`), `elasticache.test.ts`, `stacks/aws-elasticache.ts` (operator VPC variables, like `aws-postgres-iam-roles.ts`), the docs page.
- Edit: `packages/adapters/kv-redis/package.json` (exports), `infra/modules/aws/output-shapes.json`, `scripts/infra-shapes.mjs`, `scripts/infra-roots.mjs` **[hot]**, `scripts/infra-mutations.json` **[hot]**, `scripts/infra-security-contract.mjs`, `scripts/infra-validate.mjs` (module list, if enumerated), `infra/modules/aws/README.md`, `stacks/__snapshots__` (new snapshots), `ARCHITECTURE.md`, `.agents-docs/TODO.md`.
- Works only with a platform-wide VPC (all Lambdas attached) until slice 3. That is acceptable and matches the Postgres stacks.

**Slice 3: per-function VPC attach and created network (AWS)**
- New: `infra/modules/aws/private-network/*`.
- Edit: `infra/modules/aws/lambda-app/{main,variables}.tf` and `tests/contract.tftest.hcl` **[hot: per-role DB users and the token issuer both touch lambda-app]**, `packages/platforms/aws-lambda/src/stack.ts` **[hot]** and its tests, `packages/core/src/stack-model.ts`, `stack-schema.ts`, `stack-validation.ts` **[hot]** (accept `output()` in `infrastructureConfigReferences`), `.agents-docs/INFRA_MODEL.md`, `scripts/infra-roots.mjs` and `infra-mutations.json` **[hot]**, the `elasticache` module's `network` input.
- This is the riskiest slice for conflicts. Sequence it after the other session commits its `lambda-app` and `stack-validation.ts` changes, or coordinate through `main`.

**Slice 4: Memorystore for Valkey on Cloud Run (operator network first)**
- New: `infra/modules/google/memorystore/*`, `infra/modules/google/memorystore-iam-access/*`, `packages/adapters/kv-redis/src/memorystore.ts`, `stacks/gcp-memorystore.ts`, docs page.
- Edit: `packages/platforms/cloud-run/src/auth.ts` (the `kv-redis` host binding), `output-shapes.json` (google), `scripts/infra-gcp-roots.mjs`, `infra-mutations.json` **[hot]**, `stacks/gcp.test.ts` and `gcp-modules.test.ts`.
- Overlap: `packages/platforms/cloud-run/src/stack.ts` is not touched in this slice.

**Slice 5: Cloud Run per-function VPC flag and created GCP network**
- New: `infra/modules/google/private-network/*`.
- Edit: `infra/modules/google/cloud-run-app/{main,variables}.tf` and tests, `packages/platforms/cloud-run/src/stack.ts` **[hot: per-role DB users touch Cloud Run IAM database users]**, `stack-validation.ts` **[hot]** if not already done in slice 3.

**Slice 6: per-role ElastiCache users**
- Edit: the `elasticache` module (`role_users`), `elasticache.ts` descriptor (`rolePolicies`, `dedicatedTo`), tests. It follows the per-role DB user work, so reuse whatever mechanism lands there. **[hot]** `postgres-stack.ts` and `packages/core` descriptor fields (`rolePolicies`, `dedicatedTo`) if the other session changes them.

**Slice 7: Amazon MemoryDB**
- New: `infra/modules/aws/memorydb/*`, `memorydb-iam-access/*`, `packages/adapters/kv-redis/src/memorydb.ts`, `stacks/aws-memorydb.ts`, docs page.
- Edit: `aws-signing` (service name parameter, if not done in slice 1), `package.json` exports, `infra-roots.mjs` **[hot]**, `infra-mutations.json` **[hot]**, `private-network` reuse.
- Depends on slices 2 and 3.

**Slice 8: `kv-nats` adapter (independent; can run in parallel with 1-7)**
- New: all of `packages/adapters/kv-nats/*` (`package.json`, `tsconfig.json`, `src/{stack,connect,kv,fake.testing,index}.ts` and tests, `contract.nats.test.ts`), the `pnpm-workspace` entry, the root `package.json` dependency line (next to `@moriyoshi/errtraq-queue-nats` at line 75).
- Edit: `scripts/test-nats.mjs` or a second lane (**check it is not changing for the Kubernetes work**), `packages/cli` or the adapter registry if adapters are enumerated (grep for `queue-nats` registrations before starting), `scripts/check-layering.mjs`, `scripts/adapter-stack-check.ts`, `docs/content/docs/adapters/`, `ARCHITECTURE.md` (the small-ports KV list).
- Overlap: `packages/adapters/queue-nats/*` (the Kubernetes session's grouped delivery work; do not edit; duplicate the connect code), `infra/helm/errtraq/*` and `packages/platforms/kubernetes/*` **[hot]** if a chart tweak is needed (do it in a later sub-slice 8b: Helm JetStream settings and a `stacks/kubernetes-nats-kv.ts` variant).

**Slice 9: docs, cost, and the real-account verification runbook** (`.agents-docs/ELASTICACHE_MEMORYSTORE_RUN_PLAN.md` or similar), and a TODO.md update. Last.

## 13. Unverified facts that need an owner-run real-account check

AWS:
1. ElastiCache Serverless IAM auth: the token host and `ResourceType=ServerlessCache`, the scheme to strip, the `elasticache:Connect` ARNs (`serverlesscache` and `user`), `user_id == user_name`, TLS required, and the 12 h connection cap with re-AUTH behaviour.
2. The default-user requirement in the user group, and ACL string semantics for `EVAL` (script-internal commands and key patterns) on serverless.
3. Whether a non-cluster `createClient` works against the Serverless endpoint, and whether `createCluster` works through the proxy.
4. `PEXPIRE ... NX` (7.0) and `EVAL` support on Serverless, MemoryDB and Memorystore.
5. Certificate hostname checks on the endpoint DNS name (and refusal for an IP).
6. Eviction behaviour of Serverless under memory pressure; the Valkey data minimum and prices.
7. MemoryDB: IAM auth support per engine version, the token format (`memorydb` service, no `ResourceType`), `memorydb:Connect` ARNs, ACL requirements, `tls_enabled` default, default `maxmemory-policy`, and prices.
8. Lambda in a VPC with a cache: cold start cost, a frozen connection after thaw (does the first command fail?), NAT or endpoints needed by the `api` and `consumer` roles; the notifier excluded from the VPC reaching the internet.
9. Created and operator VPC modes for the cache end to end (as M3h run 3 did for RDS).

GCP:
10. `google_memorystore_instance` arguments (`authorization_mode = IAM_AUTH`, `desired_auto_created_endpoints`, `transit_encryption_mode`), the service connection policy requirements and uniqueness, and the endpoint attribute that carries the discovery address.
11. The role `roles/memorystore.dbConnectionUser`: name, IAM-condition support, resource type string; the AUTH username and the token scope; whether a connection survives token expiry, or needs re-AUTH, and the connection lifetime.
12. CA delivery, and whether TLS to a PSC IP verifies (IP SAN or `servername`).
13. Cloud Run Direct VPC egress reaching the PSC endpoint with `private-ranges-only`; the subnet sizing and IP headroom.

NATS:
14. NATS 2.11 per-message TTL (`allow_msg_ttl`, `Nats-TTL`, units, minimum) on a KV-shaped stream and how `@nats-io/jetstream` 3.5.0 (or `@nats-io/kv`) exposes it for KV writes; the KV key charset and length limits; the KV stream settings required for raw publishes; the 2.12 counter streams.
15. CAS error codes for `Nats-Expected-Last-Subject-Sequence`, and behaviour of an expired but still stored message under CAS.

## 14. Owner decisions still open

1. **Cluster client for ElastiCache Serverless.** Always `createCluster`, or `createClient` when the endpoint is the serverless proxy (verify first)? The design assumes the cluster client everywhere.
2. **Endpoint auto-detection.** `cluster: "auto"` versus explicit config. The design defaults to `true` for IAM providers.
3. **Created-network wiring.** Option A (accept `output()` in `infrastructureConfigReferences`, small core change) or option B (descriptor `network` contribution). Recommended: A.
4. **Per-role granularity.** Ship ElastiCache with one shared user (slice 2) and per-role users later (slice 6), or per-role from the start? Memorystore has none either way.
5. **ElastiCache and erasure.** Warn, or reject, ElastiCache Serverless as the KV when the stack has a `subjectIndex` or erasure (durability, section 7)? Recommendation: warn in validation and recommend MemoryDB.
6. **NAT.** Does `private-network` create a NAT by default (cost) or leave it to the operator (`nat = false` default, documented)? Recommended: off by default.
7. **`kv-nats` on function compute.** Reject in v1 (`requires: ["long-lived-process"]`), or allow with an operator-declared reachable NATS and a VPC flag?
8. **`kv-nats` shared connect code.** Duplicate (recommended) or extract a `packages/nats-connect` workspace package now.
9. **`kv-nats` counters.** CAS only in v1, or evaluate NATS 2.12 counter streams first? Minimum server version: 2.11 (TTL) or 2.12 (matches the test lane).
10. **New dependency.** Is `@nats-io/kv` (if it exists as a separate package, verify) acceptable, or use raw JetStream streams only?
11. **Memorystore CA delivery.** A Terraform output written to an env binding or a file path, or the operator supplies a PEM?
12. **Real-account runs.** Which of AWS (ElastiCache, MemoryDB) and GCP (Memorystore) the owner wants verified first, and the budget; the runbook is slice 9.

### Critical Files for Implementation
- /Users/moriyoshi/Source/errtraq/packages/adapters/kv-redis/src/tcp.ts
- /Users/moriyoshi/Source/errtraq/packages/adapters/kv-redis/src/stack.ts
- /Users/moriyoshi/Source/errtraq/packages/aws-signing/src/index.ts
- /Users/moriyoshi/Source/errtraq/infra/modules/aws/lambda-app/main.tf
- /Users/moriyoshi/Source/errtraq/packages/adapters/queue-nats/src/jetstream.ts
## 15. Owner decisions (2026-12-01)

- **NAT:** off by default (`nat = false`). Only KV-using roles join the VPC, and the notifier stays outside. The docs warn where it matters: the network module README, the platform docs pages and ARCHITECTURE.md. A VPC-attached function has no internet egress without NAT or endpoints, which affects alert webhooks, OIDC / JWKS fetches and any external API.
- **Durability, which replaces open decision 5:**
  - KV uses split into two groups with separate configuration. The **durable** group holds erasure, the subject index and counters; the classification of every KV key family is part of the slice. The other group (caches, throttles and similar) can live on any backend.
  - Each KV backend declares whether it persists. Validation **warns** when a non-persistent backend (for example ElastiCache Serverless, or `kv-memory`) serves the durable group.
  - This is a core model change: a KV purpose or second selection, the requirement rows, and the validation. It is its own slice, sequenced around the other session's hot core files.
- **`kv-nats` on function compute:** allowed when the operator declares a reachable NATS server, which replaces open decision 7. It covers Lambda and Cloud Run with the VPC flag; Workers is still rejected.
- **Per-role ElastiCache users:** a later slice, as recommended (slice 6).
- **Remaining open decisions, taken as recommended:**
  - the cluster client everywhere (1);
  - `cluster` defaulting to on for the IAM providers (2);
  - created-network wiring option A, `output()` in `infrastructureConfigReferences` (3);
  - duplicated NATS connect code (8);
  - CAS counters with a minimum NATS server of 2.11 (9);
  - raw JetStream with no new dependency (10);
  - the Memorystore CA as a Terraform output delivered to the function (11);
  - real-account runs after the slices land, with the runbook in slice 9 (12).
- **Stack examples (owner, 2026-12-01):**
  - Every slice that adds or changes a stack selection also adds example stack configuration files under `stacks/`, with tests in the style of `stacks/*.test.ts` (validation, plus generated-infra snapshots where infra is generated).
  - ElastiCache: an operator-VPC and a created-VPC variant.
  - Memorystore: an operator network, and a created network once slice 5 lands.
  - MemoryDB.
  - kv-nats: standalone and a function platform with a reachable server.
  - The durable-KV group: a stack that splits the two groups across backends.

## 16. Durable-KV group (design)

Implements the owner decision in section 15: KV uses split into a **durable** group and a **volatile** group with separate configuration, each backend declares whether it persists, and validation warns when a non-persistent backend serves the durable group. This section was written before the code; deviations are noted in the final report.

### 16.1 Key families and their group

Survey of every KV consumer in `packages/core/src`, `packages/http/src` and the platforms. "Counters" means a counter that must not reset (a monotonic id source), as opposed to a rate-limit window counter whose value expires by design.

| Prefix | File | Holds | Consequence of loss | Group | Why |
| --- | --- | --- | --- | --- | --- |
| `erasure-suppress/` | `erasure.ts` | the suppression list: subject-key digest to `{requestedAt, erasureId}` | a delivery for an erased subject is indexed again and persisted (a compliance failure) until the ledger re-publishes | durable | correctness of end-user erasure; it must outlive a cache flush or restart |
| `erasure-drain/` | `erasure.ts` | per-project drain markers while the erasure worker drains in-flight deliveries | the worker may declare a drain complete too early, so a late delivery escapes the purge | durable | the same erasure guarantee |
| `bootstrap:project-id` | `bootstrap.ts` | the monotonic project id counter (the one "must not reset" counter) | ids restart; the allocation loop probes `store.projects.get` and skips taken ids, so it self-heals at O(n) probes, never a duplicate | durable | a counter; cheap to keep durable, expensive to explain when reset |
| `bootstrap/<name>` | `packages/platforms/{cloudflare,kubernetes}/src/bootstrap.ts` (`kvBootstrapVault`) | the DSN document the bootstrap job publishes | the next bootstrap run re-creates the same deterministic document (convergent claim) | durable | it rides the bootstrap role, which holds one KV selection; losing it forces a re-run and invalidates nothing |
| `ingest-rate:<keyId>:<bucket>` | `ingest.ts` | fixed-window request counter per DSN key | the window restarts, so a burst may exceed the limit once | volatile | a throttle; expires by design (`ttlSec` of two windows) |
| `rate:issue:*` | `rate-rejection.ts` | per-issue fixed-window counters | the window restarts | volatile | a throttle |
| `rate:dropped:*` | `rate-rejection.ts` | per-issue dropped-event count read by the API | the dropped count under-reports for one window | volatile | informational, window-bound |
| `rate:charged:*` | `rate-rejection.ts` | idempotency markers so a redelivery is not charged twice | a redelivery inside the window is charged twice | volatile | bounded by the window |
| `rate:outcome:*` | `rate-rejection.ts` | the cached admit or reject decision of a delivery | a redelivery recomputes the decision | volatile | a cache |
| `alert:sent:*` | `alerts.ts` | throttle marker per rule and issue | a duplicate alert inside the throttle window | volatile | a throttle |
| `alert:freq:*` | `alerts.ts` | frequency-trigger window counter | the count restarts, so a frequency alert fires late | volatile | window-bound counter |
| `errtraq/ready` | `packages/platforms/kubernetes/src/app.ts` | a readiness probe `get` (never written) | none | volatile | probe only; the probe also checks the durable instance when distinct |

The subject index itself is not in KV (it is Parquet in the blob store plus ledger rows in `store.meta`); what the "subject index" feature puts in KV is the suppression list and the drain markers, which are the two erasure rows above. The DSN-key cache named in older docs does not exist in KV. A guard test in core (`kv-groups.test.ts`) pins the table: every family has a prefix builder and a group, so a new family must be classified.

### 16.2 Stack-config shape

An optional second selection slot **`durableKv`** next to `kv` (camelCase like `subjectIndex`, `rateRejection`; a top-level `AdapterSelection` of manifest kind `kv`).

- `durableKv` absent: the durable group is served by the **active store** (`store.kv`, see 16.8), not by `kv`. This default was changed by the owner on 2026-12-01 (the first design, `durableKv ?? kv`, shipped in commit e846700): every active store is persistent, so the default needs no persistence warning and no second backend.
- `durableKv` present: durable families live there; every other family stays on `kv`.
- Terraform module name `durable_kv` (the `moduleName(path)` of `durableKv`; a camelCase path segment is snake-cased only for this slot, so no existing module is renamed). References are `output("durableKv", "<name>")`.
- Slot to kind: `selections()` keys it as `durableKv`; the slot check that `manifest.kind === path` accepts `durableKv` for kind `kv`; a child of it is `durableKv.<child>`.

### 16.3 Persistence declaration

A manifest capability `capabilities.kvPersistence: "persistent" | "volatile" | "unknown"`, set per selection (a selection builds its own manifest copy, as `elasticacheKv` and `natsKv` already do for `authorizationScope`). It is optional in `requiredCapabilities.kv` (an invalid value is an error; an absent value is read as `unknown`), so out-of-tree and test adapters keep working.

| Selection | `kvPersistence` | Reason |
| --- | --- | --- |
| `kv-memory` | volatile | process memory |
| `kv-dynamodb` | persistent | DynamoDB table |
| `kv-firestore` | persistent | Firestore |
| `kv-d1` | persistent | D1 (SQLite, durable, strongly consistent). Note: errtraq's Cloudflare KV port is D1, not Workers KV; Workers KV is eventually consistent (a suppression written in one location can be read stale elsewhere for up to about a minute), which is not acceptable for erasure and is not implemented, so the question does not arise |
| `kv-redis` `elasticacheKv` | volatile | ElastiCache Serverless is a cache: no append-only log, snapshots only on a schedule |
| `kv-redis` `memorydbKv` | persistent | MemoryDB's Multi-AZ transaction log |
| `kv-redis` `memorystoreKv` | volatile | Memorystore for Valkey is created without RDB or AOF persistence here; the persistence settings of the instance are not configurable through this selection (follow-up if the owner wants it) |
| `kv-redis` plain `redisKv` (Upstash, Valkey or Redis anywhere) | unknown | the operator's server decides (Upstash persists; a bare Redis may not); treated as non-persistent with a distinct warning wording |
| `kv-nats` | persistent when `storage: "file"` (default), volatile when `"memory"` | the JetStream storage type |

### 16.4 Validation warning

There is no warning channel today (`validateStack` returns errors only). The smallest addition: `stackWarnings(stack): StackValidationIssue[]` exported from core next to `validateStack`, a pure function over a resolved stack, and the CLI (`loadStack` in `bin.ts`) prints each as `Warning: <path>: <message>` on stderr. Errors stay errors; warnings never fail validation.

Rule (amended 2026-12-01): without `durableKv` the store serves the group and there is nothing to warn about. Only an explicit `durableKv` is checked, and the original rule below applies to it alone, with `effective = durableKv`.
- `kvPersistence` of `effective` is `volatile` or `unknown`: warn at path `durableKv`.
- (Superseded: the `kv` fallback and its `subjectIndex` condition are gone. Originally, without `durableKv` and without `subjectIndex`, the only durable families are the project id counter (self-healing) and the convergent bootstrap vault, so no warning (a stack with ElastiCache and no erasure is not noisy). Determined, not guessed: erasure is a stack feature (`subjectIndex`), and the bootstrap families cannot lose data.)

### 16.5 Runtime wiring

- Core consumers keep a single `kv: KV` option each. The platform decides which instance to pass. A helper `durableKvOf(adapters)` in core returns `adapters.durableKv ?? adapters.store?.kv` (amended 2026-12-01; it first fell back to `adapters.kv`). Volatile consumers (ingest, rate rejection, alerts, API throttles) keep `adapters.kv`; durable consumers (`createSubjectRuntime`, `createErasureHost`, `bootstrapProject`, `kvBootstrapVault`) get the durable instance. No port or contract changes.
- A function holds a selection only if one of its roles has a row for it, so a durable-only function (the archive role, a bootstrap function) receives `adapters.durableKv` and no `adapters.kv`. Platforms therefore resolve the durable instance by `durableKvOf`, never require `adapters.kv` for a durable-only role.
- Instance delivery: the generated entries and `constructDeployedPlan` build `adapters` as `Object.fromEntries(kinds)`, keyed by kind. `kinds` is now keyed by the top-level selection path (equal to the kind for every existing slot), so `durableKv` is its own key. `constructStack` (standalone, `errtraq dev`) did `dependencies[kind] = adapter`; it now keys by the top-level path, and the standalone `Bindings` gains an optional `durableKv`.
- Requirement rows: `PortRequirement` gets `group?: "durable"`; `accessRequirements` maps a durable kv row to selection `durableKv` when that slot exists and, since 2026-12-01, to the `store` selection otherwise (capability `read` and `write` unchanged, a durable `delete` becomes the store's `metadata-delete`); see 16.8. Durable rows: every erasure kv row, and the bootstrap role's kv rows.
- Sweeping: Cloudflare `scheduled` sweeps an expiring KV (`kv-d1`); it now sweeps both instances when they differ.

### 16.6 Collisions

- Environment bindings: bindings are named by the adapter (`ERRTRAQ_KV_REDIS_HOST`, `ERRTRAQ_KV_TABLE`, `ERRTRAQ_KV_DATABASE`, `ERRTRAQ_KV_D1`, `ERRTRAQ_KV_NATS_BUCKET`, `ERRTRAQ_KV_NATS_CREDENTIALS`, `ERRTRAQ_KV_REDIS_SECRET`...), and validation already rejects a duplicate binding name in one function (`Duplicate binding ... in function`). Two selections of the same adapter family in both slots would deliver the same names with different values. **v1 decision**: reject it up front with a clear error at `durableKv` (`kv and durableKv both deliver binding <NAME>; use different adapters`), computed from the two descriptors' binding names. So `kv` on ElastiCache with `durableKv` on MemoryDB (both `kv-redis`) is not supported in v1 (a follow-up could prefix the binding names with the slot); ElastiCache or Memorystore with DynamoDB, Firestore or D1 is. `kv-memory` has no bindings and is allowed in both slots.
- Terraform: module key `kv` versus `durable_kv`; `output("kv", ...)` references are unchanged and `output("durableKv", ...)` is the new form. The existing module-name collision check covers any clash.
- IAM: grants and policies derive from the selection path, so the function's inline policies list both modules' `policies` outputs. The inline policy budget of a per-topic role is the one thing to watch (consumer and cron roles gain one more policy when both slots are in use).

### 16.7 Examples and docs

`stacks/aws-elasticache-durable.ts` (ElastiCache for the volatile group, DynamoDB for the durable group, with `subjectIndex`), a Cloud Run variant `stacks/gcp-memorystore-durable.ts` (Memorystore plus Firestore), and a deliberately volatile `stacks/aws-elasticache-erasure-warning.ts` is not added (the warning is tested inline). Tests: `stacks/durable-kv.test.ts` (validation, warnings, snapshot). Docs: the stack-config page, the ElastiCache and Memorystore pages, ARCHITECTURE.md (Small ports) and `.agents-docs/INFRA_MODEL.md`.

### 16.8 The durable group defaults to the active store (amendment, 2026-12-01)

Decision of the owner: when `durableKv` is absent, the durable group is served by the active store, because every active store is persistent. `durableKv` stays an explicit override (for example to put the group on MemoryDB while the store is something else).

- **Port.** `ActiveStore.kv: KV` is a durable KV facet with the same `KV` contract as the KV adapters (`increment`, `get`, `put`, `delete`, TTL on creation, `InvalidCounterError`). The `activeStoreContract` runs `kvContract` against `store.kv` (the TTL cases when the factory supplies a clock). Implementations, each duplicating the semantics of the matching KV adapter rather than importing it:
  - `store-sql` on Postgres, MySQL and Node SQLite: table `kv_entries (pk, value, expires_at)` (epoch milliseconds, indexed), schema version 9; `increment` runs in a transaction under the dialect's lock for the key (`lock`: advisory lock, lock-row bucket, or `begin immediate`); every write sweeps up to 16 expired rows.
  - `store-sql` on D1 and libSQL: the same table, written through the batch API with the guarded single-statement upsert of `kv-d1`.
  - `store-dynamodb`: items `PK = KV|<key>`, `SK = DATA` in the store table; `value`, `revision`, `counter`, `counterActive`, `expiresMs`, and `ttlEpoch` (the table's TTL attribute, so DynamoDB removes expired items); increment is a revision-guarded `UpdateItem` with an atomic `ADD` on the counter.
  - `store-firestore`: documents `kv/{key}` with `v`, `n`, `expireAt`; increment is one transaction; the store module gains a TTL policy on `kv/expireAt`.
  - `packages/testing` `MemoryActiveStore`: a `MemoryKV` on the store's clock.
- **Rows.** A `group: "durable"` row maps to `durableKv` when present, else to `store` with the same capability, except `delete`, which maps to the store's **`kv-delete`** capability. `kv-delete` is optional on a store descriptor; a store that does not declare it falls back to `metadata-delete` (wider: it also covers the other metadata deletes), so an adapter that can scope the delete should declare it. Per store:
  - DynamoDB: a `kv-delete` policy output (`dynamodb:DeleteItem`, leading keys `KV|*` with the `Null` guard) in `infra/modules/aws/dynamodb`; `metadata-delete` keeps its original eight prefixes. Baseline: before the durable default the `archive` role held no store `metadata-delete` (its drain-marker delete went to the `kv` selection; only `api` and `cron` held it), so with `kv-delete` it gains nothing beyond a delete on `KV|*` items. Without it the archive role would have gained delete on org slugs, API keys and the rest.
  - Firestore: nothing new is declared, the fallback applies. `metadata-delete` and `delete` are the same database-wide custom role (Firestore IAM conditions here are on the database resource only, so a delete cannot be scoped to the `kv` collection), and the archive role already held `delete`, so the fallback widens nothing.
  - SQL (Postgres, MySQL, SQLite, libSQL, D1): `kv-delete` is declared next to `metadata-delete` (`{ primary: null }`; for IAM-mode Postgres the write policy, `rds-db:connect`, like `metadata-delete`). The real grant is the per-role table privileges in `postgres-roles.ts`: `kv_entries` is `FULL` for api and the erasure host (`archive`, or `cron` without an archive), `SELECT` for consumer and record, and no role gained a privilege on any other table. The functions holding durable rows (api, consumer, record, cron, archive, bootstrap) all hold the store already, so the move adds no new store read or write.
- **Gating.** Because every function holds the store, the adapters alone no longer tell which function builds the subject runtime. The platforms now gate on roles: the roles that use erasure (`api`, `consumer`, `record`, `archive`) and the cron role of a stack without an archive.
- **`kvMigratedByBootstrap`** (kv-d1 only): kept and no longer conditional on `durableKv`. The durable rows that used to be the bootstrap role's `kv` rows now go to the store or `durableKv`, so the volatile kv-d1 would otherwise lose the schema migration only the bootstrap Worker runs; the special case re-adds the bootstrap `kv` read and write for it. The Cloudflare bootstrap Worker takes `durableKv ?? store.kv` as the durable instance and `kv` as the volatile one it migrates.
- **Warnings.** `stackWarnings` checks `durableKv` only.
- **Deployed-stack migration.** The durable keys a stack wrote to `kv` before this change are not migrated. Nothing is in production; a deployed stack that had erasure data in `kv` would lose it from the point of view of the new code (the suppression list starts empty and the project id counter restarts, which the allocator tolerates). Run erasure to completion, or copy the `erasure-*` keys, before switching such a stack.
