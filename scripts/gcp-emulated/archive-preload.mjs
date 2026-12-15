// Test-only Node preload (`--import`) of the handler processes in the GCP archive proof. The
// generated entry runs unmodified; this routes the catalog host to the harness's in-memory
// Iceberg REST catalog and `storage.googleapis.com` to the GCS emulator. The `ARCHIVE_PRELOAD_*`
// variables exist only in the processes the harness starts.
import { routeFetch } from "./archive-routing.mjs";

const catalog = process.env.ARCHIVE_PRELOAD_CATALOG;
const storage = process.env.ARCHIVE_PRELOAD_STORAGE;
if (!catalog || !storage)
  throw new Error(
    "ARCHIVE_PRELOAD_CATALOG and ARCHIVE_PRELOAD_STORAGE are set by the harness",
  );
globalThis.fetch = routeFetch(globalThis.fetch, { catalog, storage });
