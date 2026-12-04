import { vitestOn, withLibsqlServer } from "./libsql-sqld.mjs";

// Opt-in lane (`pnpm test:libsql`): the libSQL store against a local libSQL server (sqld) over the
// fetch-based client, in a throwaway container on a random loopback port. Set
// ERRTRAQ_TEST_LIBSQL_URL to use a server you already run (for example `turso dev`, at
// http://127.0.0.1:8080); the lane then starts and stops nothing. Skips, exit 0, when neither a URL
// nor Docker with the image is available.
const status = await withLibsqlServer((url) =>
  vitestOn(url, ["packages/adapters/store-sql/src/libsql.integration.test.ts"]),
);
process.exitCode = status ?? 0;
