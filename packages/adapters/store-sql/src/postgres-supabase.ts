/**
 * Supabase connection guard. Supabase's transaction pooler (port 6543) multiplexes statements
 * over shared server connections, so session state, advisory locks held across statements and
 * prepared statements are not reliable (https://supabase.com/docs/guides/database/connecting-to-postgres,
 * fetched 2026-11-29). The store takes an advisory lock for migrations and relies on one session per
 * transaction, so it needs the session pooler (port 5432 on the pooler host) or a direct connection.
 *
 * The connection string normally lives in a secret, so stack validation cannot see its port: the
 * guard runs where the string is first read (`create`), on every role, before any connection opens.
 */
const SUPABASE_HOST = /(^|\.)supabase\.(com|co)$/i;

/** Throws when `connectionString` addresses a Supabase host on the transaction pooler port. */
export function assertNotSupabaseTransactionPooler(
  connectionString: string,
): void {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return; // Not a URL (key=value form, multi-host list): out of the guard's sight.
  }
  if (url.port !== "6543" || !SUPABASE_HOST.test(url.hostname)) return;
  // The message names the host and port only: the string holds the password.
  throw new Error(
    `The Postgres connection string points at ${url.hostname}:6543, Supabase's transaction pooler, ` +
      "which does not support the advisory locks and prepared statements the store needs. " +
      "Use the session pooler (the same pooler host on port 5432) or the direct connection (db.<project ref>.supabase.co:5432) instead.",
  );
}
