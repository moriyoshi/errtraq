# Managed KV real-account runs: plan (KV slice 9)

The owner ran A through D on 2026-12-02. See the [recorded results](./LTM/managed-kv-and-runs.md#run-results) for actual coverage. C8 and the optional 12-hour check remain open.

For future runs, the owner reviews and
approves every resource-creating operation, Terraform plan and apply, IAM change and destroy. Agents prepare and
review; they do not touch the cloud or run an apply. Record results, including inconclusive checks, in a later
JOURNAL entry; a plan or an offline test is not a run result.

The runs target the `(verify)` items of the managed-KV work: `KV_MANAGED_PLAN.md` section 13, the "Unconfirmed"
lists of `infra/modules/aws/{elasticache,memorydb,private-network}/README.md` and
`infra/modules/google/{memorystore,private-network}/README.md`, and the owner-run parts of the KV TODO entries.
Account, profile, project, region, VPC and resource identifiers stay out of the repository: each run's stack
files, environment, Terraform state and logs live in a new directory under `.agents-workspace/tmp/kv-run/`
(git-ignored), with state, plan JSON and any key file at mode 0600. Never print tokens, credentials or private
addresses into tracked files.

## 1. Runs, order and budget

Four independent runs. Owner decision 12 (`KV_MANAGED_PLAN.md` section 14), answered 2026-12-01: run A first, then
B, C and D, with a budget of 10 USD for each run; the stop time is set per run. Recommended order, cheapest and
most-used first:

| Run | Stack (from `stacks/`, copied into the run directory) | Closes | Wall time | Cost of the run (verify) |
| --- | --- | --- | --- | --- |
| A | `aws-elasticache-created-vpc.ts`, then `aws-elasticache-role-users.ts` on the same network | section 13 items 1 to 6, 8, 9; ElastiCache README 1 to 10; AWS private-network README | 3 to 4 h | under 5 USD: cache storage minimum, two interface endpoints in two zones, Lambda and DynamoDB at test volume |
| B | `aws-memorydb.ts` on run A's network (operator VPC mode), then `aws-memorydb-role-users.ts` | section 13 item 7; MemoryDB README 1 to 11 | 2 to 3 h, plus about 15 min cluster creation | under 5 USD: two `db.t4g.small` nodes for a few hours (the free trial covers 750 node-hours for two months on a new account) |
| C | `gcp-memorystore-created-network.ts`, then `gcp-memorystore.ts` against an owner network | section 13 items 10 to 13; Memorystore README 1 to 7; GCP private-network README | 3 to 4 h, plus instance creation | under 5 USD: one `SHARED_CORE_NANO` node (about 0.03 USD per hour), the PSC forwarding rule, Cloud Run at test volume |
| D (optional) | `aws-nats-kv.ts` against an owner-run NATS 2.11+ server | `kv-nats` on a function platform (TODO "kv-nats follow-ups") | 1 to 2 h | the server's own cost only |

Run B reuses run A's VPC so the network is created and checked once; destroy B before A. If the owner prefers
isolation, run B with `aws-memorydb-created-vpc.ts` instead (another set of interface endpoints). NAT stays off
in every run (owner decision); one optional sub-check in A turns it on for at most one hour (section 3.5).

Set a budget alert and an owner-approved stop time before creating anything. A budget alert is not a cap: when
the spend or the time is reached, stop creating resources and go to the run's teardown. MemoryDB nodes and the
Memorystore node bill from creation until deletion, used or not.

## 2. Prerequisites and pre-run build (no cloud access)

- The tools, credentials handling and image or bundle builds of the earlier runs: AWS as in `M3H_RUN3_PLAN.md`
  (scoped profile, `errtraq build`, `errtraq infra generate`, Terraform in the run directory), GCP as in
  `G8_RUN1_PLAN.md` sections 1.1 to 1.3 and `G8_RUN2_PLAN.md` sections 1.1 to 1.3 (scoped ADC, isolated Docker
  config, the `scripts/gcp-verify` probes). APIs for run C: Memorystore, Network Connectivity, Compute, plus the
  G8 list.
- The run stacks: copy the example stack into the run directory, set the region, a run-specific `name` (at most
  29 characters for AWS KV names; the role users need `<name>-kv-<role>` within 40, so keep `name` at 20 or
  less), `protection: "disposable"` where the store offers it, and the run's variables. Keep `vpcAttach:
  "required"` as the examples set it.
- The **KV probe**, `scripts/kv-verify/` (built 2026-12-01; not a product feature). `probe.mjs` connects through
  the real `kv-redis` adapter with the env bindings a role gets (`ERRTRAQ_KV_REDIS_HOST`, `_PORT`, `_CACHE_NAME`,
  `_USER`, `_CA`) and the role's credentials (an IAM token signed with the function's AWS credentials, or the
  metadata server's access token on GCP), opens a raw node-redis connection authenticated the same way, and prints
  one `PASS` / `FAIL` / `SKIP` / `INFO` line per step with the time taken. Addresses, signed parameters and tokens
  are scrubbed from the output. Steps:
  - `connect`: the adapter authenticates and reads; a failure stops the run.
  - `handshake`: a raw client in the configured mode (the cluster client asks for the topology on connect).
  - `acl`: every command of the module's access string (`GET`, `SET`, `DEL`, `EVAL`, `INCRBY`, `PEXPIRE`, `PING`,
    `HELLO`, `CLUSTER SLOTS`, `CLUSTER SHARDS`, `CLIENT SETINFO`), then `KEYS`, `CONFIG GET maxmemory-policy` and a
    key outside `keyPrefix`. A `NOPERM` reply counts as refused and any other reply (including `MOVED`) as
    allowed, because the ACL is checked first. The expected set follows `capabilities` (a role user's) and
    `acl: false` for Memorystore, which has no per-user ACL. A unit test keeps the probe's command lists equal to
    the modules' `role_commands`, `role_housekeeping` and shared access string.
  - `pexpire-nx`: `PEXPIRE ... NX` returns 1 and then 0.
  - `counter`: the adapter's counter script (`EVAL` with `INCRBY` and `PEXPIRE`) keeps the TTL from creation.
  - `semantics`: the KV port on the real engine (put, get, expiry, a put without TTL clearing it, delete, an
    invalid counter): the part of `kvContract` that can run outside vitest.
  - `tls-by-ip`: the endpoint's address without the name must fail the certificate check (INFO for Memorystore,
    whose endpoint is an IP).
  - `wrong-user`: connecting as `wrongUser`, a user the execution role's policy does not name, must be refused.
  - `other-client-mode`: the other client mode (standalone or cluster), recorded as INFO.
  - `hold`: with `holdMs`, the raw connection stays open and reads every `holdIntervalMs` (default one minute);
    PASS when every read succeeds with no reconnect, and the detail counts the token fetches. For the Memorystore
    token lifetime (C5): `holdMs` 4200000 in a job with a 90-minute task timeout. SKIP without `holdMs`.
  - `marker`: with `markerKey`, a key without TTL that outlives the run: absent, it is written (INFO); present, it
    is found (PASS) and, with `markerDelete`, deleted. For B9: write, fail over the shard, then find it.
  The probe input is JSON, for example
  `{"target":"elasticache","region":"<region>","keyPrefix":"","user":"<name>-kv-api","capabilities":["read"],"wrongUser":"<name>-kv-ingest"}`.
  `target` is `elasticache`, `memorydb`, `memorystore` or `url` (the local lane).
  - **Build:** `node scripts/kv-verify/bundle.mjs .agents-workspace/tmp/kv-run/probe` writes `lambda/index.mjs`
    (handler `index.handler`) and `job/index.mjs` with a `Dockerfile`. Pin the base image by digest.
  - **AWS:** a Lambda function (Node 22, about 256 MB, 60 s timeout) in the stack's KV subnets and function
    security group, with the stack's `ERRTRAQ_KV_REDIS_*` values from the KV module outputs as environment
    variables. Its execution role holds `AWSLambdaVPCAccessExecutionRole` plus the module's `policies` document of
    the user under test (`role-<role>` for a role user). Invoke it with the probe input as the event; the result
    is the report.
  - **GCP:** a Cloud Run job from the job image, in the stack's subnetwork with Direct VPC egress, run as a service
    account holding the module's grant, with `ERRTRAQ_KV_REDIS_HOST`, `_PORT` and `_CA` from the module outputs and
    the input in `KV_PROBE_CONFIG`. The job exits 1 when a step fails.
  - **Local check:** `pnpm test:redis` runs the probe against Valkey (standalone and cluster mode) with users
    whose access strings are exactly the modules' (the shared user, a read-only and a write-only role user). It
    passed on 2026-12-01, which confirms the access-string syntax, the `+get`-only handshake and `PEXPIRE ... NX`
    on Valkey 8.1. The managed services can still differ.

## 3. Run A: ElastiCache Serverless on a created VPC

### 3.1 Create

`errtraq infra generate`, then `terraform plan` in the run directory; the owner reviews the plan (expect the
`private-network` module, the cache, the user group with the disabled `default` user, the IAM user, the server
security group, the functions with `VpcConfig` on the KV-holding roles only). Apply, `errtraq bootstrap`, then
an ingest e2e against the deployed URLs (the AWS runs' `remote-e2e.mjs`, kept in the ignored workspace as
`M3H_RUN3_PLAN.md` describes; `scripts/e2e.mjs` is the local lane only).

### 3.2 Checks

| # | Check | Method | Pass |
| --- | --- | --- | --- |
| A1 | IAM token auth (section 13.1, README 7) | ingest e2e; probe connect | events stored; rate-limit keys present in the cache (probe `GET`); no password anywhere |
| A2 | Access string and the cluster client's handshake (README 1) | probe, every listed command | each listed command succeeds; `KEYS` and a key outside the prefix get `NOPERM` |
| A3 | `default` user rule (README 2) | inspect the user group; try `AUTH default` from the probe | the group requires it; the disabled user cannot authenticate |
| A4 | `user_id == user_name`, ARN forms (README 3, 4) | `aws elasticache describe-users`; remove the user ARN from the probe's policy | ids match; without the user ARN the connect is refused |
| A5 | Engine version and limits (README 5, 6) | `describe-serverless-caches`; probe on the endpoint; try port 6380 | the version in the module is on offer; endpoint `[0]` is the primary; record whether 6380 is needed (reads still pass without it) |
| A6 | `PEXPIRE ... NX` and `EVAL` through the proxy (README 8, section 13.4) | probe | both succeed; the counter keeps its first TTL |
| A7 | TLS identity (section 13.5) | probe with the endpoint name, then with its IP | the name verifies; the IP is refused |
| A8 | Client mode (section 13.3) | probe with the cluster client (default) and once with `cluster: false` | record which work; the default must |
| A9 | Thaw (section 13.8) | invoke ingest, leave the function idle 20 min, invoke again | the first request after the thaw succeeds (a reconnect in the logs is fine; a 5xx is a FAIL) |
| A10 | Cold start | `Init Duration` of the KV-holding functions versus the notifier, five cold starts each | recorded (no pass mark; feeds the docs) |
| A11 | Egress without NAT (section 13.8, private-network README) | `api` with inline `jwks` answers; `consumer` reaches SQS, S3, DynamoDB, Secrets Manager; an alert to a public webhook from the notifier | all pass; the notifier is outside the VPC and delivers |
| A12 | Eviction (section 13.6) | none forced; read `maxmemory-policy` and the eviction note from the console or docs | recorded; the docs keep "volatile" |
| A13 | Per-role users (README 9, 10; slice 6) | redeploy with `aws-elasticache-role-users.ts`; probe as the `api` user (`GET` only) and as `ingest`; probe with the `api` policy but `ingest` user name | `api` can `GET` and is refused `SET`; ingest e2e passes; the wrong user is refused at connect; the read-only ACL completes the handshake |
| A14 | Durable split (durable-KV follow-up 5) | redeploy with `aws-elasticache-durable.ts`; erasure request on a test subject; count the IAM policies on the `api` role | suppression rows in DynamoDB, throttles in the cache; the role stays under the inline-policy size limit |
| A15 | KV semantics on the real engine | probe `counter` and `semantics` | both pass |

### 3.3 Not checked

The 12-hour connection cap (section 13.1) needs a function kept warm for over 12 hours; skip unless the owner
approves a long window, and keep it as `(verify)`. Eviction under real memory pressure is not forced.

### 3.4 Run A teardown

Only after run B is destroyed (if B shares the network). `terraform destroy`, then check that no ENI, endpoint or
cache with the run name remains (`aws ec2 describe-network-interfaces` filtered by the security group; Lambda
Hyperplane ENIs can take up to about 20 minutes to go).

### 3.5 Optional: NAT for one hour

Only if the owner approves: set `vpc: { created: { nat: true } }`, apply, confirm that `api` fetches a remote JWKS
and the plan shows exactly one NAT gateway, one Elastic IP and the route; set it back and apply within the hour.
Cost: about 0.05 USD plus traffic (verify).

## 4. Run B: MemoryDB

Copy `aws-memorydb.ts`, point `vpc` at run A's outputs (`vpc_id`, `subnet_ids`, the created function security
group), keep the platform's `vpcSubnetIds` and `vpcSecurityGroupIds` the same. Plan, review, apply (cluster
creation takes about 15 minutes), bootstrap, ingest e2e.

| # | Check | Method | Pass |
| --- | --- | --- | --- |
| B1 | Engine version and IAM (README 1, 3) | `aws memorydb describe-engine-versions`; plan with the default 7.3 | the default is offered with Valkey and accepts IAM users; ids equal names |
| B2 | ACL (README 2, 11) | probe as in A2 | same pass as A2 |
| B3 | ARN forms and `open-access` (README 4, and the ACL note) | remove the user ARN from the probe's policy; inspect the ACL | refused without it; record whether `open-access` would have worked with IAM users |
| B4 | TLS default (README 5) | `describe-clusters`; try plan with `tls_enabled = false` in a scratch copy | TLS on; record the error if any |
| B5 | Token scope (README 6) | probe connect | `memorydb` with no `ResourceType` succeeds; record the error if the other form is needed |
| B6 | Commands and policy (README 7) | probe; read `maxmemory-policy` from the parameter group | `PEXPIRE ... NX` and `EVAL` pass; `noeviction` |
| B7 | Endpoint (README 9) | compare `cluster_endpoint[0]` with the console | it is the configuration endpoint |
| B8 | Node type and price (README 8) | `describe-reserved-nodes-offerings` or the price list API for the region | record the smallest node type and the hourly rate |
| B9 | Durability | probe `marker` writes a key, fail over the shard (`aws memorydb failover-shard`) while sending events, probe `marker` reads it | the key survives; the KV reconnects; record the interruption |
| B10 | Per-role users (README 10) | as A13 with `aws-memorydb-role-users.ts` | same pass as A13 |
| B11 | KV semantics | probe `counter` and `semantics` | both pass |

Teardown: `terraform destroy` of run B, then check no cluster, ACL, user or subnet group with the run name
remains, before run A's teardown.

## 5. Run C: Memorystore for Valkey

First the created network (`gcp-memorystore-created-network.ts`), then, if the owner has a disposable network,
the operator-network stack (`gcp-memorystore.ts`). Plan, review (expect the network and subnetwork, the service
connection policy, the instance, the conditioned grants, Direct VPC egress on the KV-holding services only), apply,
bootstrap, ingest e2e with the `scripts/gcp-verify` `sdk` probe.

| # | Check | Method | Pass |
| --- | --- | --- | --- |
| C1 | Instance arguments (README 1) | plan and apply with the module defaults | apply succeeds; record the node type and engine ids on offer |
| C2 | Service connection policy (README 2) | inspect the endpoint's subnetwork; plan a second stack on the same network with `createConnectionPolicy: true` | the endpoint is in the policy's subnetwork; the second policy is refused (then `false` works) |
| C3 | Role and condition (README 3) | `gcloud projects get-iam-policy`; probe from a service account with the grant on a different instance | the conditioned grant exists; the other instance refuses |
| C4 | Discovery endpoint and CA (README 4, 6) | probe with the module's outputs | the discovery address connects; TLS verifies against `managed_server_ca` (record whether `servername` was needed) |
| C5 | AUTH user and token (README 5) | probe connects as `default` with the access token; probe `hold` keeps a connection for 70 minutes, over the token lifetime (about 1 h) | `AUTH` succeeds; the connection survives (the runtime re-AUTHs before expiry) |
| C6 | Commands (README 7) | probe | `PEXPIRE ... NX` and `EVAL` pass |
| C7 | Egress (section 13.13, private-network README) | services with `private-ranges-only`; `api` fetches a remote JWKS; Firestore and Pub/Sub work | all pass with no Cloud NAT |
| C8 | Subnet sizing | scale ingest to its max instances; read the subnetwork's used addresses | recorded against the `/24` default |
| C9 | Private Google Access | a service with `vpcEgress: "all-traffic"` reaches Firestore and Pub/Sub, and fails a public webhook | as stated in the docs |
| C10 | Durable split | redeploy with `gcp-memorystore-durable.ts`; erasure request | suppression in Firestore, throttles in Memorystore |
| C11 | KV semantics | probe job `counter` and `semantics` | both pass |

Teardown: `terraform destroy`; check that no instance, forwarding rule, service connection policy or address
remains. A Direct VPC egress address persisted for over two hours after service deletion in G8 run 2, so the
network may need a second destroy later.

## 6. Run D: kv-nats on Lambda (optional)

Only against an owner-run NATS 2.11+ server reachable from the functions (a server in run A's VPC, or a public
one with TLS). Copy `aws-nats-kv.ts`, set `nats_url` and the Secrets Manager secret holding the token. Owner decision
(2026-12-01, question 5): the run uses a disposable server the run kit creates in run A's VPC: one
`t4g.nano` instance with nats-server from the release tarball fetched through the S3 gateway endpoint, token auth,
plain `nats://` inside the VPC, and a second security group on the functions because run A's function group allows
only 443 and the cache port out. A read-only inspect function in the VPC reports the bucket's stream settings and
which keys carry `Nats-TTL`. Checks:
the first function that uses the KV creates the bucket (the bootstrap function holds no NATS KV); ingest e2e; the rate-limit keys carry `Nats-TTL`; an ingest
burst over the DSN rate limit is throttled (the probe covers `kv-redis` only); a thaw as in A9. The per-message TTL and CAS facts (section 13 items 14 and 15) were already
confirmed on local servers (JOURNAL, KV slice 8); this run checks reachability and auth only.

## 7. After each run

- Clear the `(verify)` markers that the run confirmed, in the module READMEs and `docs/content/docs/aws/valkey-kv.mdx`
  or `docs/content/docs/gcp/memorystore-kv.mdx`; fix anything that was wrong in code with a regression test.
- Record measured prices and cold-start numbers in `COST_ESTIMATE.md` ("Managed KV").
- Append a dated JOURNAL entry with PASS / FAIL / inconclusive per check and close the matching TODO items.
- Keep the run inventory (names, creation and deletion times) in the run directory until the bill for the period
  shows nothing left.

## 8. Open questions for the owner

1. Which runs, in which order, and the budget and stop time (decision 12). Answered 2026-12-01: A first, then B, C
   and D; 10 USD for each run.
2. Run B on run A's network, or its own created VPC.
3. Whether the optional NAT hour (3.5) and the 12-hour connection check are wanted.
4. For run C, whether a disposable operator network exists for the second stack.
5. For run D, which NATS server. Answered 2026-12-01: a disposable server in run A's VPC (section 6).
