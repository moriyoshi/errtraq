# Infrastructure model (M2a and M2a2)

## Summary

The infra model is how a stack config becomes a validated, derived deployment view that platforms and the Terraform generator consume. M2a drafted it; a peer review that built a prototype generator found it insufficient, and M2a2 revised it in six steps. This document keeps the findings, decisions with reasons and pitfalls. The model itself is described in [../INFRA_MODEL.md](../INFRA_MODEL.md) and ARCHITECTURE.md "Stack configuration + infra abstraction"; do not restate it here.

## Key Facts

- Two dependency graphs are validated separately: runtime construction order (explicit named dependencies) and the Terraform graph (module inputs plus existing-value substitutions). A dependency in one does not by itself create a cycle in the other.
- Infrastructure references carry a symbol discriminator, `Symbol.for("@errtraq/infra-reference")`, so ordinary `kind` fields stay data. References are in-process values: the generator must render them, never JSON-serialize them.
- Resolved stack data is detached and recursively frozen, except Zod schema instances (freezing a Zod 4 schema blocks lazy method initialization). Adapter schema validation is never repeated on a resolved stack (config schemas can transform input, so re-validation can reject a valid stack); resolved copies carry a marker and are rejected with a clear error.
- Physical function ids are the split role name or `shared`, ordered by the core role table; settings on shared roles merge only when overlapping values agree.
- Core owns port requirements and topic routes; adapters name resource purposes, supported capabilities, policy outputs and capability-specific bindings without naming roles.
- Reserved topics: `ingest` (existing), `archive.project`, `notifications`; local routing uses one physical in-memory queue. The local stack enables no cron jobs (reserved topics and the three core cron jobs do not imply implemented M4 handlers).

## Details

### Validation hardening

- User-controlled names (providers, variables, capabilities, outputs) must be looked up as own properties: inherited keys like `constructor` are not declared.
- Stack helper import checks traverse relative imports and reject package imports other than `zod` and `@errtraq/core`, including type-only imports; dynamic imports are prohibited.
- Construction order is cached by resolved stack identity. This assumes callers do not mutate the resolved object; hence the detached, frozen resolved data.
- Iterative preflight bounds nested stack data before Zod recursion.
- Nested selection aliases need a parent manifest `childKinds` declaration; `moduleName` exposes the dot-to-underscore address mapping and validation rejects collisions.

### References, providers, platform contracts

- Config references allow runtime environment and declared variable references, with resolution deferred to runtime. Region and tags belong to provider entries; unqualified references use the owning module's provider.
- Platforms explicitly declare authorization, binding kinds, reserved names, environment guarantees and supported config reference kinds. Shared in-process adapter state requires both an explicit platform guarantee and one long-lived physical function. Core function limits are broad sanity bounds; each platform enforces its own tighter limits. Function grouping is configuration, not a manifest promise: standalone rejects splitting or per-function resource settings because it runs one process.
- Platform manifests can declare a stack-name limit.

### Access and keyed outputs

- The archive feature activates M4 staging and erasure requirements for the queue consumer and cron roles. Cron retains primary blob read and delete (for erasure) plus distinct staging policies. A capability still has one policy output for all purposes, so separate per-resource least-privilege policies remain open (item A2).
- Module outputs can be nested maps; capability policies are selected by capability and resource purpose. Bring-your-own (`existing`) selections need only reachable output leaves, but "existing selections replace every declared output, including policies" is the conservative rule: users must supply outputs not currently used so future missing outputs are caught early. A keyed lookup into an existing map must be statically inspectable; an opaque variable for the whole map cannot prove the key exists.
- Policy output types and capability names are checked; actual IAM permissions are only reviewable in the provider module (the M2b HCL review).
- The ingest service needs store read access for project-key authentication, so role scoping must not assume ingest is store-free.
- Child bindings follow the functions requiring their root port; child policies follow matching parent capabilities; child resources, policies or capability-filtered bindings that cannot be delivered are rejected. Child secrets keep their own scoped secret-read requirements.
- Aliased policy outputs: Cloud SQL and RDS IAM Postgres map both `write` and `metadata-delete` to the same policy output. Capability grants stay distinct for validation and binding selection, but the deployment view delivers each resolved output once per physical function. This avoids duplicate Cloud Run IAM bindings and extra AWS inline policy size; the Cloud Run HCL binding dedup remains defence in depth.

### Secrets, outputs and typing

- Secret bindings carry non-sensitive secret-store identifiers; only explicitly declared sensitive module inputs may contain sensitive variables. Sensitive variable values must not be emitted to tfvars. Scoped secret-read requirements follow the functions receiving each binding. `SecretSource` stays an interface for platform implementations.
- Runtime environment, generation environment, stack values, Terraform variables and output references have separate tags and resolution phases.
- Two output types: IAM policies use `json-document` (literal existing values must be valid JSON text; AWS module policy leaves stay serialized strings); core also accepts a `string` policy output, which it cannot prove is a policy. JSON-typed stack values are native objects or arrays at runtime and enter Terraform as strings (type `any` with the same container validation, `jsondecode` at use sites); `TF_VAR_` is parsed once at runtime.
- Terraform literal helpers preserve input data and escape interpolation and directive introducers; infrastructure keys are restricted because Terraform JSON templates also evaluate object keys.
- Stack variables support literal non-sensitive defaults that the generator emits in tfvars.

### Runtime construction and deployment view

- The CLI constructs adapters in dependency order and closes every closeable in reverse order, including after construction failure; standalone closes its server before dependencies. SQLite creates its own parent directory. Standalone owns migration and bootstrap and receives a development-token storage callback; an explicit `tokenDirectory` (set from the same `ERRTRAQ_DATA_DIR` reference) replaces the earlier "token sits beside the SQLite file" assumption. Standalone startup also recovers staged envelopes by listing and re-enqueueing them (single local process, no cloud role grants).
- The deployed construction API is exported from core for generated static entrypoints: it constructs only required selections and dependencies, consumes binding values by name, closes in reverse order. Queue-only runtime context contains producer routes and event-source to physical-queue to topic mappings.
- Platform inputs receive derived functions, scoped bindings and policies, triggers, HTTP roles and symbol-tagged build artifact references; references in the view are qualified to their originating selections. Platforms with environment bindings receive an extra queue event-source binding per physical trigger. Standalone mounts only the HTTP apps its config selects. The build artifact manifest has an explicit path, handler, runtime and content hash shape.
- Queue trigger settings are keyed by physical queue. The "visibility timeout at least six times the consumer timeout, both required when either is set" rule applies only when the queue manifest declares `visibilityTimeout` support (a conservative portable rule otherwise).
- Cron triggers for the M4 archive jobs are derived only when archive and the cron role are selected.
- Module provider paths are checked-in `infra/modules/<provider>/<component>`; a module `version` field is release metadata, not a Terraform registry version argument. Backend config cannot refer to variables or module outputs.

### Closure

- [../INFRA_MODEL.md](../INFRA_MODEL.md) documents the implemented model, including the Zod freeze exception, native JSON containers, literal escaping, capability-dependent visibility and the unverified contents of provider policies. Shared and per-topic illustrative AWS stacks compile and validate in the core tests; the Cloudflare sketch was types only. No generator or cloud adapter was part of M2a2.

## Files

- `packages/core` infra model, `validateStack`, deployed construction API.
- [../INFRA_MODEL.md](../INFRA_MODEL.md).

## Test Coverage

Core test suite (transforming-schema regression, own-property lookups, shared and per-topic AWS example stacks, split-change function ids). `pnpm test`.

## Pitfalls

- Do not re-validate a resolved stack; transforming schemas make that fail.
- Process lesson: a large model redesign handed over as one task was abandoned twice; it succeeded as normal-sized steps with a review between each (the six M2a2 steps).
- Do not JSON-serialize infra references.
- A dependency cycle check must run per graph, not on their union.

Sources: 2026-11-21 — M2a infrastructure model; 2026-11-21 — M2a2 review: partial validation hardening; 2026-11-21 — M2a2 validate-once investigation; 2026-11-21 — M2a2 step 1 references and providers; 2026-11-21 — M2a2 step 2 platform contracts; 2026-11-21 — M2a2 step 3 core-owned access; 2026-11-21 — M2a2 step 4 keyed outputs; 2026-11-21 — M2a2 step 5 secret and graph groundwork; 2026-11-21 — M2a2 A12 runtime construction; 2026-11-21 — M2a2 A6 deployment view; 2026-11-21 — M2a2 step 6 validation; 2026-11-21 — M2a2 reference and handoff; 2026-11-27 — Aliased IAM policies in deployment views.
