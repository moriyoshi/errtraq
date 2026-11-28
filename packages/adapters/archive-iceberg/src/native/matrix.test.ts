// M6l3: the M4 crash and erasure matrix against the native Workers committer, Node lane over the
// in-memory REST catalog and memory objects, so it runs in the default `pnpm test`. The same
// matrix runs over Lakekeeper and winterbaume (`matrix.opt-in.test.ts`) and inside workerd over
// Miniflare R2 (`matrix.workerd.opt-in.test.ts`); see `test-support/matrix.ts` for its layers.
import { registerMatrix } from "./test-support/matrix.js";
import { openFakeRig } from "./test-support/rig.js";

registerMatrix({
  name: "Node, fake catalog, memory objects",
  local: true,
  open: openFakeRig,
  minCells: { archival: 50, erasure: 100, sweep: 14 },
});
