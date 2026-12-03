# M2 build, CLI, standalone container and closure

## Summary

M2c added the deployed-construction build (esbuild bundles, ZIPs, manifests), the CLI and the generated Terraform output ownership; the M2 closing work added the standalone container and the M2d review fixes. This document records behaviours, the Node range decision, the closing verification and process lessons. Canonical design: [ARCHITECTURE.md](../../ARCHITECTURE.md); model and generator: [infra-model-m2a.md](infra-model-m2a.md), [aws-terraform-modules-and-generator.md](aws-terraform-modules-and-generator.md).

## Key Facts

- Tooling Node range is `^22.18.0 || >=23.6.0`: Node 23.0 to 23.5 predate default TypeScript stripping even though newer than 22.18. Package engines, docs and the CLI preflight use the same range.
- Closing gate (fresh copy placed under a directory named `src/app`, clean install, no build): typecheck, lint and 402 tests pass; the three example stacks build; `infra generate` works and regenerates with Terraform working files present.
- In the working tree also: `pnpm e2e`, `pnpm e2e --bundle`, `pnpm infra:validate` (8 generated-root variants at both pinned provider versions), `pnpm infra:mutate` (20 module + 5 generated-root mutations detected), `pnpm container:check`.
- Dependencies: esbuild 0.28.2 (already in the lockfile, install script already allowed), fflate 0.8.2 for local ZIP creation without a system utility.
- What M2 did not prove: nothing planned or applied against a real AWS account; AWS runtime adapters were stubs; deployed secret resolution was an interface only. M3 starts there.

## Details

### Build

- Deployed construction derives a compact plan before bundling, so a Lambda entrypoint imports only the runtime adapters its roles require, preserving binding and queue-source scopes. The Lambda handler factory lives at the `./handler` subpath to keep the adapter's root export triple intact. The consumer's KV option is optional because it does not use KV.
- The build emits ZIPs with `index.mjs`, per-function manifests and a stack manifest; generation verifies hashes and uses relative ZIP paths. A standalone bundle statically imports its adapters and passes the SDK e2e.
- Generated Terraform output ownership is recorded in a marker: unowned files and symlink escapes are rejected, markers for another stack are rejected, and Terraform-owned working files are preserved. Builds remove only stale function directories owned by the previous manifest and report foreign paths rather than overwriting.
- CLI output and build metadata use repository-relative paths; regression checks cover Terraform, manifests, bundle contents and ZIP entries. Free-text path hygiene detects complete multi-component repository and home prefixes (single-component roots such as `/app` and `/root` are intentionally ignored); esbuild metadata is separately checked for absolute input paths. A copied `src/app` checkout exercises the standalone build and Sentry fixture checks.

### Lambda entry behaviour

- Initialization is shared across concurrent invocations but resets after failure. Generated entries use the core cron registry: unknown or missing names are acknowledged, and M4 placeholders are logged as unimplemented. Ingest CORS is limited to ingest routes. Consumer and HTTP failures share credential-pattern redaction. Deployed bindings reject empty values. (Lambda's default runtime later moved on; see [`lambda-packaging-and-config.md`](lambda-packaging-and-config.md).)

### Standalone container

- The standalone build writes a Node 22 Dockerfile that runs as the image's non-root user, stores data in `/data`, checks `/health`, and explicitly opts into `ERRTRAQ_HOST=0.0.0.0` (the local stack defaults to loopback). The base is pinned to the Node 22.23 minor with bump instructions in the README. Standalone DSNs use an optional public origin, or localhost for wildcard listeners. The standalone image stays on Node 22 even though other targets later moved to Node 26.
- Docker PID 1 ignores the default disposition of a second SIGTERM, so the generated server explicitly exits on a repeated signal.
- The full SDK e2e passed against the image on a random host port (crash recovery, token rotation, bounded shutdown). The image default user and unflagged `node:sqlite` were checked directly. The sandbox blocked buildx state writes, so that run used an isolated Docker client configuration and the legacy builder; ordinary Docker configuration remains supported.

### Process lessons from M2

- Peer review sequence: M2a design, first review (built a prototype generator, found the model insufficient), M2a2 six steps, second review (prototype with no casts, eight variants through `terraform validate`, no blockers), model fixes, M2b, HCL review and fixes, M2c, closing review, M2d. The M2d fixes were verified by the gate, not by another independent review.
- A large redesign handed to the implementer as one task was abandoned twice with "incomplete, no blocker"; normal-sized steps with a review between each worked.
- Implementer-written tests looked thorough yet caught 6 of about 20 seeded faults until a mutation check was required.
- Reviews that build a throwaway consumer of an interface (a prototype generator) found far more than reading did.

## Files

- Build and CLI under `packages/cli` (plus the standalone platform), generated `Dockerfile`, `index.mjs` entries, stack manifest.
- Scripts for `pnpm e2e`, `pnpm infra:validate`, `pnpm infra:mutate`, `pnpm container:check`.

## Test Coverage

`pnpm typecheck`, `pnpm lint`, `pnpm test` (402 at close); `pnpm e2e` and `pnpm e2e --bundle`; `pnpm container:check` (needs Docker).

## Pitfalls

- A recurring `Skipping unreadable blob` / `ENOENT` log was seen in one source e2e run; the M3 recovery-race investigation was left open with no cause assumed.
- Node 23.0 to 23.5 are not supported despite being newer than 22.18.
- Docker PID 1 signal handling: do not rely on default SIGTERM disposition.
- Hand-running `terraform init` with the shared plugin cache can corrupt cached provider binaries; use the scripts.
- Do not write absolute checkout paths into manifests or bundles; the path-hygiene checks fail on multi-component prefixes.

Sources: 2026-11-21 — M2c build and CLI; 2026-11-21 — M2 closed: standalone container; 2026-11-21 — M2d review fixes, part 1; 2026-11-21 — M2d Node release range clarification; 2026-11-21 — M2d completed: M2 review closed; 2026-11-21 — M2 closed (orchestrator notes).
