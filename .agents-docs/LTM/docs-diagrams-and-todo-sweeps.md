# Docs Restructuring, Stack Diagrams, and the TODO Sweeps A to F

## Summary

Two groups of small, mostly finished slices: the 2026-11-29 TODO sweeps (alerts and KV contract, notifier public URL, housekeeping entrypoint, bundling and secret references) and the 2026-12-01 documentation work (README into the docs site, web UI pages, inline-SVG stack diagrams). The durable value is in the non-obvious rules and corrected claims, kept below. Architecture: [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md); alerts details: [`alerts-m7.md`](alerts-m7.md).

## Key Facts

- Housekeeping reuses the `retention` entrypoint: `createCronHandler`'s retention config has `subjectIndexOnly`; `deploymentFor` schedules `retention` on `cron` when a function platform has a `subjectIndex` and no archive. The job name stays `retention` (the standalone `cronJobs` enum, cron route and Lambda event payload use it; a rename would rename scheduler resources).
- `ERRTRAQ_PUBLIC_API_URL` is delivered to api and notifier functions on Lambda, Cloud Run and in Cloudflare Worker vars; Lambda's 4 KB environment accounting counts it for notifier functions.
- Docs: README.md is a front page only; every operational procedure lives in the docs site. The repo has no LICENSE file and no published docs URL, and the README says so.
- Diagrams: `docs/components/diagram.tsx` (declarative grid spec, inline SVG, no dependency) and `stack-diagrams.tsx` (nine diagrams); `diagram.test.ts` checks them without a browser.

## Details

### TODO sweep A: alerts and the KV contract

- Channel references on Workers are checked in core stack validation for any platform with `valueSecrets: "external"`. The regex duplicates the Cloudflare platform's (core cannot import platforms); the generate-time check stays as a backstop.
- Loopback switch `ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS` is honoured only after `prepare({ dev: true })` (`errtraq dev`) and ignored with a warning elsewhere. The notifier is built before `prepare` runs, so its sender reads the option through a getter on each send.
- Rules API: channel names are validated only for the rule being written; limits and duplicate ids still cover the whole list. A rule naming a dropped channel is still listed by `GET`, can be repaired or deleted, and the notifier logs and acknowledges the missing channel while delivering to the rest.
- KV contract: two new `kvContract` cases check that a live counter keeps its original expiry and that a `put` without `ttlSec` clears an existing TTL. Memory, d1, redis, dynamodb (winterbaume) and firestore (emulator) all pass without adapter changes.

### TODO sweep B: public API origin for the notifier

- Delivering `ERRTRAQ_PUBLIC_API_URL` from a module was not enough: Cloudflare's `worker.ts` and Cloud Run's generated entry in `build.ts` built the API options only for `http` "api", so the notifier ignored the value. The Workers emulated proof caught it (no `issue_url`). The Cloud Run entry was fixed and the link assertion re-added to `scripts/gcp-emulated/alerts-e2e.mjs`, so all three emulated lanes assert `issue_url`.
- Subject-index maintenance on function platforms without an archive (M4k3) waited on an owner decision (see sweep D): scheduling the full `retention` would turn on event and stats sweeps for stacks that never ran them.

### TODO sweep D: housekeeping entrypoint

- Owner decision: that maintenance shares the `retention` entrypoint, repurposed as housekeeping. With `subjectIndexOnly` the job runs only `subjectIndex`, never the stats or event sweeps. The Cloud Run and Workers hosted-job filters include it when an erasure host exists; Lambda already hosted it. No new requirement rows (the `erasure-cron` rows cover maintenance). Only new stacks with a `subjectIndex` and no archive gain one more cron trigger; no snapshot changed.

### TODO sweeps E and F

- Each platform manifest's `secretReference` pattern mirrors what its `SecretSource` reads; on Lambda that is the full ARN only, because `createSecretsManagerSource` throws on a bare name.
- Keeping code out of bundles: a manifest field computed from `Regex.source`, or a `stack.ts` import from a runtime module, makes esbuild keep the whole manifest and stack module in handler bundles. Keep such patterns as string constants in a tiny module. A dynamic `import()` does not exclude code from a single-file esbuild bundle either, so the generated entry injects `createParquetSubjectIndex` into the functions that need it: consumer, archive, cron.
- The "dropped" Workers regression event was never dropped: grouping keys on in-app frames (`module:function`), so an error built in a different function opened a separate issue. The shared `firstError` now uses a fixed one-frame stack.
- The `kv-d1` sweep runs on the `bundle-cleanup` tick (every Workers stack schedules it; `retention` is scheduled only with an archive or subject index).
- Cloudflare mutations: `prevent_destroy` is not observable by `terraform test`, so the `cloudflareProtection` source contract checks it. The full AWS and Google `infra:mutate` run takes hours; use `INFRA_MUTATE_ID` while iterating.
- Another session's token-issuer work shared the standalone files, so these sweeps were committed by staging only their hunks.

### Docs restructuring (2026-12-01)

- README.md is a front page (status table with verification levels, a local try-out run end to end, links); `getting-started/sourcemaps` was new, the rest merged into existing pages.
- `auth/web-ui.mdx` documents the UI's build-time sign-in (`VITE_ERRTRAQ_*`, token vs proxy mode) and which UI build pairs with which stack setting: a mismatch fails silently and nothing checks it at build time.
- `getting-started/web-ui.mdx` ("Hosting the web UI") took the UI README's hosting section. Checking against `packages/http/src/static-ui.ts` and `packages/cli/src/build.ts` found the README wrong in five places: `nosniff` is on every file, not only HTML; `no-cache` covers every file outside `assets/` (with ETags and 304s); the Dockerfile line is `COPY --chown=node:node` and `ERRTRAQ_UI_DIR` joins the existing `ENV` line; any dot-prefixed path segment and direct `.br`/`.gz` requests are refused; Cloud Run also rejects `issuers` on an API sharing a service with ingest. Lesson: a README that predates later slices drifts; check each claim against code when moving it.

### Stack diagrams (owner review rules)

- Edges leaving one box are a trunk that branches (junction dot where they split), not parallel lines. A fan forms only around edges that would bend, carrying at most one straight edge (a first version grouped every edge of a side and squeezed labels on Supabase).
- Only bending edges take a lane in a gap, so a lone bending source is centred (the AWS archive's branch point had sat next to the target because lanes were spread over every source including straight-through edges).
- Labels: a fan edge's label goes on a run no other labelled fan edge shares; segments are cut at branch points and collinear pieces rejoined; a run long enough for the text is preferred (5.8 units a character); a label drops below its line when a branch rises through it.
- `diagram.test.ts` checks all nine diagrams without a browser (lines out of boxes, labels off boxes, lines and junctions, lanes 12 units from boxes, no unrelated collinear overlap, centred lone lanes, everything inside the viewBox) against the same geometry the JSX renders (`placeLabel`). It replaced a browser script; seven code mutations were caught, `LANE_STEP` and `PORT_GAP` at 0 were not (no diagram has two lanes in one gap).

## Files

- `docs/components/diagram.tsx`, `docs/components/stack-diagrams.tsx`, `diagram.test.ts`; `docs/content/docs/auth/web-ui.mdx`, `docs/content/docs/getting-started/web-ui.mdx`, `getting-started/sourcemaps`; `README.md`.
- `packages/http/src/static-ui.ts`, `packages/cli/src/build.ts`, `scripts/gcp-emulated/alerts-e2e.mjs`, platform `worker.ts`, `packages/core` stack validation and the cron handler.

## Test Coverage

- `kvContract` additions run on memory, d1, redis, dynamodb, firestore; the three emulated alert lanes assert `issue_url`; `infra:validate` and `infra:mutate` (filter with `INFRA_MUTATE_ID`); `cloudflareProtection` source contract; `diagram.test.ts`.

## Pitfalls

- Adapters import the contract from `packages/testing/dist`, so `pnpm build` must run before adapter lanes see contract changes.
- Do not move README text into the docs site without checking each claim against the code.
- Do not expect `terraform test` to observe `prevent_destroy`.
- Do not rename the `retention` job: it would rename scheduler resources.

Sources: 2026-11-29 TODO sweep A: alerts and the KV contract; 2026-11-29 TODO sweep B: public API origin for the notifier; 2026-11-29 TODO sweep D: housekeeping entrypoint; 2026-11-29 TODO sweeps E and F: subject-index bundling, secret references, shared SDK assertions, kv-d1 sweep, Cloudflare mutations; 2026-12-01 Docs restructuring: README into the docs site, and the web UI pages; 2026-12-01 Stack diagrams: routing rules from the owner's review.
