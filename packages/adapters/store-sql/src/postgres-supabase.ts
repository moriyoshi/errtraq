/**
 * Supabase's transaction pooler (Supavisor, port 6543) hands each transaction a server connection
 * and takes it back afterwards, so session state does not belong to the client: a `SET`, a
 * session-level advisory lock or a startup parameter is not reliable there. Supabase's guide lists
 * prepared statements as unsupported in that mode (https://supabase.com/docs/guides/database/connecting-to-postgres,
 * fetched 2026-11-29).
 *
 * The store needs none of that, which was measured against a local Supavisor 2.9.13 in transaction
 * mode (`pnpm test:supabase`, `postgres-supabase.integration.test.ts`): its one lock is
 * `pg_advisory_xact_lock`, released with the transaction it was taken in, every transaction runs on
 * one server connection, `pg` parses its parametrized statements unnamed (no named prepared
 * statement is ever created), and the full active store contract plus concurrent migration and
 * grouped writes through separate pools pass. The one thing that does not hold is the startup
 * parameters the pool sends for `statement_timeout` and `idle_in_transaction_session_timeout`:
 * Supavisor accepts and ignores them (`show statement_timeout` answers 0 through it), so the bound
 * would silently not exist. A string that addresses a Supabase host on port 6543 therefore gets the
 * same pool settings as RDS Proxy: no startup options, the statement bound is `pg`'s client-side
 * `query_timeout`.
 *
 * The connection string normally lives in a secret, so stack validation cannot see its port: the
 * decision is made where the string is first read (`create`), before any connection opens.
 */
const SUPABASE_HOST = /(^|\.)supabase\.(com|co)$/i;

/** True when `connectionString` addresses a Supabase host on the transaction pooler port (6543). */
export function isSupabaseTransactionPooler(connectionString: string): boolean {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return false; // Not a URL (key=value form, multi-host list): out of this check's sight.
  }
  return url.port === "6543" && SUPABASE_HOST.test(url.hostname);
}
