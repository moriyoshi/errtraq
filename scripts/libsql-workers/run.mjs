import { vitestOn, withLibsqlServer } from "../libsql-sqld.mjs";

// Opt-in lane (`pnpm test:libsql-workers`): the libSQL store inside workerd. Miniflare runs the
// store, bundled for Workers, and the Worker reaches sqld over `fetch`. Same server selection as
// `pnpm test:libsql` (ERRTRAQ_TEST_LIBSQL_URL, else a throwaway sqld container; skips, exit 0,
// without either).
const status = await withLibsqlServer((url) =>
  vitestOn(url, ["scripts/libsql-workers/workers.test.mjs"], {
    ERRTRAQ_LIBSQL_WORKERS: "1",
  }),
);
process.exitCode = status ?? 0;
