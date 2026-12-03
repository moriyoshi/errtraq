# Managed KV (kv-redis, ElastiCache, MemoryDB, Memorystore), the Durable KV Group, and the Real-Account Runs A to D

## Summary

`kv-redis` is the Redis-protocol KV adapter (REST or TCP, with IAM credential providers and a cluster client). On top of it sit the managed-service stack forms (ElastiCache Serverless, MemoryDB, Memorystore for Valkey), stack-created VPCs and per-function VPC attach, per-role cache users, and a split of KV keys into a durable and a volatile group (the durable group now defaults to the active store). Four owner-run real-account runs (A ElastiCache, B MemoryDB, C Memorystore, D kv-nats on Lambda) confirmed the designs and produced fixes. Plans: [`../KV_MANAGED_PLAN.md`](../KV_MANAGED_PLAN.md) and [`../KV_MANAGED_RUN_PLAN.md`](../KV_MANAGED_RUN_PLAN.md); architecture in [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md). Run discipline and billed costs are in [real-account-run-discipline.md](real-account-run-discipline.md); kv-nats in [queue-nats-and-kv-nats.md](queue-nats-and-kv-nats.md).

## Key Facts

- `kv-redis` is one `RedisKV` over a one-method transport: REST over fetch (Upstash-compatible, runtimes `node` and `workers`) and TCP through node-redis 6.4.0 (Node only, separate `./tcp` entry so Workers bundles never import it).
- `increment` is one `EVAL` (guard, `INCRBY`, `PEXPIRE ... NX`), not `MULTI`. `PEXPIRE ... NX` needs Redis 7.0 or Valkey 7.2. REST requests are never retried (a retried increment could double count).
- **Durable group** (erasure suppression and drain markers, project id counter, bootstrap vault) is, by default, served by `ActiveStore.kv`; an optional `durableKv` slot overrides it. The subject index itself lives in the blob store and `store.meta`, not KV.
- `KVUnavailableError` gives HTTP 503 with `Retry-After: 1` on ingest and the API for every backend; WRONGPASS or NOAUTH counts as unavailable only after the transport has authenticated once.
- Stack-created networks: AWS `private-network` (nested under `elasticache`) and GCP `infra/modules/google/private-network` (nested under `memorystore` via `create_network`); `vpcAttach` defaults to `all`, `required` is opt-in.
- Run outcomes: A, B, C, D all PASS on their main checks (details below); the three AWS runs billed about 0.33 USD in total.

## Details

### kv-redis (M7e) and IAM credential providers (slice 1)

- No Terraform module for the plain adapter: provider `local` with `existing: {}` (the Postgres secret-mode precedent) and one secret binding holding the REST token or TCP URL.
- Why `EVAL` not `MULTI`: `MULTI` cannot branch, so a stored value beyond 2^53 would be mutated before a safe-integer check and a failed `INCRBY` would still let the trailing `EXPIRE` put a TTL on a non-counter. The script answers `ERRTRAQ_INVALID_COUNTER`, mapped to `InvalidCounterError`.
- Real Valkey 8.1 (`pnpm test:redis`, image pinned by digest) runs the Lua; the REST fake only replays it, so a real Upstash call is an owner follow-up.
- `aws-signing` has ElastiCache and MemoryDB IAM token signers (SigV4 presigned `connect`, 900 s, `ResourceType=ServerlessCache` for ElastiCache Serverless). `kv-redis/src/iam.ts`: an async provider (AWS, asked on every (re)connect), a streaming provider (GCP, re-AUTHs the live connection), `cachedToken`, `keyOf` for the cluster client. `TcpTransport` has an endpoint mode, `createCluster`, an 11 h recycle and a refused-AUTH mapping to `KVAccessDeniedError`.
- node-redis wraps a refused AUTH in `ReconnectStrategyError` (standalone) or `RootNodesUnavailableError` (cluster): WRONGPASS must be recovered from `socketError` or the last `error` event. The cluster client builds discovered nodes from `defaults`, not `rootNodes`, so credentials and TLS go in `defaults`. A single-node cluster-mode Valkey works in Docker with `--cluster-announce-ip 127.0.0.1 --cluster-announce-port <published port>`; `pnpm test:redis` runs ACL-only standalone and cluster Valkey through the provider path.

### Managed-service stack forms

| Slice | Form | Key points |
|---|---|---|
| 2 | ElastiCache Serverless (`elasticacheKv()`) | Module outputs cannot sit in runtime config, so endpoint, cache name and user travel as env bindings (`endpointFrom: "bindings"`). The existing-endpoint form uses the policy-only twin module `elasticache-iam-access` so least privilege survives. ACL: `on ~<keyPrefix>* -@all +get +set +del +eval +incrby +pexpire ...` (`INCRBY` and `PEXPIRE` listed because the counter script runs them inside `EVAL`; the key pattern uses the same `keyPrefix` the adapter prepends); the `default` user is disabled; engine value `valkey` (the provider deprecates `VALKEY`). 22 mutations caught by `elasticacheContract`. |
| 3 | Stack-created AWS VPC, per-function attach | Nested module (a stack has no slot for a free-standing module): two or three private subnets, S3 and DynamoDB gateway endpoints, SQS and Secrets Manager interface endpoints, no NAT unless `nat = true`; Lambda reads it through `output("kv", ...)`. Core: `infrastructureOutputReferences` (a list of platform fields that may take `output()`, only Lambda's VPC fields), `featureConfig`, `DeploymentFunction.requiredFeatures`, and the `vpc` feature declared via manifest `requires`. |
| 4 | Memorystore for Valkey on Cloud Run (`memorystoreKv()` in `kv-redis/memorystore/stack`) | Cluster mode, `IAM_AUTH`, `SERVER_AUTHENTICATION`, a PSC service connection policy that can be turned off, twin `memorystore-iam-access`. CA travels as env binding `ERRTRAQ_KV_REDIS_CA` (`tls: { caFrom: "bindings" }`); an existing instance gives `caPem` or `caPath`. Grant `roles/memorystore.dbConnectionUser` at project level with an IAM condition naming the instance. Standalone, Lambda, Workers are rejected via `requires: ["ambient-credentials"]`. Cloud Run stack-name cap of 20 characters forced the name `gcp-ms-existing`. 31 module and 5 root mutations. |
| 5 | Stack-created GCP network, Cloud Run `vpcAttach` | `private-network` (custom-mode VPC, one subnetwork with Private Google Access, no firewall rule, Cloud NAT only with `nat = true`); outputs are paths from configured names so `vpc_network != null` stays plannable. Cloud Run `provides: ["vpc"]`, takes `output()` for `vpc.network` / `vpc.subnetwork`; no core change. Unlike Lambda, Cloud Run in the VPC keeps direct internet egress under `private-ranges-only`; NAT matters only with `vpcEgress: "all-traffic"`. 29 mutations (`memorystore-network-cidr-ignored` dropped as unobservable). |
| 6 | Per-role ElastiCache and MemoryDB users | `roleUsers` is an explicit map (role to `read` / `write` / `delete`). All dedicated bindings share the name `ERRTRAQ_KV_REDIS_USER` and core hands all to `bootstrap`, so dedicated bindings carry `withheldFrom: ["bootstrap"]` (bootstrap and multi-role functions keep the shared user). Without `roleUsers` output is byte-identical. 28 new mutations; 86 in the elasticache/memorydb families. |
| 7 | MemoryDB (`memorydbKv()`) | Mirrors `elasticacheKv()` (operator VPC, `vpc: { created: {} }`, `existing` with `memorydb-iam-access`). Uses an ACL listing users (no disabled `default` user needed), a real `aws_memorydb_subnet_group`, per-node-hour billing. Names capped at 29 characters (`<name>-kv-subnets` must fit 40). The persistent choice for a future durable group; `TODO(kv-durable)` marks where its persistence declaration goes. 33 module mutations. |

Notes on slice-level decisions:

- Slice 2: an adapter cannot see platform config, so "Lambda must share the VPC" is documentation plus `TODO(KV-3)`.
- Slice 3 review change (Claude): the subagent defaulted to attaching only VPC-needing functions, which silently strands functions holding a VPC-only database but no KV (a Postgres-in-VPC stack plus ElastiCache would cut the notifier off its database), and the platform cannot see whether a backend is VPC-only. So `vpcAttach` defaults to `all` and `required` is opt-in; ElastiCache examples set it. `for_each` over a security-group list unknown at plan time fails, so cache ingress rules are keyed by position. A first version allowing outputs in every declared field broke `stacks/issuer.test.ts`.
- Slice 4 provider finding: `google_memorystore_instance.discovery_endpoints` is deprecated and stays empty with `desired_auto_created_endpoints`; read the `CONNECTION_TYPE_DISCOVERY` entry of `endpoints[*].connections[*].psc_auto_connection`, and the CA from `managed_server_ca[0].ca_certs[*].certificates`. `infra:validate` fails on the deprecation warning, so it cannot regress silently.
- Slice 5 review decision: GCP operator-network examples keep `vpcAttach: "all"`; only the created-network example sets `required`.
- Slice 6: deriving `roleUsers` from the deployment view does not work because grants there are deduplicated by policy output (a reader and a writer look alike). Postgres avoids the shared-name collision with per-role binding names.
- Slice 7: the token signer and `service: "memorydb"` already existed from slice 1.
- `pnpm infra:validate` takes hours under load; run it to a log file, never through `head`, or the exit code is lost.

### Durable KV group

- Classification is pinned in `packages/core/src/kv-groups.ts` (`KV_KEY_FAMILIES`) and `KV_MANAGED_PLAN.md` section 16.1. Durable: `erasure-suppress/`, `erasure-drain/`, `bootstrap:project-id`, `bootstrap/<name>` (the DSN vault). Volatile: rate-limit windows, alert markers and frequency counters, the readiness probe. There is no DSN-key cache in KV despite older docs.
- Shape: an optional `durableKv` slot (module `durable_kv`; rows tagged `group: "durable"` remap to it only when present, so existing stacks stay byte-identical); `capabilities.kvPersistence` per selection (`persistent` / `volatile` / `unknown`); `stackWarnings()` is the first non-fatal validation channel, printed by the CLI's `loadStack` on stderr. Core consumers keep one `kv` option; platforms pass `durableKvOf(adapters)` (originally `durableKv ?? kv`; the fallback is now the active store's KV facet, see Default below) to the subject runtime, erasure host, project bootstrap and bootstrap vault.
- **Default (owner decision, later than the split)**: without `durableKv`, the durable group is served by `ActiveStore.kv`, a KV facet every store implements: SQL / D1 / libSQL `kv_entries` (schema version 9; each write sweeps up to 16 expired rows), DynamoDB items `KV|<key>` / `DATA` on the table's `ttlEpoch`, Firestore `kv/{key}` with a TTL policy. `activeStoreContract` runs the KV contract against `store.kv`.
- Side effect: every function holds the store, so "holds a durable KV" stopped telling which function builds the subject runtime; platforms now gate it on role (`api`, `consumer`, `record`, `archive`, or `cron` without an archive).
- Least privilege (owner): a durable `delete` first mapped to the store's `metadata-delete`, which on DynamoDB gave `archive` delete on `ORGSLUG|`, `KEY|` and other metadata prefixes. A new optional store capability `kv-delete` (DynamoDB: DeleteItem with leading key `KV|*`) now takes it; stores without one fall back to `metadata-delete` (only Firestore, whose IAM cannot scope a collection).
- Verified beyond the unit gate: Postgres 16 and MySQL 8.4 integration suites (224 tests, throwaway containers; MySQL schema-version assertion moved to 9; the Postgres IAM-callback test needs a login named `errtraq`), `pnpm e2e`, and the gate plus `infra:validate` in a worktree.

### Run kits and probe (slice 9)

Kits for runs A to D of [`../KV_MANAGED_RUN_PLAN.md`](../KV_MANAGED_RUN_PLAN.md) live in `.agents-workspace/tmp/kv-run/<a|b|c|d>/` (git-ignored): stack file, probe or inspect root, checks script with scrubbed PASS / FAIL / INFO output, `operator.env.example` (variable names only), RUNBOOK. Owner decisions (2026-12-01): order A, B, C, D; budget 10 USD per run; run D uses a disposable NATS server in run A's VPC (public mode only as a fallback).

Probe (`scripts/kv-verify/probe.mjs`): `hold` keeps one connection open for `holdMs` reading every `holdIntervalMs` (checks C5, the Memorystore IAM token refresh every 30 minutes, with a 70-minute Cloud Run job; reconnects are INFO, a read error is FAIL); `marker` writes a key on the first run and finds it on the second (B9, data survives a MemoryDB failover); the adapter is created inside the `connect` step so a missing binding is `FAIL connect`; `job.mjs` exits 2 on invalid config. See also the probe design in [real-account-run-discipline.md](real-account-run-discipline.md).

Constraints found while building the kits:

- Runs B and D depend on run A's network: they run after run A's checks and are destroyed before run A's teardown.
- Run A's function security group allows only 443 and the cache port out; run D adds its own NATS client group (4222 out) rather than widening it.
- kv-nats declares no VPC need, so a VPC NATS server needs `vpcAttach: "all"`. The bootstrap function holds no NATS KV, so the first function that uses the KV creates the bucket.
- Run A's VPC has no internet: the NATS server binary reaches the instance through a private bucket and run A's S3 gateway endpoint. The server is plain `nats://` with token auth inside the VPC (kv-nats takes only a CA path for `tls://`).
- C3 (the IAM condition names the instance) is checked with a second probe identity granted on a nonexistent instance id, which must be refused; C2's duplicate connection policy is a separate root that must be refused.
- The AWS Pricing API is us-east-1 only: call with `execFileSync` without `--region`. The operator shell sets NO_CLOBBER: runbooks write outputs with `>|`.
- Not covered by the kits: B4 (TLS cannot be switched off) and B3 (open access); in run C: C8, the public-webhook half of C9, the erasure half of C10, C2's operator half; in run D: Cloud Run, TLS in VPC mode, `userpass` or `creds` auth.

### Run results

**Run A (ElastiCache Serverless, Valkey 8.1; AWS sandbox, ap-northeast-1).** A1 and A11 PASS (four KV roles in the created VPC, cron and bootstrap outside; IAM auth from ingest, api, consumer, record; no NAT). Probe PASS: connect, cluster handshake, ACL (every listed command allowed, `EXISTS` refused), `PEXPIRE NX`, counter, semantics, `default` refused. A9 thaw PASS (200 in 2.9 s after 20 idle minutes). A10 init durations, median: VPC functions 423 to 467 ms, cron 198 ms, bootstrap 230 ms. A13 PASS: api user `GET` only, ingest user all but `DEL`, six users in the group. A14 PASS: inline policy counts ingest 8, api 7, consumer 11, record 9. The cache lists a reader endpoint on port 6380 that the server security group does not open (README item 6 stays open).

**Run B (MemoryDB, Valkey 7.3, `db.t4g.small`, 1 shard 1 replica).** B1, B4 (TLS on), B6 (`noeviction`), B7 PASS; versions on offer 7.2 and 7.3; list price 0.0518 USD per node-hour (Redis 0.074). B3 PASS: without the user ARN in the policy a new connection is refused (WRONGPASS). B9 PASS: a marker written before `failover-shard` was read after; ingest returned 500 twice (about 13 s and 24 s after the request) then 200; the cluster reported available only after 1806 s. B10 PASS as A13. A standalone client gets `MOVED` with MemoryDB (cluster client required); with ElastiCache Serverless it works.

**Run D (kv-nats, nats-server 2.15.3 on a `t4g.nano` in run A's VPC).** Every function in the subnets with both groups; e2e PASS; bucket `errtraq_kv` created by first KV use, `allow_msg_ttl`, file storage, one message per key, all 16 rate-limit keys with `Nats-TTL`; burst of 40: 10 accepted, 30 got 429, no 5xx; thaw PASS (200 in 2.4 s). `tls-by-ip` was INFO on both engines (refused, but the error does not prove it was the certificate check).

**Run C (Memorystore for Valkey with Cloud Run; GCP sandbox, asia-northeast1).** The Artifact Registry repository and the G8 operator service account no longer existed and were recreated for the run and deleted afterwards. Apply 06:15Z to 06:43Z (103 resources, the instance 12m38s). C1 PASS (apply then an empty repeat plan; `VALKEY_8_0`, `SHARED_CORE_NANO`, `CLUSTER`, 1 shard, 0 replicas, `IAM_AUTH`; one endpoint with a `CONNECTION_TYPE_DISCOVERY` PSC auto connection; the deprecated `discoveryEndpoints` is empty; the service connection policy shows two active connections). C2 PASS (a second `gcp-memorystore` policy on the same network refused with 409). C3 PASS (a job whose `dbConnectionUser` grant names another instance gets WRONGPASS). C4, C6, C11 PASS (TLS verified against the bare IP with no servername; cluster handshake; every command allowed; a standalone client also works on the 1-shard instance). C5 PASS (one connection held 70 minutes, 71 reads, 0 reconnects, 4 token fetches). C7, C9, C10 PASS (the sdk probe's 9 checks, with `PRIVATE_RANGES_ONLY` egress and no NAT, again with ingest on `ALL_TRAFFIC`, and with a Firestore `durableKv` added where only bootstrap holds the durable group).

### Fixes made during the runs

- ElastiCache module (`9532f44`): Valkey refuses a `no-password-required` user ("InvalidParameterCombination"); the switched-off `default` user now has an unused random password.
- MemoryDB module (`80f75de`): MemoryDB stores access strings with `resetchannels` after the key pattern; without it every plan showed an in-place change.
- Probe (`451e4a8`): ElastiCache Serverless has no `KEYS` or `CONFIG GET`: "unknown command" was counted as allowed; now "unsupported", `EXISTS` is the certain refusal, and an ACL that refuses nothing fails. Probe (`9f51877`): Memorystore has no per-user ACL but refuses `CONFIG GET` with NOPERM; without an ACL that is a service restriction, any other refusal still fails.
- Kits (git-ignored): the API accepts only JWTs, so AWS kits configure an `errtraq` issuer and mint tokens with `errtraq token mint`; `gen` validates before deleting the build; use `command cp -f` (prezto's `cp -i` kept stale generated files); zsh does not split `${2:+-var user_name=$2}`; Cloud Logging stores the job's JSON report as `jsonPayload`, not `textPayload`.

### Findings

- An open connection keeps working after its IAM policy loses the user ARN: IAM is checked only at AUTH (seen on MemoryDB only; the docs say so). B3 needed a forced cold start of the probe.
- During the MemoryDB failover one ingest error was `KVAccessDeniedError` (WRONGPASS on the new primary) and one `KVUnavailableError`. Resolution (`efa02a4`): ingest and the API answer 503 with `Retry-After: 1` for `KVUnavailableError` for every backend; kv-redis treats WRONGPASS or NOAUTH as unavailable only after the transport has authenticated once. A first AUTH failure and NOPERM stay access denied, keeping a missing grant visible. Trade-off: a grant revoked from a running service reads as unavailable (503) until the instance restarts.
- The hold's 4 token fetches (3 expected) are 2 connections x 2 refreshes: the `connect` step's adapter stays open until the probe ends and the raw client has its own provider, each refreshing at 30 and 60 minutes. The kit's expectation was wrong; one connection refreshes twice in 70 minutes and keeps working.
- IAM propagation on GCP: a new `memorystore.dbConnectionUser` grant was refused (WRONGPASS) for 3 to 5 minutes after apply; a new `run.invoker` grant gave bootstrap 403 for a few minutes. Retry rather than debug.
- A registry login made with an access token expires after an hour. `scripts/kv-verify/bundle.mjs` rewrites the probe Dockerfile dropping the pinned base digest; pin it again after every bundle.
- Teardown: runs B, D then A (A's subnets took about 15 minutes for Lambda network interfaces). Run C's stack destroy stops on the subnetwork while Cloud Run's `serverless-ipv4-cloudrun-*` address holds it; the address was released about 1.5 hours after the services were deleted (see [real-account-run-discipline.md](real-account-run-discipline.md)). The inventory lists 11 soft-deleted custom roles (the provider undeletes them on the next apply with the same ids). The AWS tagging index lists deleted security-group rules, an instance and a volume for a while; each was confirmed gone by its own API.
- Do not run `terraform init` in one root while another applies with the same `TF_PLUGIN_CACHE_DIR`: the init replaced the cached provider package under the running apply, the provider crashed, and two resources (a DynamoDB table and the MemoryDB ACL) were created but not recorded. `terraform import` failed on unknown `for_each` keys; an `import {}` block in the root adopted them.
- The docs (`db8bceb`) keep `(verify)` on what no run exercised: ACL checks inside `EVAL`, the 40-character id limits, the 100-user limit, the `max_ecpu_per_second` minimum, subnetwork address use (C8), public traffic under `private-ranges-only`, unmeasured prices.

## Files

- `packages/adapters/kv-redis` (`src/iam.ts`, `memorystore/stack`, `./tcp` entry); `packages/aws-signing`; `packages/core/src/kv-groups.ts`.
- `infra/modules/aws/{elasticache,elasticache-iam-access,memorydb,memorydb-iam-access,private-network}`, `infra/modules/google/{memorystore,memorystore-iam-access,private-network}`.
- `scripts/kv-verify/{probe.mjs,job.mjs,bundle.mjs}`; run kits `.agents-workspace/tmp/kv-run/<a|b|c|d>/` (git-ignored).
- [`../KV_MANAGED_PLAN.md`](../KV_MANAGED_PLAN.md), [`../KV_MANAGED_RUN_PLAN.md`](../KV_MANAGED_RUN_PLAN.md), `COST_ESTIMATE.md`.

## Test Coverage

- `pnpm test:redis` (real Valkey 8.1, ACL-only standalone and cluster through the provider path, the probe against modules' exact access strings). A unit test parses `role_commands`, `role_housekeeping` and the shared access string from both AWS modules' `main.tf` so the probe's expected commands cannot drift.
- `elasticacheContract`, module and generated-root mutations (`pnpm infra:mutate`; filter with `INFRA_MUTATE_ID`), `pnpm infra:validate`; `activeStoreContract` KV cases.
- Real-account runs are owner-run and not part of the default gate.

## Pitfalls

- **Earlier belief (durable group)**: the split entry described `durableKv ?? kv` (a stack without the slot shares the general `kv`); the current default is the active store's `kv` facet, and `durableKv` is only an override. Do not infer which function builds the subject runtime from "holds a durable KV".
- Probes inside a private VPC are required; the rate-limit path alone does not exercise per-command or per-role ACLs.
- The `default` ElastiCache user needs an unused password when disabled; MemoryDB access strings need `resetchannels`.
- Use the cluster client for MemoryDB (standalone gets `MOVED`); ACL check counts `MOVED` as allowed because Valkey checks the ACL before redirecting.
- A grant revoked from a running service is invisible until the next AUTH.

Sources: 2026-11-29 M7e: kv-redis; 2026-12-01 KV slice 1: IAM credential providers and the cluster client in kv-redis; 2026-12-01 KV slice 2: ElastiCache Serverless behind kv-redis; 2026-12-01 KV slice 4: Memorystore for Valkey on Cloud Run; 2026-12-01 KV slice 3: stack-created AWS VPC and per-function attach; 2026-12-01 KV slice 7: MemoryDB KV; 2026-12-01 KV slice 5: stack-created GCP network and Cloud Run vpcAttach; 2026-12-01 Durable-KV group split; 2026-12-01 KV slice 6: per-role ElastiCache and MemoryDB users; 2026-12-01 The durable KV group defaults to the active store; 2026-12-02 KV slice 9: run kits for the four managed-KV runs, and the owner decisions; 2026-12-02 KV real-account runs A, B and D (ElastiCache, MemoryDB, kv-nats on Lambda); 2026-12-02 KV real-account run C (Memorystore for Valkey with Cloud Run); 2026-12-02 KV runs A to D follow-ups.
