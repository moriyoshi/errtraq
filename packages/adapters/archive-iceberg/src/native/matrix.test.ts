// M6l3: the M4 crash and erasure matrix against the native Workers committer, Node lane over the
// in-memory REST catalog and memory objects, so it runs in the default `pnpm test`. The same
// matrix runs over Lakekeeper and winterbaume (`matrix.opt-in.test.ts`) and inside workerd over
// Miniflare R2 (`matrix.workerd.opt-in.test.ts`); see `test-support/matrix.ts` for its layers.

import { WORKERS_READ_CACHE } from "../workers.js";
import { registerMatrix } from "./test-support/matrix.js";
import { openFakeRig } from "./test-support/rig.js";

registerMatrix({
  name: "Node, fake catalog, memory objects",
  local: true,
  open: openFakeRig,
  minCells: { archival: 50, erasure: 100, sweep: 14, intent: 50 },
});

// Again with the read cache the Workers archive uses: what a lookup reads is shared across
// lookups, so a crash that left an object a later read could take for a committed one shows here.
registerMatrix({
  name: "Node, fake catalog, memory objects, read cache",
  local: true,
  open: (options) => openFakeRig({ ...options, readCache: WORKERS_READ_CACHE }),
  minCells: { archival: 50, erasure: 100, sweep: 14, intent: 50 },
});
