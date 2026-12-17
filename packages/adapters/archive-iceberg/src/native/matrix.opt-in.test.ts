// Opt-in: the M6l3 crash and erasure matrix (`test-support/matrix.ts`) against Lakekeeper and
// winterbaume, the native committer in this process. Every cell runs on a table of its own.
// Same stack as `store.opt-in.test.ts`:
//
//   export WINTERBAUME_BINARY=<linux winterbaume-server>   # see scripts/archive-local/smoke.mjs
//   docker compose -p errtraq-m6l3 -f docker/archive/compose.yaml -f docker/archive/compose.ports.yaml \
//     up -d --build --wait
//   docker compose -p errtraq-m6l3 -f docker/archive/compose.yaml exec -T runner node bootstrap.mjs
//   ERRTRAQ_LAKEKEEPER_URL=http://127.0.0.1:18181/catalog pnpm exec vitest run \
//     packages/adapters/archive-iceberg/src/native/matrix.opt-in
//   docker compose -p errtraq-m6l3 -f docker/archive/compose.yaml down -v
//
// ERRTRAQ_LAKEKEEPER_WAREHOUSE (default `errtraq`), ERRTRAQ_ARCHIVE_S3_ENDPOINT (default
// 127.0.0.1:15555) and ERRTRAQ_ARCHIVE_BUCKET (default `errtraq-archive`) are as for the other
// opt-in tests.
import { describe, vi } from "vitest";
import { IcebergRestCatalog } from "../catalog/client.js";
import { s3LocationMapper } from "./blob-io.js";
import { registerMatrix } from "./test-support/matrix.js";
import { buildLocalRig, type RigOptions } from "./test-support/rig.js";
import { s3BlobStore } from "./test-support/s3-blobs.js";

const uri = process.env.ERRTRAQ_LAKEKEEPER_URL;
vi.setConfig({ testTimeout: 1_800_000, hookTimeout: 300_000 });
const warehouse = process.env.ERRTRAQ_LAKEKEEPER_WAREHOUSE ?? "errtraq";
const s3Endpoint = process.env.ERRTRAQ_ARCHIVE_S3_ENDPOINT ?? "127.0.0.1:15555";
const bucket = process.env.ERRTRAQ_ARCHIVE_BUCKET ?? "errtraq-archive";
let counter = 0;

async function open(options: RigOptions) {
  const namespace = `m6l3_${Date.now().toString(36)}_${(counter++).toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const catalog = (wrap: (inner: typeof fetch) => typeof fetch) =>
    new IcebergRestCatalog({
      uri: uri ?? "",
      warehouse,
      fetch: wrap((input, init) => fetch(input, init)),
    });
  return buildLocalRig({
    options,
    catalog,
    blobs: s3BlobStore(s3Endpoint, bucket),
    locations: s3LocationMapper({ bucket }),
    namespace,
    metadata: async () =>
      (
        await catalog((inner) => inner).loadTable([namespace], "events", {
          snapshots: "all",
        })
      ).metadata,
  });
}

describe.skipIf(!uri)("native crash and erasure matrix over Lakekeeper", () => {
  registerMatrix({
    name: "Node, Lakekeeper, winterbaume",
    local: true,
    open,
    minCells: { archival: 50, erasure: 100, intent: 50 },
  });
});
